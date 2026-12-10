/* ============================================================================
   SBS sync server
   ----------------------------------------------------------------------------
   Single file, zero npm dependencies. Uses Node's built-in node:sqlite.

   Two jobs:
     1. Serve the PWA as static files.
     2. Hold the training log in SQLite and sync it between the phone and the
        desktop.

   THREAT MODEL: none. There is no authentication, because this is designed to
   run on a private LAN for one person. Anyone who can reach the port can read
   and overwrite everything. Do not expose it to the internet.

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

  CREATE TABLE IF NOT EXISTS docs (
    id          TEXT PRIMARY KEY,
    body        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    rev         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS docs_rev ON docs(rev);

  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
`);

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
  'SELECT id, body, updated_at AS updatedAt, rev FROM docs WHERE rev > ? ORDER BY rev'
);
const selectOne = db.prepare('SELECT id, body, updated_at AS updatedAt, rev FROM docs WHERE id = ?');
const upsertDoc = db.prepare(`
  INSERT INTO docs (id, body, updated_at, rev) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET body = excluded.body,
                                updated_at = excluded.updated_at,
                                rev = excluded.rev
`);

const VALID_ID = /^(config|session:\d{1,2}-\d{1,2})$/;

/* --------------------------------------------------------------------------
   Sync operations
   -------------------------------------------------------------------------- */

function pull(since) {
  const docs = selectSince.all(Number.isFinite(since) ? since : 0).map((r) => ({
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
function push(incoming) {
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
      const existing = selectOne.get(doc.id);
      if (existing && existing.updatedAt >= updatedAt) {
        rejected.push({
          id: doc.id,
          reason: 'stale',
          serverUpdatedAt: existing.updatedAt,
          serverBody: JSON.parse(existing.body)
        });
        continue;
      }
      upsertDoc.run(doc.id, JSON.stringify(doc.body ?? null), updatedAt, nextRev());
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (url.pathname === '/api/health') {
      const count = db.prepare('SELECT COUNT(*) AS n FROM docs').get().n;
      return send(res, 200, { ok: true, rev: currentRev(), docs: count });
    }

    if (url.pathname === '/api/pull' && req.method === 'GET') {
      return send(res, 200, pull(Number(url.searchParams.get('since')) || 0));
    }

    if (url.pathname === '/api/push' && req.method === 'POST') {
      const payload = await readBody(req);
      const docs = Array.isArray(payload?.docs) ? payload.docs : null;
      if (!docs) return send(res, 400, { error: 'expected { docs: [...] }' });
      return send(res, 200, push(docs));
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
    console.error('[error]', err);
    return send(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`SBS sync server on http://0.0.0.0:${PORT}`);
  console.log(`  database : ${DB_PATH}`);
  console.log(`  web root : ${WEB_DIR}`);
  console.log('  LAN only - no authentication. Do not expose to the internet.');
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
