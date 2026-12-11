#!/usr/bin/env node
/*
 * The browser half of tests/data-loss.js: the real PWA, served by a real
 * sync server on a throwaway database, in two separate browsers.
 *
 *   - A set logged and the browser killed at once is still there on restart.
 *   - Two browsers logging different sets in one workout both keep both.
 *   - The replaced copy shows under "Earlier versions" and can be restored.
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

async function open(dir) {
  const ctx = await chromium.launchPersistentContext(path.join(tmp, dir), { viewport: { width: 390, height: 844 } });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(url);
  await page.waitForFunction(() => typeof state !== 'undefined' && typeof store !== 'undefined' && !!store.device);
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

const syncNow = (page) => page.evaluate(() => store.sync().then(() => { state = seedLifts(store.toState(defaultState())); }));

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

  await a.ctx.close(); await b.ctx.close();
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures ? `${failures} failed` : 'No set was lost.');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); server.kill(); process.exit(1); });


