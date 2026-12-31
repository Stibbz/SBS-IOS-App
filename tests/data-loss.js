#!/usr/bin/env node
/*
 * Tries to lose a logged set, against a real sync server on a throwaway
 * database. Every scenario from the no-data-loss plan; any set that goes
 * missing fails the run. Synthetic numbers only.
 *
 *   node tests/data-loss.js
 *
 * The browser half (two real PWA tabs, a tab killed mid-save) is
 * tests/data-loss-browser.js.
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbs-loss-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
const flags = Number(process.versions.node.split('.')[0]) < 23 ? ['--experimental-sqlite', '--no-warnings'] : [];

let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) failures++; };

const server = spawn(process.execPath, [...flags, path.join(root, 'server/server.js')], {
  env: { ...process.env, PORT: String(port), DATA_DIR: dataDir }, stdio: 'ignore'
});

const api = async (p, opts = {}) => {
  const res = await fetch(base + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  return res.json();
};

/** A tiny device: its own copy of each document and the rev it last saw. */
class Device {
  constructor(name) { this.name = name; this.docs = new Map(); this.rev = 0; }
  doc(id) { return this.docs.get(id)?.body; }
  edit(id, fn) {
    const row = this.docs.get(id) || { body: null, rev: null };
    row.body = fn(JSON.parse(JSON.stringify(row.body)));
    row.updatedAt = Date.now();
    row.dirty = true;
    this.docs.set(id, row);
  }
  async push() {
    const dirty = [...this.docs].filter(([, r]) => r.dirty);
    if (!dirty.length) return {};
    const out = await api('/api/push', { method: 'POST', body: JSON.stringify({
      device: this.name, docs: dirty.map(([id, r]) => ({ id, body: r.body, updatedAt: r.updatedAt, baseRev: r.rev ?? undefined }))
    }) });
    for (const a of out.applied) { const r = this.docs.get(a.id); r.rev = a.rev; r.dirty = false; }
    for (const m of out.merged) this.docs.set(m.id, { body: m.body, rev: m.rev, updatedAt: m.updatedAt, dirty: false });
    return out;
  }
  async pull() {
    const out = await api(`/api/pull?since=${this.rev}`);
    for (const d of out.docs) {
      const local = this.docs.get(d.id);
      if (local?.dirty) continue;
      this.docs.set(d.id, { body: d.body, rev: d.rev, updatedAt: d.updatedAt, dirty: false });
    }
    this.rev = out.rev;
  }
  async sync() { await this.push(); await this.pull(); }
}

let clock = 1_000_000;
const tick = () => (clock += 1000);
const set = (weight, reps, extra = {}) => ({ weight, reps, done: true, at: tick(), m: clock, ...extra });
const workout = () => ({ startedAt: tick(), finishedAt: null, lifts: {}, upperBack: null, accessories: [], notes: '' });
const liftSets = (doc, id) => (doc?.lifts?.[id]?.sets || []);
const doneCount = (doc) => {
  let n = 0;
  for (const e of Object.values(doc?.lifts || {})) n += (e.sets || []).filter((x) => x?.done).length;
  n += (doc?.upperBack?.sets || []).filter((x) => x?.done).length;
  for (const a of doc?.accessories || []) n += (a.sets || []).filter((x) => x?.done).length;
  return n;
};

(async () => {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }

  const phone = new Device('phone');
  const tablet = new Device('tablet');
  const S = 'session:1-0';

  // 1. Two devices log different sets in the same workout at the same time.
  phone.edit(S, () => workout());
  await phone.sync(); await tablet.sync();
  phone.edit(S, (d) => { d.lifts.squat = { sets: [set(100, 5), set(100, 5)] }; d.lifts.squat.m = clock; return d; });
  tablet.edit(S, (d) => { d.lifts.bench = { sets: [set(60, 8)] }; d.lifts.bench.m = clock; return d; });
  await phone.push(); await tablet.push();
  await phone.sync(); await tablet.sync();
  for (const dev of [phone, tablet]) {
    ok(liftSets(dev.doc(S), 'squat').length === 2 && liftSets(dev.doc(S), 'bench').length === 1, `Same workout on two devices: both sets survive (${dev.name})`);
  }

  // 2. A phone logs offline for a whole workout, then syncs after the other device edited it.
  const S2 = 'session:1-1';
  phone.edit(S2, () => workout());
  await phone.sync(); await tablet.sync();
  tablet.edit(S2, (d) => { d.notes = 'edited on the tablet'; d.m = tick(); return d; });
  await tablet.sync();
  // Offline: the phone keeps editing its old copy.
  phone.edit(S2, (d) => { d.lifts.deadlift = { sets: [set(140, 5), set(140, 5), set(140, 5), set(140, 9)] }; return d; });
  phone.edit(S2, (d) => { d.accessories.push({ name: 'Cable curls', sets: [set(20, 12), set(20, 11)] }); d.finishedAt = tick(); return d; });
  await phone.sync(); await tablet.sync();
  ok(doneCount(phone.doc(S2)) === 6 && doneCount(tablet.doc(S2)) === 6, 'A whole offline workout survives a newer edit on the other device');
  ok(tablet.doc(S2).notes === 'edited on the tablet', 'and the other device\'s edit survives too');

  // 3. Editing the same set on both: the later edit wins, nothing is duplicated.
  phone.edit(S, (d) => { d.lifts.squat.sets[0] = { ...d.lifts.squat.sets[0], reps: 6, m: tick() }; return d; });
  tablet.edit(S, (d) => { d.lifts.squat.sets[0] = { ...d.lifts.squat.sets[0], reps: 7, m: tick() }; return d; });
  await phone.push(); await tablet.push(); await phone.sync(); await tablet.sync();
  ok(liftSets(phone.doc(S), 'squat')[0].reps === 7 && liftSets(phone.doc(S), 'squat').length === 2, 'Same set edited on both: the later edit wins');

  // 4. A stale device pushes an old copy: newer sets survive, old copy is in history.
  const stale = new Device('old-tab');
  stale.docs.set(S, { body: { ...workout(), lifts: { squat: { sets: [{ weight: 90, reps: 5, done: true, at: 5, m: 5 }] } } }, rev: 1, dirty: true, updatedAt: 5 });
  await stale.push(); await phone.sync();
  ok(liftSets(phone.doc(S), 'squat').length === 2 && liftSets(phone.doc(S), 'bench').length === 1, 'A stale device\'s old copy does not remove newer sets');
  const hist = await api(`/api/history?id=${encodeURIComponent(S)}`);
  ok(hist.versions.length >= 1, 'The copy a merge replaced is kept in history');

  // 5. A deleted set stays deleted on every device (when nobody else touched it).
  phone.edit(S, (d) => { d.lifts.bench.sets[0] = { weight: null, reps: null, done: false, at: null, m: tick() }; return d; });
  await phone.sync(); await tablet.sync();
  ok(!liftSets(tablet.doc(S), 'bench')[0]?.done, 'A cleared set stays cleared on the other device');

  // 6. Restore: an earlier version comes back, and the replaced copy is kept.
  const before = await api(`/api/history?id=${encodeURIComponent(S)}`);
  const pick = before.versions[before.versions.length - 1];
  const restored = await api('/api/restore', { method: 'POST', body: JSON.stringify({ id: S, rev: pick.rev, device: 'phone' }) });
  const after = await api(`/api/history?id=${encodeURIComponent(S)}`);
  ok(restored.rev > pick.rev && after.versions.length === before.versions.length + 1, 'Restore brings a version back and keeps the copy it replaced');

  // 6b. A reset empties the workout everywhere, even against a stale offline
  // copy, keeps what was logged after it, and leaves the old copy in history.
  const S3 = 'session:3-0';
  phone.edit(S3, () => ({ ...workout(), m: tick(), finishedAt: tick(), notes: 'test',
    lifts: { bench: { m: clock, sets: [set(60, 8), set(60, 8)] } }, accessories: [{ name: 'Curl', adhoc: true, m: clock, sets: [set(10, 12)] }] }));
  await phone.sync(); await tablet.sync();
  tablet.edit(S3, (d) => { d.lifts.bench.sets.push(set(60, 8)); d.m = clock; return d; });   // offline, before the reset
  const resetAt = tick();
  phone.edit(S3, () => ({ startedAt: null, finishedAt: null, lifts: {}, upperBack: null, accessories: [], notes: '', resetAt, m: tick() }));
  await phone.sync();
  const kept = await api(`/api/history?id=${encodeURIComponent(S3)}`);
  ok(kept.versions[0]?.sets === 3 && kept.versions[0].finished, 'A reset files the copy it empties, however fresh');
  await tablet.sync(); await phone.sync();
  const clean = (d) => doneCount(d) === 0 && !d.finishedAt && !d.startedAt && !d.notes && !d.accessories.length;
  ok(clean(phone.doc(S3)) && clean(tablet.doc(S3)), 'A stale offline copy does not bring a reset workout back');
  tablet.edit(S3, (d) => { d.lifts.bench = { m: tick(), sets: [set(62.5, 8)] }; return d; });
  phone.edit(S3, (d) => { d.notes = 'again'; d.m = tick(); return d; });
  await tablet.sync(); await phone.sync(); await tablet.sync();
  ok(doneCount(phone.doc(S3)) === 1 && doneCount(tablet.doc(S3)) === 1 && tablet.doc(S3).notes === 'again', 'Sets logged after a reset survive the next merge');

  // Only the owner can make a backup.
  ok((await fetch(`${base}/api/backup`, { method: 'POST', headers: { 'X-SBS-Profile': 'second' } })).status === 403, 'Other people cannot make a backup');

  // 7. A backup taken now opens with every workout intact.
  const b = await api('/api/backup', { method: 'POST' });
  const { DatabaseSync } = require('node:sqlite');
  const copy = new DatabaseSync(path.join(dataDir, 'backups', b.file));
  const rows = copy.prepare("SELECT id, body FROM user_docs WHERE user = 'default'").all();
  const s2 = JSON.parse(rows.find((r) => r.id === S2).body);
  ok(rows.length >= 2 && doneCount(s2) === 6, 'A backup holds every workout with every set');
  copy.close();

  // 8. Addresses that cannot be parsed get an error, and the server stays up.
  const raw = (p) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0));
  });
  const codes = [];
  for (const p of ['//', '/%zz', '/%00']) codes.push(await raw(p));
  ok(codes.every((c) => c === 400) && await raw('/api/health') === 200, `Malformed addresses are refused and the server stays up (${codes})`);

  // 9. The owner hears about backups: when the last good one was, and when one fails.
  const good = (await api('/api/pull?since=0')).backup;
  ok(good && !good.failed && Date.now() - good.at < 60000, 'The owner sees when the last backup was made');
  ok((await api('/api/pull?since=0', { headers: { 'X-SBS-Profile': 'second' } })).backup === undefined, 'Other people do not');
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(path.join(dir, `${b.file}.part`));   // in the way of the next backup
  fs.writeFileSync(path.join(dir, `${b.file}.part`, 'x'), '');
  await api('/api/backup', { method: 'POST' });
  const bad = (await api('/api/pull?since=0')).backup;
  ok(bad.failed && bad.at === good.at && fs.existsSync(path.join(dir, b.file)), 'A failed backup is reported and leaves the good one in place');
  fs.rmSync(path.join(dir, `${b.file}.part`), { recursive: true });
  await api('/api/backup', { method: 'POST' });
  ok(!(await api('/api/pull?since=0')).backup.failed, 'and the warning goes once one succeeds');

  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(failures ? `${failures} failed` : 'No set was lost.');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); server.kill(); process.exit(1); });
