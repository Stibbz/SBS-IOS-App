#!/usr/bin/env node
/*
 * The browser half of tests/data-loss.js: the real PWA, served by a real
 * sync server on a throwaway database, in two separate browsers.
 *
 *   - A set logged and the browser killed at once is still there on restart.
 *   - Two browsers logging different sets in one workout both keep both.
 *   - The replaced copy shows under "Earlier versions" and can be restored.
 *   - A new, reset or signed-out device never sends blank settings over real ones.
 *   - An export with workouts from a later cycle restores in full.
 *
 * Needs Playwright with Chromium. Synthetic numbers only.
 *   node tests/data-loss-browser.js
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbs-loss-ui-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const url = `http://127.0.0.1:${port}/`;
const flags = Number(process.versions.node.split('.')[0]) < 23 ? ['--experimental-sqlite', '--no-warnings'] : [];
const server = spawn(process.execPath, [...flags, path.join(root, 'server/server.js')], {
  env: { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data') }, stdio: 'ignore'
});

let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) failures++; };
const KEY = '1-0';

async function open(dir, before) {
  const ctx = await chromium.launchPersistentContext(path.join(tmp, dir), { viewport: { width: 390, height: 844 } });
  const page = ctx.pages()[0] || await ctx.newPage();
  if (before) await before(page);
  await page.goto(url);
  await page.waitForFunction(() => typeof state !== 'undefined' && typeof store !== 'undefined' && !!store.device && !!document.querySelector('h1'));
  return { ctx, page };
}

/** Log a set straight into the app's state and save, as a tap does. */
const logSet = (page, lift, weight, reps) => page.evaluate(([lift, weight, reps, key]) => {
  const s = state.sessions[key] || (state.sessions[key] = { startedAt: Date.now(), finishedAt: null, lifts: {}, upperBack: null, accessories: [], notes: '' });
  const e = s.lifts[lift] || (s.lifts[lift] = { sets: [], single8: null, notes: '' });
  e.sets.push({ weight, reps, done: true, at: Date.now() });
  save();
}, [lift, weight, reps, KEY]);

const sets = (page) => page.evaluate((key) => {
  const s = state.sessions[key];
  return s ? Object.fromEntries(Object.entries(s.lifts).map(([k, e]) => [k, e.sets.filter((x) => x.done).length])) : {};
}, KEY);

// sync() returns at once while another sync runs, such as the one at start-up:
// that one may have left before the latest set, so let it finish first.
const syncNow = (page) => page.evaluate(async () => {
  while (store.syncing) await new Promise((r) => setTimeout(r, 10));
  await store.sync();
  state = seedLifts(store.toState(defaultState()));
});

(async () => {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${url}api/health`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }

  // 1. Log a set and kill the browser in the same instant.
  let a = await open('phone');
  await a.ctx.setOffline(true);
  await logSet(a.page, 'squat', 100, 5);
  await a.ctx.close();
  a = await open('phone');
  ok((await sets(a.page)).squat === 1, 'A set logged right before the app was killed is there on restart');

  // 2. The same workout, logged in two browsers at once.
  await syncNow(a.page);
  const b = await open('tablet');
  await syncNow(b.page);
  await logSet(a.page, 'squat', 100, 5);
  await logSet(b.page, 'bench', 60, 8);
  await syncNow(a.page); await syncNow(b.page); await syncNow(a.page);
  const sa = await sets(a.page); const sb = await sets(b.page);
  ok(sa.squat === 2 && sa.bench === 1 && sb.squat === 2 && sb.bench === 1, 'Two browsers logging one workout both keep every set');

  // 3. The replaced copy is listed and can be put back.
  const h = await a.page.evaluate((key) => store.history(`session:${key}`), KEY);
  ok(h.versions.length >= 1, 'The server lists the copies a save replaced');
  const oldest = h.versions[h.versions.length - 1];
  await a.page.evaluate(([key, rev]) => store.restore(`session:${key}`, rev).then(() => { state = seedLifts(store.toState(defaultState())); }), [KEY, oldest.rev]);
  const after = await a.page.evaluate((key) => store.history(`session:${key}`), KEY);
  ok(after.versions.length === h.versions.length + 1, 'Restoring keeps the copy it replaced');

  // 3b. Sets from another device arrive while a sheet is open here; the sheet is then saved.
  await syncNow(a.page); await syncNow(b.page);
  const squats = (await sets(b.page)).squat || 0;
  await a.page.evaluate((key) => {
    const s = state.sessions[key];
    openNumberSheet({ title: 'Open sheet', value: 1, step: 1, onSave() { s.lifts.row = { sets: [{ weight: 50, reps: 9, done: true, at: Date.now() }] }; save(); } });
  }, KEY);
  await logSet(b.page, 'squat', 101, 4);
  await syncNow(b.page);
  await a.page.evaluate(async () => { while (store.syncing) await new Promise((r) => setTimeout(r, 10)); await store.sync(); });
  await a.page.click('#sheet-panel .btn.primary');
  await a.page.waitForTimeout(200);
  await syncNow(a.page); await syncNow(b.page);
  const s3 = await sets(b.page);
  ok(s3.squat === squats + 1 && s3.row === 1, `Saving an open sheet keeps the sets that came in behind it ${JSON.stringify(s3)}`);

  // 3c. Two tabs on one device, offline, share one store.
  const tab2 = await a.ctx.newPage();
  await tab2.goto(url);
  await tab2.waitForFunction(() => typeof store !== 'undefined' && !!store.device && !!document.querySelector('h1'));
  await tab2.waitForTimeout(300);
  await a.ctx.setOffline(true);
  await logSet(a.page, 'curl', 10, 12);
  await a.page.waitForTimeout(150);
  await logSet(tab2, 'curl', 11, 11);
  await a.page.waitForTimeout(150);
  ok((await sets(tab2)).curl === 2 && (await sets(a.page)).curl === 2, 'Two tabs see each other\'s sets');
  await tab2.close();

  // 3d. iOS drops the database connection while the app is in the background.
  await a.page.evaluate(() => store.db.close());
  await logSet(a.page, 'curl', 12, 10);
  await a.page.waitForTimeout(150);
  await a.ctx.close();
  a = await open('phone');
  ok((await sets(a.page)).curl === 3, 'A set logged after the database connection dropped is still written');
  const told = await a.page.evaluate(async (key) => {
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = () => { throw new DOMException('full', 'QuotaExceededError'); };
    state.sessions[key].notes = 'x'; save();
    await new Promise((r) => setTimeout(r, 200));
    const during = store.status().unsaved;
    IDBDatabase.prototype.transaction = real;
    state.sessions[key].notes = 'xy'; save();
    await new Promise((r) => setTimeout(r, 200));
    return [during, store.status().unsaved];
  }, KEY);
  ok(told[0] === true && told[1] === false, `A save the phone refuses is reported, and cleared once it works ${told}`);

  // 4. A device that has not synced yet waits, and never sends blank settings.
  await a.page.evaluate(() => {
    for (const slot of E.EVERY_SLOT) if (state.config.lifts[slot.id]) state.config.lifts[slot.id].startTm = 60;
    state.cycle.startedOn = '2026-01-05';
    save();
  });
  await syncNow(a.page);
  const serverConfig = async () => (await (await fetch(`${url}api/pull?since=0`)).json()).docs.find((d) => d.id === 'config').body;
  const intact = async () => { const c = await serverConfig(); return c.cycle.startedOn === '2026-01-05' && c.config.lifts.bench.startTm === 60; };
  ok(await intact(), 'Settings are on the server');
  const heading = (page) => page.evaluate(() => document.querySelector('h1').textContent);
  const onHome = (page) => page.waitForFunction(() => isConfigured() && !!state.cycle.startedOn && !document.querySelector('.first-sync'), null, { timeout: 5000 }).then(() => true, () => false);
  const leave = (page) => page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  });

  let c = await open('new-phone', async (page) => {
    await page.route('**/api/pull*', async (r) => { await new Promise((x) => setTimeout(x, 800)); await r.continue().catch(() => {}); });
  });
  ok(/Loading your log/.test(await heading(c.page)), 'A new device says it is loading, not "set up"');
  await leave(c.page);
  ok(await onHome(c.page) && await intact(), 'Leaving the app during the first sync leaves the settings alone');
  await syncNow(c.page);
  ok(await intact(), 'and so does the sync after it');

  // Reset while a sync is on its way: the answer to the old one must not count.
  await c.page.evaluate(async () => {
    store.sync(); await store.wipeLocal();
    state = seedLifts(defaultState()); view = 'home'; render(); save();
    store.sync();
  });
  ok(await onHome(c.page) && await intact(), 'A reset during a sync brings the log back');
  await c.ctx.close();

  let signedOut = true;
  c = await open('signed-out', (page) => page.route('**/api/**', (r) => (signedOut ? r.fulfill({ status: 401, body: '{}' }) : r.continue())));
  await c.page.waitForFunction(() => /Sign in/.test(document.querySelector('h1').textContent), null, { timeout: 5000 }).catch(() => {});
  ok(/Sign in/.test(await heading(c.page)), 'A signed-out new device asks to sign in');
  await c.page.click('text=Set up without it');
  await c.page.click('#sheet >> text=/^Set up$/');
  await c.page.click('text=Strength · Reps to failure');
  await c.page.evaluate(() => openNumberSheet({ title: 'Open sheet', value: 1, step: 1, onSave() { state.config.sets = 9; save(); } }));
  signedOut = false;
  await c.page.evaluate(() => store.sync());
  ok(await onHome(c.page) && await intact(), 'Setting up without the server gives way to the log it finds later');
  ok(await c.page.evaluate(() => !document.querySelector('#sheet').classList.contains('open')), 'and closes a sheet that was editing the stand-in');
  await c.ctx.close();

  // 5. An export with a later cycle in it comes back whole.
  const restored = await b.page.evaluate(async () => {
    const file = store.exportAll();
    file.docs['session:c2:1-0'] = { lifts: { squat: { sets: [{ weight: 100, reps: 5, done: true, at: 1 }] } } };
    file.docs['something:else'] = {};
    const r = await store.importAll(JSON.parse(JSON.stringify(file)));
    return { ...r, there: store.docs.has('session:c2:1-0') };
  });
  ok(restored.there && restored.skipped === 1, 'An export restores later cycles, and counts what it left out');

  // 6. Someone really new still gets setup.
  const fresh = await chromium.launch();
  const np = await (await fresh.newContext({ extraHTTPHeaders: { 'X-SBS-Profile': 'nobody' } })).newPage();
  await np.addInitScript(() => localStorage.setItem('sbs.profile', 'nobody'));
  await np.goto(url);
  ok(await np.waitForFunction(() => /Program and week/.test(document.querySelector('h1')?.textContent), null, { timeout: 5000 }).then(() => true, () => false), 'A new person with no log gets setup');
  await fresh.close();

  await a.ctx.close(); await b.ctx.close();
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures ? `${failures} failed` : 'No set was lost.');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); server.kill(); process.exit(1); });


