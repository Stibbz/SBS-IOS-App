#!/usr/bin/env node
/*
 * Checks the new design trial (ux.js) against the demo build: synthetic data,
 * no server. Same setup as ui-smoke.js; run both before pushing UI changes.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 *   node tests/ux-trial.js /tmp/sbs-demo.html
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { chromium, devices } = require('playwright');

const html = fs.readFileSync(process.argv[2] || '/tmp/sbs-demo.html');
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`);
  if (!cond) failures++;
};

(async () => {
  // Over http, because the back button and refresh need a real history entry.
  const server = http.createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  }).listen(0);
  const browser = await chromium.launch();
  const open = async (options, cfg) => {
    const page = await (await browser.newContext(options)).newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) page.errors.push(m.text()); });
    await page.addInitScript((c) => { if (!localStorage.getItem('sbs.ux')) localStorage.setItem('sbs.ux', c); }, JSON.stringify(cfg));
    await page.goto(`http://localhost:${server.address().port}/`);
    await page.waitForTimeout(600);
    return page;
  };
  const tap = (page, sel) => page.locator(sel).first().evaluate((n) => n.click());
  const settle = (page) => page.waitForTimeout(400);
  const phone = devices['iPhone 13'];
  const setsDone = (page) => page.evaluate(() => dayItems(currentWeek(), activeDay).reduce((a, i) => a + i.done, 0));

  const off = await open(phone, { on: false });
  ok(await off.evaluate(() => !document.documentElement.dataset.ux && !document.querySelector('#ux-dock')), 'Off: the current design is untouched');

  const p = await open(phone, { on: true, off: [] });
  const where = () => p.evaluate(() => `${view} ${Math.round(scrollY)}`);

  // Back
  await p.evaluate(() => scrollTo(0, 600));
  await tap(p, '.insight');
  await settle(p);
  ok(await where() === 'lift 0', 'A lift opens at the top');
  await p.click('[aria-label^="Back"]');
  await settle(p);
  ok(await where() === 'home 600', 'The arrow goes back to the same spot');
  await tap(p, '.insight');
  await settle(p);
  await p.goBack();
  await settle(p);
  ok(await where() === 'home 600', 'So does the phone\'s own back');
  await tap(p, '.insight');
  await settle(p);
  await p.reload();
  await p.waitForTimeout(600);
  ok((await where()).startsWith('lift'), 'A refresh keeps the page');
  await p.click('[aria-label^="Back"]');
  await settle(p);

  // Logging from the pinned button
  await tap(p, '.next-card .cta');
  await settle(p);
  await tap(p, '.link-btn:text("Skip warm-up")');
  await p.dblclick('.ux-log');
  ok(await setsDone(p) === 1, 'A double tap logs one set');
  for (let i = 0; i < 2; i++) { await p.waitForTimeout(800); await p.click('.ux-log'); }
  await p.waitForTimeout(800);
  await p.click('.ux-log');
  await settle(p);
  ok(await p.locator('.sheet.open').count() === 1, 'The last set still asks for reps');
  await p.click('.rep.target');
  await p.click('.sheet .btn.big');
  await settle(p);
  ok(await setsDone(p) === 4 && await p.evaluate(() => activeItem) === 'lift:ohp', 'Then the next exercise opens');

  // Deletes
  const accSets = () => p.evaluate(() => ensureSession(currentWeek(), activeDay).accessories[0].sets.length);
  await p.evaluate(() => openItem('acc:0'));
  await settle(p);
  const before = await accSets();
  await tap(p, '.set.is-next .set-body');
  await settle(p);
  await p.evaluate(() => { $('#sheet-panel').scrollTop = 9999; });
  const box = await p.locator('.ux-hold').last().boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.down();
  await p.waitForTimeout(400);
  await p.mouse.up();
  await p.waitForTimeout(700);
  ok(await accSets() === before, 'Letting go early keeps the set');
  await p.mouse.down();
  await p.waitForTimeout(950);
  await p.mouse.up();
  await settle(p);
  ok(await accSets() === before - 1, 'Holding removes it');

  // Finding and forms
  await p.click('.list-row.add');
  await settle(p);
  await p.fill('#ux-name', 'latral rases');
  ok(/Lateral raises/.test(await p.textContent('.ux-tips')), 'A misspelt exercise gets a one-tap fix');
  await p.keyboard.press('Escape');
  await p.evaluate(() => { view = 'history'; render(); });
  await p.fill('#ux-find', 'bnech');
  ok(/of \d+ workouts, showing Bench Press/.test(await p.textContent('.ux-count')), 'Search forgives a typo');
  await p.fill('#ux-find', 'zzzzzz');
  ok(await p.locator('.ux-none button').isVisible(), 'No result offers a way on');
  ok(!p.errors.length, `No page errors ${p.errors}`);

  // Keyboard, wide screen
  const d = await open({ viewport: { width: 1280, height: 800 } }, { on: true, off: [] });
  await tap(d, '.next-card .cta');
  await tap(d, '.link-btn:text("Skip warm-up")');
  await d.locator('.set.is-next .set-circle').focus();
  await d.keyboard.press('Enter');
  await d.waitForTimeout(100);
  ok(await d.evaluate(() => document.activeElement.matches('.set.is-next .set-circle')), 'Logging by keyboard moves on to the next set');
  await d.locator('.set.is-next .set-body').focus();
  await d.keyboard.press('Enter');
  await settle(d);
  let inside = true;
  for (let i = 0; i < 40; i++) {
    await d.keyboard.press('Tab');
    inside = inside && await d.evaluate(() => document.activeElement === document.body || $('#sheet').contains(document.activeElement));
  }
  ok(inside, 'Tab stays inside an open dialog');
  await d.keyboard.press('Escape');
  await settle(d);
  ok(await d.evaluate(() => document.activeElement.matches('.set-body')), 'Escape goes back to where you were');
  ok(!d.errors.length, `No page errors ${d.errors}`);

  // Reduced motion
  const r = await open({ ...phone, reducedMotion: 'reduce' }, { on: true, off: [] });
  await r.evaluate(() => {
    window.played = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...a) { window.played++; return animate.apply(this, a); };
  });
  await tap(r, '.next-card .cta');
  await r.click('.ux-log');
  await r.click('[aria-label^="Back"]');
  await r.click('#nav button:has-text("Settings")');
  await tap(r, '.switch');
  ok(await r.evaluate(() => window.played) === 0, 'Reduced motion plays no animation');

  await browser.close();
  server.close();
  console.log(failures ? `${failures} check(s) failed.` : 'All checks passed.');
  process.exit(failures ? 1 : 0);
})();
