/* ============================================================================
   SBS sync server
   ----------------------------------------------------------------------------
   Single file, zero npm dependencies. Uses Node's built-in node:sqlite.

   Two jobs:
     1. Serve the PWA as static files.
     2. Hold the training log in SQLite and sync it between the phone and the
        desktop.

   THREAT MODEL: none of its own. There is no authentication in this server.
   Anyone who can reach the port can read and overwrite everything, so it must
   only be reachable through a reverse proxy with a login in front of it (or a
   private LAN). Do not expose it to the internet directly.

   PEOPLE: every document belongs to a user. Two ways to say who:
     - USER_HEADER set (e.g. X-Forwarded-User): the login proxy names the
       user on every request and the server trusts it. Each person who signs
       in gets their own log. OWNER_USER names the login whose log is the one
       that existed before people were added (stored as "default").
     - USER_HEADER unset: the app picks a profile and sends it as
       X-SBS-Profile. Convenient for a household, but it is a choice, not a
       security boundary: anyone who can reach the server can pick any profile.

   SYNC MODEL: per-document last-write-wins on a client-supplied `updatedAt`.
   Documents are `config` and `session:<week>-<day>`. Per-document rather than
   whole-file, so logging on the phone cannot clobber an edit made on the
   desktop. Safe here because a given session is only ever edited on one device
   at a time in practice.
   ========================================================================= */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 8788;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const WEB_DIR = process.env.WEB_DIR || path.join(__dirname, '..', 'SBS-PWA');
const DB_PATH = path.join(DATA_DIR, 'sbs.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MAX_BODY = 8 * 1024 * 1024;

/* --------------------------------------------------------------------------
   Database
   -------------------------------------------------------------------------- */

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);

// WAL survives an ungraceful shutdown far better than the default journal,
// which matters when this lives in a container that can be killed.
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_docs (
    user        TEXT NOT NULL,
    id          TEXT NOT NULL,
    body        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    rev         INTEGER NOT NULL,
    PRIMARY KEY (user, id)
  );
  CREATE INDEX IF NOT EXISTS user_docs_rev ON user_docs(user, rev);

  CREATE TABLE IF NOT EXISTS profiles (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
`);

// One-time move from the single-person table. The old rows become the
// "default" user's log, keeping their revs so existing devices carry on with
// an incremental pull. The old table is renamed, not dropped, as a fallback.
(function migrateToUsers() {
  const old = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'docs'").get();
  if (!old) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const moved = db.prepare(`INSERT OR IGNORE INTO user_docs (user, id, body, updated_at, rev)
      SELECT 'default', id, body, updated_at, rev FROM docs`).run().changes;
    const taken = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'docs_single_user_backup'").get();
    db.exec(`ALTER TABLE docs RENAME TO docs_single_user_backup${taken ? `_${Date.now()}` : ''}`);
    db.exec('COMMIT');
    if (moved) console.log(`[migrate] moved ${moved} documents to the default user`);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
})();

function nextRev() {
  // One monotonic counter for the whole store. Clients pull "everything since
  // rev N", so this is what makes an incremental sync possible.
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('rev');
  const next = (row ? Number(row.v) : 0) + 1;
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run('rev', String(next));
  return next;
}

function currentRev() {
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('rev');
  return row ? Number(row.v) : 0;
}

const selectSince = db.prepare(
  'SELECT id, body, updated_at AS updatedAt, rev FROM user_docs WHERE user = ? AND rev > ? ORDER BY rev'
);
const selectOne = db.prepare('SELECT id, body, updated_at AS updatedAt, rev FROM user_docs WHERE user = ? AND id = ?');
const upsertDoc = db.prepare(`
  INSERT INTO user_docs (user, id, body, updated_at, rev) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user, id) DO UPDATE SET body = excluded.body,
                                      updated_at = excluded.updated_at,
                                      rev = excluded.rev
`);

// Cycle 1 keeps "session:week-day"; later cycles prefix the cycle: "session:c2:week-day".
const VALID_ID = /^(config|session:(c\d{1,3}:)?\d{1,2}-\d{1,2})$/;

/* --------------------------------------------------------------------------
   Who is asking
   -------------------------------------------------------------------------- */

const USER_HEADER = (process.env.USER_HEADER || '').trim().toLowerCase();
const OWNER_USER = (process.env.OWNER_USER || '').trim();
const VALID_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** The user a request acts for, per the PEOPLE note at the top. */
function resolveUser(req) {
  if (USER_HEADER) {
    const raw = String(req.headers[USER_HEADER] || '').trim();
    // No name means the request did not come through the login proxy.
    if (!raw) throw new HttpError(401, `missing ${USER_HEADER} header`);
    if (raw.length > 128) throw new HttpError(400, 'user name too long');
    if (OWNER_USER && raw === OWNER_USER) return { id: 'default', name: raw, mode: 'header' };
    return { id: `u:${raw}`, name: raw, mode: 'header' };
  }
  const p = String(req.headers['x-sbs-profile'] || 'default').trim().toLowerCase();
  if (!VALID_PROFILE.test(p)) throw new HttpError(400, 'bad profile id');
  return { id: p, name: profileName(p), mode: 'profile' };
}

function profileName(id) {
  const row = db.prepare('SELECT name FROM profiles WHERE id = ?').get(id);
  return row ? row.name : (id === 'default' ? 'Me' : id);
}

function listProfiles() {
  const rows = db.prepare('SELECT id, name FROM profiles ORDER BY created_at').all();
  const known = new Set(rows.map((r) => r.id));
  // Profiles that hold data but were never named, the default one included.
  const users = db.prepare("SELECT DISTINCT user FROM user_docs WHERE user NOT LIKE 'u:%'").all();
  for (const { user } of users) {
    if (!known.has(user)) rows.push({ id: user, name: user === 'default' ? 'Me' : user });
  }
  if (!rows.some((r) => r.id === 'default')) rows.unshift({ id: 'default', name: 'Me' });
  // The original log first, then everyone else in the order they joined.
  rows.sort((a, b) => (a.id === 'default' ? -1 : b.id === 'default' ? 1 : 0));
  return rows.map((r) => ({ id: r.id, name: r.name }));
}

function saveProfile(input) {
  const id = String(input?.id || '').trim().toLowerCase();
  const name = String(input?.name || '').trim().slice(0, 40);
  if (!VALID_PROFILE.test(id)) throw new HttpError(400, 'bad profile id');
  if (!name) throw new HttpError(400, 'name required');
  db.prepare(`INSERT INTO profiles (id, name, created_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name`).run(id, name, Date.now());
  return { id, name };
}

/* --------------------------------------------------------------------------
   Sync operations
   -------------------------------------------------------------------------- */

function pull(user, since) {
  const docs = selectSince.all(user, Number.isFinite(since) ? since : 0).map((r) => ({
    id: r.id,
    body: JSON.parse(r.body),
    updatedAt: r.updatedAt
  }));
  return { rev: currentRev(), docs };
}

/**
 * Apply incoming documents. A document is written only when its `updatedAt`
 * is newer than the copy already held; anything older comes back in
 * `rejected` with the server's version so the client can reconcile rather
 * than silently lose the edit.
 */
function push(user, incoming) {
  const applied = [];
  const rejected = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const doc of incoming) {
      if (!doc || typeof doc.id !== 'string' || !VALID_ID.test(doc.id)) {
        rejected.push({ id: doc?.id ?? null, reason: 'bad id' });
        continue;
      }
      const updatedAt = Number(doc.updatedAt);
      if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
        rejected.push({ id: doc.id, reason: 'bad updatedAt' });
        continue;
      }
      const existing = selectOne.get(user, doc.id);
      if (existing && existing.updatedAt >= updatedAt) {
        rejected.push({
          id: doc.id,
          reason: 'stale',
          serverUpdatedAt: existing.updatedAt,
          serverBody: JSON.parse(existing.body)
        });
        continue;
      }
      upsertDoc.run(user, doc.id, JSON.stringify(doc.body ?? null), updatedAt, nextRev());
      applied.push(doc.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { rev: currentRev(), applied, rejected };
}

/* --------------------------------------------------------------------------
   Backups
   VACUUM INTO writes a clean, consistent copy without stopping the server.
   -------------------------------------------------------------------------- */

function backup() {
  const stamp = new Date().toISOString().slice(0, 10);
  const target = path.join(BACKUP_DIR, `sbs-${stamp}.db`);
  try {
    if (fs.existsSync(target)) fs.rmSync(target);
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    pruneBackups();
    return target;
  } catch (err) {
    console.error('[backup] failed:', err.message);
    return null;
  }
}

function pruneBackups(keep = 14) {
  const files = fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith('sbs-') && f.endsWith('.db'))
    .sort()
    .reverse();
  for (const stale of files.slice(keep)) {
    try { fs.rmSync(path.join(BACKUP_DIR, stale)); } catch { /* ignore */ }
  }
}

/* --------------------------------------------------------------------------
   Static files
   -------------------------------------------------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

function serveStatic(req, res, urlPath) {
  const rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const full = path.join(WEB_DIR, rel);

  // Refuse anything that escapes the web root.
  const root = path.resolve(WEB_DIR);
  if (!path.resolve(full).startsWith(root + path.sep) && path.resolve(full) !== root) {
    return send(res, 403, { error: 'forbidden' });
  }

  fs.readFile(full, (err, data) => {
    if (err) {
      if (rel !== '/index.html') return serveStatic(req, res, '/index.html');
      return send(res, 404, { error: 'not found' });
    }
    // Content-Length rather than chunked: some clients are fussy about
    // chunked responses, the service worker script fetch among them.
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

/* --------------------------------------------------------------------------
   HTTP
   -------------------------------------------------------------------------- */

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // The native app runs from capacitor://localhost, so it is cross-origin.
  // There is no auth to protect, and this is LAN-only, so allow anything.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-SBS-Profile');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (url.pathname === '/api/health') {
      const count = db.prepare('SELECT COUNT(*) AS n FROM user_docs').get().n;
      return send(res, 200, { ok: true, rev: currentRev(), docs: count });
    }

    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/backup') {
      const user = resolveUser(req);

      if (url.pathname === '/api/whoami' && req.method === 'GET') {
        return send(res, 200, { user: user.id, name: user.name, mode: user.mode });
      }

      if (url.pathname === '/api/profiles' && req.method === 'GET') {
        // With a login proxy, people only ever see themselves.
        if (user.mode === 'header') return send(res, 200, { mode: 'header', profiles: [{ id: user.id, name: user.name }] });
        return send(res, 200, { mode: 'profile', profiles: listProfiles() });
      }

      if (url.pathname === '/api/profiles' && req.method === 'POST') {
        if (user.mode === 'header') return send(res, 403, { error: 'people come from the login proxy' });
        return send(res, 200, saveProfile(await readBody(req)));
      }

      if (url.pathname === '/api/pull' && req.method === 'GET') {
        return send(res, 200, { ...pull(user.id, Number(url.searchParams.get('since')) || 0), user: user.id, mode: user.mode });
      }

      if (url.pathname === '/api/push' && req.method === 'POST') {
        const payload = await readBody(req);
        const docs = Array.isArray(payload?.docs) ? payload.docs : null;
        if (!docs) return send(res, 400, { error: 'expected { docs: [...] }' });
        // A device that last synced as someone else must not push their log
        // into this account (a shared iPad, a changed login).
        if (payload.user && payload.user !== user.id) {
          return send(res, 409, { error: 'user mismatch', user: user.id, mode: user.mode, expected: payload.user });
        }
        return send(res, 200, { ...push(user.id, docs), user: user.id, mode: user.mode });
      }
    }

    if (url.pathname === '/api/backup' && req.method === 'POST') {
      const target = backup();
      return target
        ? send(res, 200, { ok: true, file: path.basename(target) })
        : send(res, 500, { error: 'backup failed' });
    }

    if (url.pathname.startsWith('/api/')) {
      return send(res, 404, { error: 'no such endpoint' });
    }

    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error('[error]', err);
    return send(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`SBS sync server on http://0.0.0.0:${PORT}`);
  console.log(`  database : ${DB_PATH}`);
  console.log(`  web root : ${WEB_DIR}`);
  console.log(USER_HEADER
    ? `  people   : from the ${USER_HEADER} header${OWNER_USER ? `, ${OWNER_USER} owns the original log` : ''}`
    : '  people   : profiles chosen in the app (no login of its own)');
  console.log('  No authentication of its own. Reach it only through the login proxy or a private LAN.');
  backup();
});

// Daily backup while the process is up.
setInterval(backup, 24 * 60 * 60 * 1000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n${sig} - closing database`);
    try { db.close(); } catch { /* already closed */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
