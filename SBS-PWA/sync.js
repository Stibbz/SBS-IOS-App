/* ============================================================================
   SBS store and sync
   ----------------------------------------------------------------------------
   Owns persistence so the rest of the app does not have to think about it.

   Local storage is IndexedDB, not localStorage: it survives better, it is not
   limited to ~5 MB, and it does not serialise the whole log on every keystroke.
   The old localStorage blob is imported once and then left alone as a safety
   net. Only "Reset this device" deletes it.

   The server is the system of record. IndexedDB is a cache plus an outbox:
   everything is written locally first so a whole session can be logged with no
   signal, then pushed when the server is reachable again.

   Documents mirror the server's model:
     config              -> profile, config, cycle
     session:<week>-<day> -> one training session, with its heart-rate summary

   Per document, not one big blob, so logging on the phone cannot clobber an
   unrelated edit made on the desktop.

   Nothing is lost when two devices edit the same workout. Every change is
   stamped (`m`, its time) on the set, exercise or workout it touched. Each
   push names the server rev the device last saw; when the server holds a
   newer one it merges the two copies set by set and sends the result back,
   and the copy it replaced stays in the server's history.
   ========================================================================= */

'use strict';

const IDB_VERSION = 1;
const LEGACY_KEY = 'sbs.hypertrophy.v1';
const PROFILE_KEY = 'sbs.profile';

/* --------------------------------------------------------------------------
   People
   Each person's log lives in its own IndexedDB database on the device and
   under its own user on the server. The default profile keeps the original
   database name, so a device from before profiles carries on untouched.
   -------------------------------------------------------------------------- */

function currentProfile() {
  let p = null;
  try { p = localStorage.getItem(PROFILE_KEY); } catch { /* private mode */ }
  return p && /^[a-z0-9][a-z0-9-]{0,31}$/.test(p) ? p : 'default';
}

function setProfile(id) {
  try {
    if (id === 'default') localStorage.removeItem(PROFILE_KEY);
    else localStorage.setItem(PROFILE_KEY, id);
  } catch { /* private mode */ }
}

const idbName = (profile) => (profile === 'default' ? 'sbs' : `sbs-p-${profile}`);

/* When the server takes people from the login proxy (USER_HEADER), the login
   decides whose log this is, not the profile picker. The device remembers the
   last login and opens that person's database, so signing in as someone else
   on a shared device just opens their log. The owner's login keeps 'sbs'. */
const LOGIN_KEY = 'sbs.login';
function currentLogin() {
  try { return localStorage.getItem(LOGIN_KEY) || null; } catch { return null; }
}
function setLogin(user) {
  try {
    if (user) localStorage.setItem(LOGIN_KEY, user);
    else localStorage.removeItem(LOGIN_KEY);
  } catch { /* private mode */ }
}
const loginDbName = (user) => (user === 'default' ? 'sbs' : `sbs-u-${user}`);
const dbNameFor = (profile, login) => (login ? loginDbName(login) : idbName(profile));

/* --------------------------------------------------------------------------
   IndexedDB helpers
   -------------------------------------------------------------------------- */

function idbOpen(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, IDB_VERSION);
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
      cycle: state.cycle,
      cycles: state.cycles || []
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
   Change stamps
   Before a workout is saved, every set, exercise and the workout itself is
   compared with the copy last saved, and whatever changed gets `m` = now. The
   server's merge uses these, not the order pushes happen to arrive in.
   -------------------------------------------------------------------------- */

const SCALARS_SKIP = new Set(['sets', 'm', 'lifts', 'accessories', 'upperBack']);
function ownFields(x) {
  if (!x || typeof x !== 'object') return JSON.stringify(x ?? null);
  const out = {};
  for (const k of Object.keys(x).sort()) if (!SCALARS_SKIP.has(k)) out[k] = x[k];
  return JSON.stringify(out);
}
function stampSets(prev = [], next = [], now) {
  next.forEach((set, i) => {
    if (!set || typeof set !== 'object') return;
    const before = prev[i];
    const { m: _a, ...x } = set;
    const { m: _b, ...y } = before || {};
    if (!before || JSON.stringify(x) !== JSON.stringify(y)) set.m = now;
  });
}
function stampHolder(prev, next, now) {
  if (!next || typeof next !== 'object') return;
  if (!prev || ownFields(prev) !== ownFields(next)) next.m = now;
  stampSets(prev?.sets, next.sets, now);
}
/** Mark what changed in a workout since `prev`. Mutates `next`. */
function stampSession(prev, next, now) {
  if (!next || typeof next !== 'object') return;
  if (!prev || ownFields(prev) !== ownFields(next)) next.m = now;
  for (const [id, entry] of Object.entries(next.lifts || {})) stampHolder(prev?.lifts?.[id], entry, now);
  if (next.upperBack) stampHolder(prev?.upperBack, next.upperBack, now);
  (next.accessories || []).forEach((a) => {
    stampHolder((prev?.accessories || []).find((p) => p?.name === a?.name), a, now);
  });
}

/* --------------------------------------------------------------------------
   Talking to the server
   --------------------------------------------------------------------------
   Every call to the server fails in one of three ways, and they need different
   words on screen:

     offline  the request never got an answer (no signal, airplane mode, the
              network still coming up after reconnecting). Nothing is wrong;
              changes wait in the outbox and go up on the next try.
     auth     the SSO gate in front of the server answered instead of the
              server: a redirect to its login page, a 401/403, or a login page
              served as HTML. Only signing in again fixes it.
     server   the server itself answered with an error.
     mismatch this device last synced as a different person than the server
              now says it is talking to. Nothing is pushed or pulled until
              that is sorted out, so one person's log never lands in another's.

   Redirects are never followed. A followed redirect to the login page on
   another origin fails exactly like a dead network, and one on the same origin
   returns HTML that would only fail later as a JSON parse error.
   -------------------------------------------------------------------------- */

class SyncError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

async function apiFetch(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...opts, redirect: 'manual' });
  } catch (err) {
    throw new SyncError('offline', 'Server not reachable');
  }
  if (res.status === 409) {
    const err = new SyncError('mismatch', 'This device holds someone else\'s log. Switch person or reset this device.');
    try { const body = await res.json(); err.user = body.user; err.mode = body.mode; } catch { /* older server */ }
    throw err;
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)
      || res.status === 401 || res.status === 403) {
    throw new SyncError('auth', 'Signed out of the server. Tap Sign in.');
  }
  if (!res.ok) throw new SyncError('server', `Server answered ${res.status}`);
  if (!/json/i.test(res.headers.get('content-type') || '')) {
    throw new SyncError('auth', 'Got a web page instead of data. Tap Sign in.');
  }
  try {
    return await res.json();
  } catch (err) {
    throw new SyncError('server', 'Server sent an unreadable answer');
  }
}

// After a failed attempt that looked like no network, try again soon rather
// than waiting for the minute poll: the 'online' event can fire before the
// connection actually carries traffic.
const RETRY_DELAYS = [3_000, 10_000, 30_000];

/* --------------------------------------------------------------------------
   Store
   -------------------------------------------------------------------------- */

/** Settings somebody actually filled in, as opposed to the blank ones a new device starts with. */
const isSetUp = (config) => !!config?.cycle?.startedOn
  || Object.values(config?.config?.lifts || {}).some((l) => Number(l?.startTm) > 0);

class Store {
  constructor() {
    this._epoch = 0;            // goes up with every reset, so a sync begun before it is dropped
    this.adopting = false;      // true while the app takes in a first pull
    this.backup = null;         // { at, failed }: the server's backups, told to the owner only
    this.profile = currentProfile();
    this.user = null;           // who the server said this log belongs to
    this.db = null;
    this.docs = new Map();      // id -> { id, body, updatedAt, dirty }
    this.lastRev = 0;
    this.serverUrl = '';
    this.lastSyncAt = null;
    this.lastError = null;
    this.errorKind = null;      // 'offline' | 'auth' | 'server' | null
    this._retries = 0;
    this.syncing = false;
    this.listeners = new Set();
    this.lastIncoming = new Set(); // ids the last sync replaced with server copies
    this._snapshots = new Map(); // id -> JSON string at last write, to detect changes
    this._held = new Map();     // id -> { rev, snap } the app still shows, while docs already has a newer copy
    this._unwritten = new Set(); // ids this device could not store yet
    this._timer = null;
    this.device = null;         // a random id for this browser, so the server can tell devices apart
    // A fresh connection earns a fresh set of quick retries.
    if (typeof window !== 'undefined') window.addEventListener('online', () => { this._retries = 0; });
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(type) { for (const fn of this.listeners) { try { fn(type, this.status()); } catch (e) { console.error(e); } } }

  status() {
    const dirty = [...this.docs.values()].filter((d) => d.dirty);
    const pending = dirty.length;
    return {
      // The oldest change not yet on the server, so the app can warn when one waits too long.
      pendingSince: pending ? Math.min(...dirty.map((d) => Number(d.updatedAt) || Date.now())) : null,
      configured: !!this.serverUrl,
      // Never synced: what is on this device says nothing about what the server holds.
      firstSync: !!this.serverUrl && !this.lastSyncAt,
      backup: this.backup,
      // navigator.onLine is optimistic, especially on iOS: trust a failed
      // request over it.
      online: navigator.onLine && this.errorKind !== 'offline',
      pending,
      // Changes that exist only in the open app: this device could not store them.
      unsaved: this._unwritten.size > 0,
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      error: this.errorKind === 'offline' ? null : this.lastError,
      needsSignIn: this.errorKind === 'auth',
      mismatch: this.errorKind === 'mismatch'
    };
  }

  /**
   * A newer copy of a document is about to replace the one on screen. Until the
   * app takes it in (toState), remember what the screen was built from: an edit
   * made there must go up as a change to that copy, so the server merges the
   * two, and never as a change to the newer one, which would undo it.
   */
  _hold(id) {
    if (this._held.has(id)) return;
    this._held.set(id, { rev: this.docs.get(id)?.rev ?? null, snap: this._snapshots.get(id) });
  }

  /* ---- startup --------------------------------------------------------- */

  async init(defaults) {
    this.dbName = dbNameFor(this.profile, currentLogin());
    this.db = await this._openDb();
    this._listenToTabs();

    const all = (await idbTx(this.db, 'docs', 'readonly', (os) => os.getAll())) || [];
    for (const row of all) this.docs.set(row.id, row);

    const meta = (await idbTx(this.db, 'meta', 'readonly', (os) => os.getAll())) || [];
    for (const m of meta) {
      if (m.k === 'lastRev') this.lastRev = Number(m.v) || 0;
      if (m.k === 'serverUrl') this.serverUrl = String(m.v || '');
      if (m.k === 'lastSyncAt') this.lastSyncAt = Number(m.v) || null;
      if (m.k === 'user') this.user = String(m.v || '') || null;
      if (m.k === 'device') this.device = String(m.v || '') || null;
    }
    if (!this.device) {
      this.device = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).slice(0, 36);
      await this._setMeta('device', this.device);
    }
    // Ask the browser not to clear this site's storage on its own (Safari can,
    // after a few idle weeks). Unsent sets live here until the server has them.
    try { if (navigator.storage?.persist) navigator.storage.persist().catch(() => {}); } catch { /* unsupported */ }

    // Default the server to wherever this page came from, which is right when
    // the server is hosting the PWA. In the native app the origin is
    // capacitor://localhost, so it has to be set by hand in Settings.
    if (!this.serverUrl && /^https?:$/.test(location.protocol)) {
      this.serverUrl = location.origin;
      await this._setMeta('serverUrl', this.serverUrl);
    }

    if (!this.docs.size && this.dbName === 'sbs') await this._importLegacy(defaults);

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
  async persist(state, { except } = {}) {
    const next = stateToDocs(state);
    const now = Date.now();
    const changed = [];

    for (const [id, body] of Object.entries(next)) {
      // Documents just replaced by a newer server copy: the state passed in
      // predates them, so writing it back would undo the other device's edit.
      if (except?.has(id)) continue;
      let serialised = JSON.stringify(body);
      const held = this._held.get(id);
      const before = held ? held.snap : this._snapshots.get(id);
      if (before === serialised) continue;
      if (id.startsWith('session:')) {
        // Stamp the live state's own objects, so the stamps stay with it.
        const key = id.slice('session:'.length);
        const live = state.sessions?.[key];
        const prev = before ? JSON.parse(before) : null;
        if (prev) delete prev.hr; // the stored copy carries the heart-rate summary; the live session doesn't
        stampSession(prev, live, now);
        body.m = live?.m;
        Object.assign(body, { ...live, hr: body.hr });
        serialised = JSON.stringify(body);
      }
      this._snapshots.set(id, serialised);
      const row = { id, body, updatedAt: now, dirty: 1, rev: (held || this.docs.get(id))?.rev ?? null };
      if (held) held.snap = serialised;
      this.docs.set(id, row);
      changed.push(row);
    }
    if (!changed.length) return;

    // A device that cannot store it can still send it, so sync either way.
    try { await this._writeDocs(changed); } finally {
      this._emit('local');
      this.scheduleSync(1500);
    }
  }

  async _writeDocs(rows) {
    if (!rows.length) return;
    // Along with anything an earlier write could not store.
    const ids = new Set([...this._unwritten, ...rows.map((r) => r.id)]);
    for (const id of ids) this._unwritten.add(id);
    const put = (os) => { for (const id of ids) if (this.docs.has(id)) os.put(this.docs.get(id)); };
    try {
      if (!this.db) throw new Error('No database');
      await idbTx(this.db, 'docs', 'readwrite', put);
    } catch {
      // iOS can drop the connection while the app is in the background, and
      // every write after that fails. A fresh connection works again.
      this.db = await this._openDb();
      await idbTx(this.db, 'docs', 'readwrite', put);
    }
    for (const id of ids) this._unwritten.delete(id);
    this._tabs?.postMessage('changed');
  }

  async _openDb() {
    const db = await idbOpen(this.dbName);
    db.onversionchange = () => db.close();
    return db;
  }

  /* ---- other tabs ------------------------------------------------------ */

  /** Tabs of one browser share the database, so each takes in what another wrote. */
  _listenToTabs() {
    if (typeof BroadcastChannel === 'undefined' || this._tabs) return;
    this._tabs = new BroadcastChannel(`sbs-tabs:${this.dbName}`);
    this._tabs.onmessage = (ev) => {
      if (ev.data === 'wiped') location.reload();
      else this.readOtherTabs().catch(() => {});
    };
  }

  async readOtherTabs() {
    if (!this.db) return;
    const rows = (await idbTx(this.db, 'docs', 'readonly', (os) => os.getAll())) || [];
    let changed = false;
    for (const row of rows) {
      const ours = this.docs.get(row.id);
      if (ours && row.updatedAt <= ours.updatedAt && (row.rev || 0) <= (ours.rev || 0)) continue;
      const body = JSON.stringify(row.body);
      if (!ours || JSON.stringify(ours.body) !== body) {
        this._hold(row.id);
        this._snapshots.set(row.id, body);
        changed = true;
      }
      this.docs.set(row.id, row);
    }
    if (changed) this._emit('remote');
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
    this.errorKind = null;
    this._emit('config');
  }

  async testServer(url) {
    const base = (url || this.serverUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('No server address set.');
    return apiFetch(`${base}/api/health`);
  }

  _headers(extra = {}) {
    return { 'X-SBS-Profile': this.profile, ...extra };
  }

  /** People on the server: { mode: 'profile' | 'header', profiles: [{ id, name }] }. */
  async listProfiles() {
    if (!this.serverUrl) throw new Error('Set a server address first.');
    return apiFetch(`${this.serverUrl}/api/profiles`, { headers: this._headers() });
  }

  async saveProfile(id, name) {
    if (!this.serverUrl) throw new Error('Set a server address first.');
    return apiFetch(`${this.serverUrl}/api/profiles`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id, name })
    });
  }

  /** Remember a different person and reload; each person has their own database. */
  switchProfile(id) {
    setProfile(id);
    location.reload();
  }

  scheduleSync(delay = 1500) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.sync().catch(() => {}), delay);
  }

  /**
   * Take in everything the server has that this device doesn't. On a device's
   * first pull the server's settings also replace unsent local ones: those
   * were made without having seen the real ones. Unsent workouts still stay,
   * and the push that follows merges them.
   */
  async _pull({ first = false } = {}) {
    const epoch = this._epoch;
    const pulled = await apiFetch(`${this.serverUrl}/api/pull?since=${this.lastRev}`, { headers: this._headers() });
    this._checkEpoch(epoch);
    await this._rememberUser(pulled.user, pulled.mode);
    this.backup = pulled.backup || null;

    const incoming = [];
    for (const doc of pulled.docs || []) {
      const local = this.docs.get(doc.id);
      // An unsent local copy stays put: the next push sends it on its old
      // base, and the server merges the two.
      if (local?.dirty && !(first && doc.id === 'config' && isSetUp(doc.body))) continue;
      if (local && local.rev != null && local.rev === doc.rev) continue;
      const row = { id: doc.id, body: doc.body, updatedAt: doc.updatedAt, dirty: 0, rev: doc.rev ?? null };
      this._hold(doc.id);
      this.docs.set(doc.id, row);
      this._snapshots.set(doc.id, JSON.stringify(doc.body));
      incoming.push(row);
      this.lastIncoming.add(doc.id);
    }
    // Hand the log to the app at once, before anything is awaited: a save
    // from the blank state still on screen would mark the settings as edited.
    if (first && incoming.length) {
      this.adopting = true;
      try { this._emit('remote'); } finally { this.adopting = false; }
    }
    if (incoming.length) await this._writeDocs(incoming);
    return { rev: pulled.rev, changed: incoming.length > 0 };
  }

  /**
   * Push local changes, then pull anything new. Push first so that a document
   * edited here wins against an older copy on the server rather than being
   * overwritten by the pull that follows. The one exception is a device's
   * first sync, which pulls before it pushes.
   */
  async sync() {
    if (this.syncing || !this.serverUrl || !navigator.onLine) return this.status();
    this.syncing = true;
    this._emit('sync-start');
    let remoteChanged = false;
    this.lastIncoming = new Set();
    const epoch = this._epoch;

    try {
      // A device that has never synced looks before it speaks: whatever it
      // holds is blank or stand-in settings, and must not go up first.
      if (!this.lastSyncAt) {
        const first = await this._pull({ first: true });
        if (first.changed) remoteChanged = true;
      }

      const dirty = [...this.docs.values()].filter((d) => d.dirty);
      if (dirty.length) {
        // What was sent, so an edit made while the push is in flight is not marked as sent.
        const sent = new Map(dirty.map((d) => [d.id, d.updatedAt]));
        const out = await apiFetch(`${this.serverUrl}/api/push`, {
          method: 'POST',
          headers: this._headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            // The server refuses the push if it now names someone else.
            user: this.user || undefined,
            device: this.device || undefined,
            docs: dirty.map((d) => ({ id: d.id, body: d.body, updatedAt: d.updatedAt, baseRev: d.rev ?? undefined }))
          })
        });
        this._checkEpoch(epoch);
        await this._rememberUser(out.user, out.mode);

        const clean = [];
        for (const a of out.applied || []) {
          const id = typeof a === 'string' ? a : a.id;
          const row = this.docs.get(id);
          if (!row) continue;
          if (typeof a === 'object' && a.rev != null) row.rev = a.rev;
          if (row.updatedAt === sent.get(id)) row.dirty = 0;
          clean.push(row);
        }

        // The server merged our copy with a newer one: take the merged copy.
        // If this device changed the workout again meanwhile, keep that edit
        // dirty on its old base, so the next push merges once more.
        for (const r of out.merged || []) {
          const row = this.docs.get(r.id);
          if (row && row.updatedAt !== sent.get(r.id)) { clean.push(row); continue; }
          const next = { id: r.id, body: r.body, updatedAt: r.updatedAt, dirty: 0, rev: r.rev };
          this._hold(r.id);
          this.docs.set(r.id, next);
          this._snapshots.set(r.id, JSON.stringify(r.body));
          clean.push(next);
          remoteChanged = true;
          this.lastIncoming.add(r.id);
        }
        for (const r of out.rejected || []) console.warn('[sync] rejected', r);
        await this._writeDocs(clean);
      }

      const pulled = await this._pull();
      if (pulled.changed) remoteChanged = true;

      this.lastRev = pulled.rev ?? this.lastRev;
      this.lastSyncAt = Date.now();
      this.lastError = null;
      this.errorKind = null;
      this._retries = 0;
      await this._setMeta('lastRev', this.lastRev);
      await this._setMeta('lastSyncAt', this.lastSyncAt);
    } catch (err) {
      // A login proxy that names a different person: open their log instead.
      if (err.kind === 'mismatch' && err.mode && this._followLogin(err.user, err.mode)) return this.status();
      if (err.kind === 'switch') return this.status();
      if (err.kind === 'reset') { this.scheduleSync(0); return this.status(); }
      this.lastError = err.message || String(err);
      this.errorKind = err instanceof SyncError ? err.kind : 'server';
      if (this.errorKind === 'offline' && this._retries < RETRY_DELAYS.length) {
        this.scheduleSync(RETRY_DELAYS[this._retries++]);
      }
    } finally {
      this.syncing = false;
      this._emit(remoteChanged ? 'remote' : 'sync-end');
    }
    return this.status();
  }

  /** The device was reset while this sync was on its way: its answer belongs to the old copy. */
  _checkEpoch(epoch) {
    if (epoch !== this._epoch) throw new SyncError('reset', 'Reset during sync');
  }

  /**
   * The first answer from the server says whose log this is; every later one
   * must say the same. An older server sends no user and is taken at its word.
   */
  async _rememberUser(user, mode) {
    if (!user) return;
    if (mode && this._followLogin(user, mode)) throw new SyncError('switch', 'Opening your log');
    if (this.user && this.user !== user) {
      throw new SyncError('mismatch', 'This device holds someone else\'s log. Switch person or reset this device.');
    }
    if (!this.user) {
      this.user = user;
      await this._setMeta('user', user);
    }
  }

  /**
   * Keeps the device on the database that belongs to the server's answer.
   * Returns true when that means reloading into another database.
   */
  _followLogin(user, mode) {
    const login = mode === 'header' ? user : null;
    if (login === currentLogin() && this.dbName === dbNameFor(this.profile, login)) return false;
    setLogin(login);
    const want = dbNameFor(this.profile, login);
    if (want === this.dbName) return false;
    location.reload();
    return true;
  }

  /** Earlier versions of a document on the server: { current, versions: [...] }. */
  async history(id) {
    if (!this.serverUrl) throw new Error('No server: versions are kept on the server.');
    return apiFetch(`${this.serverUrl}/api/history?id=${encodeURIComponent(id)}`, { headers: this._headers() });
  }

  /** Put an earlier version back on the server and on this device. */
  async restore(id, rev) {
    if (!this.serverUrl) throw new Error('No server: versions are kept on the server.');
    const doc = await apiFetch(`${this.serverUrl}/api/restore`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id, rev, device: this.device || undefined })
    });
    const row = { id: doc.id, body: doc.body, updatedAt: doc.updatedAt, dirty: 0, rev: doc.rev };
    this._hold(doc.id);
    this.docs.set(doc.id, row);
    this._snapshots.set(doc.id, JSON.stringify(doc.body));
    await this._writeDocs([row]);
    this.lastIncoming = new Set([doc.id]);
    this._emit('remote');
    return doc;
  }

  /** Current documents reassembled into the app's state shape. */
  toState(defaults) {
    const docMap = {};
    for (const [id, row] of this.docs) docMap[id] = row.body;
    const state = docsToState(docMap, defaults);
    this._snapshot(state);
    this._held.clear();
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
    const skipped = [];
    for (const [id, body] of Object.entries(docs)) {
      // Same names the server accepts (VALID_ID there): later cycles are "session:c2:1-0".
      if (!/^(config|session:(c\d{1,3}:)?\d{1,2}-\d{1,2})$/.test(id)) { skipped.push(id); continue; }
      // On top of the copy it replaces: the server keeps that one as an earlier version.
      rows.push({ id, body, updatedAt: now, dirty: 1, rev: this.docs.get(id)?.rev ?? null });
    }
    if (!rows.length) throw new Error('Nothing importable in that file.');
    for (const r of rows) this.docs.set(r.id, r);
    await this._writeDocs(rows);
    this._emit('local');
    return { restored: rows.length, skipped: skipped.length };
  }

  async wipeLocal() {
    if (!this.db) return;
    this._epoch++;
    await idbTx(this.db, 'docs', 'readwrite', (os) => os.clear());
    await idbTx(this.db, 'meta', 'readwrite', (os) => os.clear());
    if (this.device) await this._setMeta('device', this.device);
    this.docs.clear();
    this._snapshots.clear();
    this._held.clear();
    this._unwritten.clear();
    this._tabs?.postMessage('wiped');
    this.lastRev = 0;
    this.lastSyncAt = null;
    this.user = null;
    if (this.errorKind === 'mismatch') { this.errorKind = null; this.lastError = null; }
    // The old localStorage blob is kept as a safety net, but a deliberate
    // reset must take it too: init() re-imports it into an empty store as
    // dirty documents, which would push the wiped data straight back.
    try { localStorage.removeItem(LEGACY_KEY); } catch (err) { /* private mode */ }
  }
}

const SBSStore = {
  Store,
  stampSession,
  currentProfile,
  setProfile,
  stateToDocs,
  docsToState,
  LEGACY_KEY
};

if (typeof window !== 'undefined') window.SBSStore = SBSStore;
if (typeof module !== 'undefined' && module.exports) module.exports = SBSStore;
