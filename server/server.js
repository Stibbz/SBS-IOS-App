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

   SYNC MODEL: nothing is thrown away. Documents are `config` and
   `session:<week>-<day>`. The server, not a phone's clock, orders them: each
   write gets the next `rev`, and a device pushes the rev it last saw
   (`baseRev`). A push on top of the current rev is taken as is. A push on top
   of an older one means two copies drifted apart: a workout is merged set by
   set (a set logged on either device is kept; an edit to the same set goes to
   the later one), and config takes the newer push. Either way the copy being
   replaced goes into doc_history first, and any version can be restored.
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

  -- Every copy a write replaced: (user, id, rev) is the version that was
  -- replaced, replaced_at and replaced_by say when and by which device.
  CREATE TABLE IF NOT EXISTS doc_history (
    user         TEXT NOT NULL,
    id           TEXT NOT NULL,
    rev          INTEGER NOT NULL,
    body         TEXT NOT NULL,
    updated_at   INTEGER NOT NULL,
    device       TEXT,
    replaced_at  INTEGER NOT NULL,
    replaced_by  TEXT,
    PRIMARY KEY (user, id, rev)
  );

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

// Which device wrote the current copy: decides when a replaced copy is worth keeping.
(function addDeviceColumn() {
  const cols = db.prepare('PRAGMA table_info(user_docs)').all().map((c) => c.name);
  if (!cols.includes('device')) db.exec('ALTER TABLE user_docs ADD COLUMN device TEXT');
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
const selectOne = db.prepare('SELECT id, body, updated_at AS updatedAt, rev, device FROM user_docs WHERE user = ? AND id = ?');
const upsertDoc = db.prepare(`
  INSERT INTO user_docs (user, id, body, updated_at, rev, device) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(user, id) DO UPDATE SET body = excluded.body,
                                      updated_at = excluded.updated_at,
                                      rev = excluded.rev,
                                      device = excluded.device
`);
const insertHistory = db.prepare(`
  INSERT OR IGNORE INTO doc_history (user, id, rev, body, updated_at, device, replaced_at, replaced_by)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const selectHistory = db.prepare(`
  SELECT rev, body, updated_at AS updatedAt, device, replaced_at AS replacedAt, replaced_by AS replacedBy
  FROM doc_history WHERE user = ? AND id = ? ORDER BY rev DESC LIMIT ?
`);
const selectVersion = db.prepare('SELECT rev, body, updated_at AS updatedAt FROM doc_history WHERE user = ? AND id = ? AND rev = ?');
const pruneHistory = db.prepare(`
  DELETE FROM doc_history WHERE user = ? AND id = ? AND rev NOT IN
    (SELECT rev FROM doc_history WHERE user = ? AND id = ? ORDER BY rev DESC LIMIT ?)
`);

/* A device saving its own copy every few seconds mid-workout would fill the
   history with near-identical versions. The replaced copy is kept whenever
   another device wrote it, or when it is over 10 minutes old; a device's own
   copy from moments ago is not. The newest 200 versions of a document stay. */
const HISTORY_GAP_MS = 10 * 60 * 1000;
const HISTORY_KEEP = 200;

function archive(user, existing, replacedBy, now, force) {
  if (!existing) return;
  const sameDevice = existing.device && replacedBy && existing.device === replacedBy;
  if (!force && sameDevice && now - existing.updatedAt < HISTORY_GAP_MS) return;
  insertHistory.run(user, existing.id, existing.rev, existing.body, existing.updatedAt, existing.device || null, now, replacedBy || null);
  pruneHistory.run(user, existing.id, user, existing.id, HISTORY_KEEP);
}

/* --------------------------------------------------------------------------
   Merging two copies of a workout
   Sets have no ids; a set is its position in its list. Each change on a
   device stamps the set (or the exercise, or the workout) with `m`, its
   time of change, so the merge can tell which side touched what last. Lists
   are merged position by position and accessories by name, so a set or an
   exercise that exists on either side survives. A removed set can come back
   after a conflict; it is never the other way round.
   -------------------------------------------------------------------------- */

const stamp = (x) => Number(x?.m ?? x?.at ?? 0) || 0;
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

function mergeSets(a = [], b = []) {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (!x || !y) { out.push(x || y); continue; }
    const sx = stamp(x), sy = stamp(y);
    if (sx !== sy) { out.push(sx > sy ? x : y); continue; }
    // Same stamp (or none): a logged set beats an empty one.
    out.push(y.done && !x.done ? y : x);
  }
  return out;
}

/** An exercise: its own fields from whichever side changed it last, its sets merged. */
function mergeHolder(a, b) {
  if (!isObj(a)) return b;
  if (!isObj(b)) return a;
  const newer = stamp(b) > stamp(a) ? b : a;
  const out = { ...(newer === a ? b : a), ...newer };
  out.sets = mergeSets(a.sets, b.sets);
  out.m = Math.max(stamp(a), stamp(b)) || undefined;
  return out;
}

/**
 * A workout that was reset on another device, from a copy that had not heard:
 * whatever it held up to the reset goes, and anything logged after it stays.
 */
function sinceReset(s, resetAt) {
  const later = (x) => stamp(x) > resetAt;
  const holder = (h) => {
    if (!isObj(h)) return null;
    const sets = (h.sets || []).map((x) => (later(x) ? x : { weight: null, reps: null, done: false, at: null }));
    if (later(h)) return { ...h, sets };
    if (!(h.sets || []).some((x) => later(x) && (x.done || x.skipped))) return null;
    const { name, target, planned, adhoc } = h;
    return { name, target, planned, adhoc, sets };
  };
  const out = later(s) ? { ...s } : {};
  out.startedAt = s.startedAt > resetAt ? s.startedAt : null;
  out.finishedAt = s.finishedAt > resetAt ? s.finishedAt : null;
  out.lifts = {};
  for (const [id, h] of Object.entries(s.lifts || {})) { const kept = holder(h); if (kept) out.lifts[id] = kept; }
  out.upperBack = holder(s.upperBack);
  out.accessories = (s.accessories || []).map(holder).filter(Boolean);
  return out;
}

function mergeSession(server, client) {
  if (!isObj(server)) return client;
  if (!isObj(client)) return server;
  const resetServer = Number(server.resetAt) || 0, resetClient = Number(client.resetAt) || 0;
  if (resetServer > resetClient) client = sinceReset(client, resetServer);
  else if (resetClient > resetServer) server = sinceReset(server, resetClient);
  const newer = stamp(client) >= stamp(server) ? client : server;
  const older = newer === client ? server : client;
  const out = { ...older, ...newer };
  out.m = Math.max(stamp(server), stamp(client)) || undefined;
  out.resetAt = Math.max(resetServer, resetClient) || undefined;
  // Finished stays finished: a workout ended on one device is not reopened by the other.
  out.finishedAt = newer.finishedAt ?? older.finishedAt ?? null;
  out.startedAt = Math.min(...[server.startedAt, client.startedAt].filter((v) => Number(v) > 0)) || null;
  out.lifts = {};
  for (const id of new Set([...Object.keys(server.lifts || {}), ...Object.keys(client.lifts || {})])) {
    out.lifts[id] = mergeHolder(server.lifts?.[id], client.lifts?.[id]);
  }
  if (server.upperBack || client.upperBack) {
    const a = server.upperBack, b = client.upperBack;
    // A different exercise picked on each side: the later pick, with every logged set kept on it.
    out.upperBack = mergeHolder(a, b);
  }
  const acc = [];
  const byName = new Map();
  for (const x of [...(server.accessories || []), ...(client.accessories || [])]) {
    if (!isObj(x)) continue;
    const key = String(x.name || '');
    if (byName.has(key)) {
      const i = byName.get(key);
      acc[i] = mergeHolder(acc[i], x);
    } else {
      byName.set(key, acc.length);
      acc.push(x);
    }
  }
  out.accessories = acc;
  return out;
}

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
    updatedAt: r.updatedAt,
    rev: r.rev
  }));
  return { rev: currentRev(), docs };
}

/**
 * Apply incoming documents, per the SYNC MODEL note at the top. Nothing is
 * refused for being old: it is merged, or it replaces the current copy after
 * that copy is filed in doc_history. `applied` lists what was taken as sent,
 * with its new rev; `merged` carries the server's merged copy back, which the
 * device takes in place of its own.
 */
function push(user, incoming, device) {
  const applied = [];
  const merged = [];
  const rejected = [];
  const now = Date.now();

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
      const body = doc.body ?? null;
      const base = doc.baseRev == null ? null : Number(doc.baseRev);
      // On top of the current copy (or a brand-new document): take it as sent.
      if (!existing || (base != null && base === existing.rev)) {
        // A reset is always filed, however fresh the copy it empties.
        const wasReset = !!body?.resetAt && !!existing && body.resetAt !== JSON.parse(existing.body)?.resetAt;
        archive(user, existing, device, now, wasReset);
        const rev = nextRev();
        upsertDoc.run(user, doc.id, JSON.stringify(body), updatedAt, rev, device || null);
        applied.push({ id: doc.id, rev });
        continue;
      }
      // The copies drifted apart. A workout merges; config goes to the newer push.
      const current = JSON.parse(existing.body);
      if (JSON.stringify(current) === JSON.stringify(body)) {
        applied.push({ id: doc.id, rev: existing.rev });
        continue;
      }
      archive(user, existing, device, now, true);
      const isSession = doc.id.startsWith('session:');
      const result = isSession ? mergeSession(current, body) : body;
      const at = Math.max(updatedAt, existing.updatedAt);
      const rev = nextRev();
      upsertDoc.run(user, doc.id, JSON.stringify(result), at, rev, device || null);
      if (isSession) merged.push({ id: doc.id, body: result, updatedAt: at, rev });
      else applied.push({ id: doc.id, rev });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { rev: currentRev(), applied, merged, rejected };
}

/** Earlier versions of one document, newest first, without their bodies' bulk. */
function history(user, id) {
  if (!VALID_ID.test(id)) throw new HttpError(400, 'bad id');
  const current = selectOne.get(user, id);
  const rows = selectHistory.all(user, id, HISTORY_KEEP);
  const summary = (body) => {
    try {
      const b = JSON.parse(body);
      let sets = 0;
      const walk = (list) => { for (const x of list || []) if (x?.done) sets++; };
      for (const e of Object.values(b?.lifts || {})) walk(e?.sets);
      walk(b?.upperBack?.sets);
      for (const a of b?.accessories || []) walk(a?.sets);
      return { sets, finished: !!b?.finishedAt };
    } catch { return {}; }
  };
  return {
    id,
    current: current ? { rev: current.rev, updatedAt: current.updatedAt, device: current.device, ...summary(current.body) } : null,
    versions: rows.map((r) => ({ rev: r.rev, updatedAt: r.updatedAt, device: r.device, replacedAt: r.replacedAt, replacedBy: r.replacedBy, ...summary(r.body) }))
  };
}

/** Put an earlier version back. The copy it replaces is filed first, so a restore can be undone. */
function restore(user, id, rev, device) {
  if (!VALID_ID.test(id)) throw new HttpError(400, 'bad id');
  const old = selectVersion.get(user, id, Number(rev));
  if (!old) throw new HttpError(404, 'no such version');
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    archive(user, selectOne.get(user, id), device, now, true);
    const next = nextRev();
    upsertDoc.run(user, id, old.body, now, next, device || null);
    db.exec('COMMIT');
    return { id, body: JSON.parse(old.body), updatedAt: now, rev: next };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/* --------------------------------------------------------------------------
   Backups
   VACUUM INTO writes a clean, consistent copy without stopping the server.
   -------------------------------------------------------------------------- */

let backupFailed = false;

/** When the newest backup file was written, or null if there is none. */
function lastBackupAt() {
  try {
    const times = fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('sbs-') && f.endsWith('.db'))
      .map((f) => fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs);
    return times.length ? Math.round(Math.max(...times)) : null;
  } catch { return null; }
}

/** What the app needs to warn the owner that backups have stopped. */
const backupStatus = () => ({ at: lastBackupAt(), failed: backupFailed });

function backup() {
  const stamp = new Date().toISOString().slice(0, 10);
  const target = path.join(BACKUP_DIR, `sbs-${stamp}.db`);
  // Written beside the old copy and swapped in, so a failed run never costs
  // the good backup already there.
  const partial = `${target}.part`;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.rmSync(partial, { force: true });
    db.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`);
    fs.renameSync(partial, target);
    backupFailed = false;
    pruneBackups();
    return target;
  } catch (err) {
    backupFailed = true;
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
  let rel;
  try { rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath); } catch { rel = '\0'; }
  if (rel.includes('\0')) throw new HttpError(400, 'bad address');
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
  // The native app runs from capacitor://localhost, so it is cross-origin.
  // There is no auth to protect, and this is LAN-only, so allow anything.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-SBS-Profile');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    // Inside the try: some addresses ("//") cannot be parsed, and an error
    // thrown out here would take the whole server down.
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { throw new HttpError(400, 'bad address'); }

    if (url.pathname === '/api/health') {
      const count = db.prepare('SELECT COUNT(*) AS n FROM user_docs').get().n;
      return send(res, 200, { ok: true, rev: currentRev(), docs: count });
    }

    if (url.pathname.startsWith('/api/')) {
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
        const out = { ...pull(user.id, Number(url.searchParams.get('since')) || 0), user: user.id, mode: user.mode };
        // Only the owner can do anything about a backup, so only the owner hears of it.
        if (user.id === 'default') out.backup = backupStatus();
        return send(res, 200, out);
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
        const device = typeof payload.device === 'string' ? payload.device.slice(0, 64) : null;
        return send(res, 200, { ...push(user.id, docs, device), user: user.id, mode: user.mode });
      }

      if (url.pathname === '/api/history' && req.method === 'GET') {
        return send(res, 200, history(user.id, String(url.searchParams.get('id') || '')));
      }

      if (url.pathname === '/api/restore' && req.method === 'POST') {
        const payload = await readBody(req);
        const device = typeof payload?.device === 'string' ? payload.device.slice(0, 64) : null;
        return send(res, 200, restore(user.id, String(payload?.id || ''), payload?.rev, device));
      }

      if (url.pathname === '/api/backup' && req.method === 'POST') {
        if (user.id !== 'default') return send(res, 403, { error: 'only the owner can make a backup' });
        const target = backup();
        return target
          ? send(res, 200, { ok: true, file: path.basename(target) })
          : send(res, 500, { error: 'backup failed' });
      }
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

// Daily backup while the process is up. Checked hourly, so a failed one is
// tried again within the hour rather than the next day.
const BACKUP_EVERY_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  if (backupFailed || Date.now() - (lastBackupAt() || 0) >= BACKUP_EVERY_MS) backup();
}, 60 * 60 * 1000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n${sig} - closing database`);
    try { db.close(); } catch { /* already closed */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
