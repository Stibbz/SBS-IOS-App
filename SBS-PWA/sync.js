/* ============================================================================
   SBS store and sync
   ----------------------------------------------------------------------------
   Owns persistence so the rest of the app does not have to think about it.

   Local storage is IndexedDB, not localStorage: it survives better, it is not
   limited to ~5 MB, and it does not serialise the whole log on every keystroke.
   The old localStorage blob is imported once and then left alone as a safety
   net, never deleted.

   The server is the system of record. IndexedDB is a cache plus an outbox:
   everything is written locally first so a whole session can be logged with no
   signal, then pushed when the server is reachable again.

   Documents mirror the server's model:
     config              -> profile, config, cycle
     session:<week>-<day> -> one training session, with its heart-rate summary

   Per document, not one big blob, so logging on the phone cannot clobber an
   unrelated edit made on the desktop.
   ========================================================================= */

'use strict';

const IDB_NAME = 'sbs';
const IDB_VERSION = 1;
const LEGACY_KEY = 'sbs.hypertrophy.v1';

/* --------------------------------------------------------------------------
   IndexedDB helpers
   -------------------------------------------------------------------------- */

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Run one transaction. `fn` may return an IDBRequest, in which case its result
 * is resolved once the transaction completes — waiting for the transaction
 * rather than the request means a write is durable before we continue.
 */
function idbTx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let req;
    try { req = fn(os); } catch (err) { reject(err); return; }
    tx.oncomplete = () => resolve(req && typeof req === 'object' && 'result' in req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/* --------------------------------------------------------------------------
   Document split
   The in-memory state shape is left exactly as the app already expects, so
   nothing in the UI has to change. Splitting happens only at the storage edge.
   -------------------------------------------------------------------------- */

function stateToDocs(state) {
  const docs = {
    config: {
      version: state.version ?? 1,
      profile: state.profile,
      config: state.config,
      cycle: state.cycle
    }
  };
  for (const [key, session] of Object.entries(state.sessions || {})) {
    docs[`session:${key}`] = {
      ...session,
      hr: state.hrSessions?.[key] ?? null
    };
  }
  return docs;
}

function docsToState(docs, defaults) {
  const state = {
    ...defaults,
    ...(docs.config || {}),
    sessions: {},
    hrSessions: {}
  };
  state.profile = { ...defaults.profile, ...(docs.config?.profile || {}) };
  state.config = { ...defaults.config, ...(docs.config?.config || {}) };
  state.config.ramp = { ...defaults.config.ramp, ...(docs.config?.config?.ramp || {}) };
  state.cycle = { ...defaults.cycle, ...(docs.config?.cycle || {}) };

  for (const [id, body] of Object.entries(docs)) {
    if (!id.startsWith('session:') || !body) continue;
    const key = id.slice('session:'.length);
    const { hr, ...session } = body;
    state.sessions[key] = session;
    if (hr) state.hrSessions[key] = hr;
  }
  return state;
}

/* --------------------------------------------------------------------------
   Store
   -------------------------------------------------------------------------- */

class Store {
  constructor() {
    this.db = null;
    this.docs = new Map();      // id -> { id, body, updatedAt, dirty }
    this.lastRev = 0;
    this.serverUrl = '';
    this.lastSyncAt = null;
    this.lastError = null;
    this.syncing = false;
    this.listeners = new Set();
    this._snapshots = new Map(); // id -> JSON string at last write, to detect changes
    this._timer = null;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(type) { for (const fn of this.listeners) { try { fn(type, this.status()); } catch (e) { console.error(e); } } }

  status() {
    const pending = [...this.docs.values()].filter((d) => d.dirty).length;
    return {
      configured: !!this.serverUrl,
      online: navigator.onLine,
      pending,
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      error: this.lastError
    };
  }

  /* ---- startup --------------------------------------------------------- */

  async init(defaults) {
    this.db = await idbOpen();

    const all = (await idbTx(this.db, 'docs', 'readonly', (os) => os.getAll())) || [];
    for (const row of all) this.docs.set(row.id, row);

    const meta = (await idbTx(this.db, 'meta', 'readonly', (os) => os.getAll())) || [];
    for (const m of meta) {
      if (m.k === 'lastRev') this.lastRev = Number(m.v) || 0;
      if (m.k === 'serverUrl') this.serverUrl = String(m.v || '');
      if (m.k === 'lastSyncAt') this.lastSyncAt = Number(m.v) || null;
    }

    // Default the server to wherever this page came from, which is right when
    // the server is hosting the PWA. In the native app the origin is
    // capacitor://localhost, so it has to be set by hand in Settings.
    if (!this.serverUrl && /^https?:$/.test(location.protocol)) {
      this.serverUrl = location.origin;
      await this._setMeta('serverUrl', this.serverUrl);
    }

    if (!this.docs.size) await this._importLegacy(defaults);

    const docMap = {};
    for (const [id, row] of this.docs) docMap[id] = row.body;
    const state = docsToState(docMap, defaults);
    this._snapshot(state);
    return state;
  }

  /**
   * One-time import of the old single-blob localStorage format. Everything
   * comes in marked dirty so it pushes to the server on the first sync. The
   * original key is deliberately left in place as a fallback.
   */
  async _importLegacy(defaults) {
    let raw = null;
    try { raw = localStorage.getItem(LEGACY_KEY); } catch { /* unavailable */ }
    if (!raw) return;

    let parsed;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object') return;

    const merged = {
      ...defaults,
      ...parsed,
      profile: { ...defaults.profile, ...(parsed.profile || {}) },
      config: { ...defaults.config, ...(parsed.config || {}) },
      cycle: { ...defaults.cycle, ...(parsed.cycle || {}) }
    };
    merged.config.ramp = { ...defaults.config.ramp, ...(parsed.config?.ramp || {}) };

    const now = Date.now();
    for (const [id, body] of Object.entries(stateToDocs(merged))) {
      this.docs.set(id, { id, body, updatedAt: now, dirty: 1 });
    }
    await this._writeDocs([...this.docs.values()]);
    console.info(`[sync] imported ${this.docs.size} documents from localStorage`);
  }

  /* ---- local writes ---------------------------------------------------- */

  _snapshot(state) {
    this._snapshots.clear();
    for (const [id, body] of Object.entries(stateToDocs(state))) {
      this._snapshots.set(id, JSON.stringify(body));
    }
  }

  /**
   * Persist whatever actually changed. The app calls this after every edit, so
   * it re-derives documents and writes only the ones whose contents differ —
   * that way an unrelated session never gets a new updatedAt and never causes
   * a spurious conflict.
   */
  async persist(state) {
    const next = stateToDocs(state);
    const now = Date.now();
    const changed = [];

    for (const [id, body] of Object.entries(next)) {
      const serialised = JSON.stringify(body);
      if (this._snapshots.get(id) === serialised) continue;
      this._snapshots.set(id, serialised);
      const row = { id, body, updatedAt: now, dirty: 1 };
      this.docs.set(id, row);
      changed.push(row);
    }
    if (!changed.length) return;

    await this._writeDocs(changed);
    this._emit('local');
    this.scheduleSync(1500);
  }

  async _writeDocs(rows) {
    if (!this.db || !rows.length) return;
    await idbTx(this.db, 'docs', 'readwrite', (os) => { for (const r of rows) os.put(r); });
  }

  async _setMeta(k, v) {
    if (!this.db) return;
    await idbTx(this.db, 'meta', 'readwrite', (os) => os.put({ k, v: String(v) }));
  }

  /* ---- server ---------------------------------------------------------- */

  async setServerUrl(url) {
    this.serverUrl = (url || '').replace(/\/+$/, '');
    await this._setMeta('serverUrl', this.serverUrl);
    this.lastError = null;
    this._emit('config');
  }

  async testServer(url) {
    const base = (url || this.serverUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('No server address set.');
    const res = await fetch(`${base}/api/health`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Server answered ${res.status}`);
    return res.json();
  }

  scheduleSync(delay = 1500) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.sync().catch(() => {}), delay);
  }

  /**
   * Push local changes, then pull anything new. Push first so that a document
   * edited here wins against an older copy on the server rather than being
   * overwritten by the pull that follows.
   */
  async sync() {
    if (this.syncing || !this.serverUrl || !navigator.onLine) return this.status();
    this.syncing = true;
    this._emit('sync-start');
    let remoteChanged = false;

    try {
      const dirty = [...this.docs.values()].filter((d) => d.dirty);
      if (dirty.length) {
        const res = await fetch(`${this.serverUrl}/api/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            docs: dirty.map((d) => ({ id: d.id, body: d.body, updatedAt: d.updatedAt }))
          })
        });
        if (!res.ok) throw new Error(`Push failed: ${res.status}`);
        const out = await res.json();

        const clean = [];
        for (const id of out.applied) {
          const row = this.docs.get(id);
          if (row) { row.dirty = 0; clean.push(row); }
        }

        // A stale rejection means the server already holds something newer.
        // Take the server's copy: it is the system of record, and the pull
        // below would bring it anyway.
        for (const r of out.rejected || []) {
          if (r.reason !== 'stale') {
            console.warn('[sync] rejected', r);
            continue;
          }
          const row = { id: r.id, body: r.serverBody, updatedAt: r.serverUpdatedAt, dirty: 0 };
          this.docs.set(r.id, row);
          this._snapshots.set(r.id, JSON.stringify(r.serverBody));
          clean.push(row);
          remoteChanged = true;
          console.warn(`[sync] ${r.id}: server copy was newer, local edit discarded`);
        }
        await this._writeDocs(clean);
      }

      const pullRes = await fetch(`${this.serverUrl}/api/pull?since=${this.lastRev}`, { cache: 'no-store' });
      if (!pullRes.ok) throw new Error(`Pull failed: ${pullRes.status}`);
      const pulled = await pullRes.json();

      const incoming = [];
      for (const doc of pulled.docs || []) {
        const local = this.docs.get(doc.id);
        // A dirty local copy that is newer stays put; the next push sends it.
        if (local?.dirty && local.updatedAt > doc.updatedAt) continue;
        if (local && local.updatedAt === doc.updatedAt && !local.dirty) continue;
        const row = { id: doc.id, body: doc.body, updatedAt: doc.updatedAt, dirty: 0 };
        this.docs.set(doc.id, row);
        this._snapshots.set(doc.id, JSON.stringify(doc.body));
        incoming.push(row);
        remoteChanged = true;
      }
      if (incoming.length) await this._writeDocs(incoming);

      this.lastRev = pulled.rev ?? this.lastRev;
      this.lastSyncAt = Date.now();
      this.lastError = null;
      await this._setMeta('lastRev', this.lastRev);
      await this._setMeta('lastSyncAt', this.lastSyncAt);
    } catch (err) {
      this.lastError = err.message || String(err);
    } finally {
      this.syncing = false;
      this._emit(remoteChanged ? 'remote' : 'sync-end');
    }
    return this.status();
  }

  /** Current documents reassembled into the app's state shape. */
  toState(defaults) {
    const docMap = {};
    for (const [id, row] of this.docs) docMap[id] = row.body;
    const state = docsToState(docMap, defaults);
    this._snapshot(state);
    return state;
  }

  /** Everything, for the export button. */
  exportAll() {
    const out = {};
    for (const [id, row] of this.docs) out[id] = row.body;
    return { exportedAt: new Date().toISOString(), docs: out };
  }

  async importAll(payload) {
    const docs = payload?.docs && typeof payload.docs === 'object' ? payload.docs : null;
    if (!docs) throw new Error('Not an export from this app.');
    const now = Date.now();
    const rows = [];
    for (const [id, body] of Object.entries(docs)) {
      if (!/^(config|session:\d{1,2}-\d{1,2})$/.test(id)) continue;
      rows.push({ id, body, updatedAt: now, dirty: 1 });
    }
    if (!rows.length) throw new Error('Nothing importable in that file.');
    for (const r of rows) this.docs.set(r.id, r);
    await this._writeDocs(rows);
    this._emit('local');
  }

  async wipeLocal() {
    if (!this.db) return;
    await idbTx(this.db, 'docs', 'readwrite', (os) => os.clear());
    await idbTx(this.db, 'meta', 'readwrite', (os) => os.clear());
    this.docs.clear();
    this._snapshots.clear();
    this.lastRev = 0;
    this.lastSyncAt = null;
  }
}

const SBSStore = {
  Store,
  stateToDocs,
  docsToState,
  LEGACY_KEY
};

if (typeof window !== 'undefined') window.SBSStore = SBSStore;
if (typeof module !== 'undefined' && module.exports) module.exports = SBSStore;
