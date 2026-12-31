#!/usr/bin/env node
/*
 * Interaction checks on the demo build: synthetic data, no server. Same setup
 * as ui-smoke.js; run both before pushing UI changes.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 *   node tests/ui-interactions.js /tmp/sbs-demo.html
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
  const open = async (options) => {
    const page = await (await browser.newContext(options)).newPage();
    page.setDefaultTimeout(5000);
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) page.errors.push(m.text()); });
    await page.goto(`http://localhost:${server.address().port}/`);
    await page.waitForTimeout(600);
    await page.evaluate(() => document.querySelector('.demo-switch')?.remove());
    return page;
  };
  const tap = (page, sel) => page.locator(sel).first().evaluate((n) => n.click());
  const settle = (page) => page.waitForTimeout(400);
  const setsDone = (page) => page.evaluate(() => dayItems(currentWeek(), activeDay).reduce((a, i) => a + i.done, 0));
  const swipe = async (page, sel, by = -150) => {
    await page.locator(sel).first().evaluate((n) => n.scrollIntoView({ block: 'center' }));
    const b = await page.locator(sel).first().boundingBox();
    const x = b.x + b.width * 0.7, y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + by / 2, y, { steps: 4 });
    await page.mouse.move(x + by, y, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(300);
  };
  const press = async (page, sel, ms) => {
    const b = await page.locator(sel).first().boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(ms);
    await page.mouse.up();
    await page.waitForTimeout(350);
  };
  const phone = devices['iPhone 13'];

  const jobs = {
    async navigation() {
      const p = await open(phone);
      const where = () => p.evaluate(() => `${view} ${Math.round(scrollY)}`);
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

      await p.evaluate(() => { view = 'history'; render(); });
      ok(await p.evaluate(() => [...document.querySelectorAll('.ux-tile, .chip-btn')].every((n) => n.scrollWidth <= n.clientWidth + 1)), 'No exercise button is narrower than its text');
      await p.fill('#ux-find', 'bnech');
      ok(/of \d+ workouts, showing .*Bench/.test(await p.textContent('.ux-count')), 'Search forgives a typo');
      await p.fill('#ux-find', '');
      await p.click('.ux-tile');
      ok(await p.locator('.chip-btn.on').count() === 1, 'A tapped exercise becomes a removable filter');
      await p.fill('#ux-find', 'zzzzzz');
      ok(await p.locator('.ux-none button').isVisible(), 'No result offers a way on');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async sets() {
      const p = await open(phone);
      await p.click('.ux-load');
      await settle(p);
      ok(/1 × 15 kg.*1 × 2\.5 kg.*20 kg bar \+ 2 × 17\.5 kg = 55 kg/s.test(await p.textContent('.sheet')), 'Tapping the barbell on Home breaks the weight into plates');
      await p.keyboard.press('Escape');
      await settle(p);
      await tap(p, '.next-card .cta');
      await settle(p);
      await tap(p, '.link-btn:text("Skip warm-up")');
      const set = (i) => p.evaluate((n) => { const x = ensureLiftEntry(currentWeek(), activeDay, 'bench').sets[n]; return `${x.done ? x.reps : x.skipped ? 'skipped' : '-'}`; }, i);
      const circle = '.ex-card.open .set >> nth=0 >> .set-circle';
      await p.dblclick(circle);
      ok(await set(0) === '7' && await set(1) === '-', 'One tap logs the target; a double tap does no more');
      await p.waitForTimeout(500);
      await p.dblclick('.ux-log');
      ok(await set(1) === '7' && await set(2) === '-', 'The pinned button does not log twice either');
      await p.waitForTimeout(500);
      const clockBefore = await p.evaluate(() => rest.startedAt);
      await p.click(circle);
      ok(await set(0) === '6', 'The next tap takes one rep off');
      await p.click('.ex-card.open .set >> nth=0 >> .set-reps');
      ok(await set(0) === '5', 'The big reps number counts too');
      for (let i = 0; i < 6; i++) await p.click(circle);
      ok(await set(0) === 'skipped' && await p.textContent(circle) === '0', 'It stops at 0, which is skipped');
      for (let i = 0; i < 4; i++) await p.click('.ex-card.open .set >> nth=0 >> .rep-more');
      ok(await set(0) === '4', '+ brings it back');
      ok(await p.evaluate(() => rest.startedAt) === clockBefore, 'Correcting reps leaves the rest timer alone');

      // − and +: correct a logged set, or set what the tick will log
      const step = (i, b) => p.click(`.ex-card.open .set >> nth=${i} >> .rep-${b}`);
      await step(0, 'more');
      await step(0, 'less');
      ok(await set(0) === '4' && await p.evaluate(() => rest.startedAt) === clockBefore, '+ and − correct a logged set and leave the timer alone');
      await step(2, 'more');
      ok(await set(2) === '-' && await p.textContent('.ex-card.open .set >> nth=2 >> .set-circle') === '8', '+ on a set still to do changes its reps without logging it');
      await step(2, 'less');
      const max = () => p.evaluate(() => trainingMax('bench', currentWeek() + 1));
      const before = await max();
      await step(3, 'more');
      ok(await set(3) === '-' && await max() === before, 'Presetting the last set does not move the max');
      await p.evaluate(() => { delete ensureLiftEntry(currentWeek(), activeDay, 'bench').sets[3].reps; render(); });

      await press(p, '.ex-card.open .set >> nth=1 >> .set-circle', 600);
      ok(await p.locator('.sheet.open').count() === 1 && await set(1) === '7', 'A long press opens the options and changes nothing');
      await p.keyboard.press('Escape');
      await settle(p);

      // Delete: swipe, then hold
      const count = () => p.evaluate(() => setCountFor('bench', currentWeek()));
      await swipe(p, '.ex-card.open .set >> nth=2');
      ok(await p.locator('.swipe.open').count() === 1 && await count() === 4, 'A swipe only uncovers Delete');
      await press(p, '.swipe.open .swipe-del', 300);
      ok(await count() === 4, 'Letting go early keeps the set');
      await press(p, '.swipe.open .swipe-del', 950);
      ok(await count() === 3 && await set(0) === '4' && await set(1) === '7', 'Holding deletes it, and the others stay');
      await swipe(p, '.ex-card.open .set >> nth=2');
      ok(/clear/i.test(await p.textContent('.swipe.open .swipe-del')), 'The last set can be cleared, not deleted');
      await p.mouse.click(180, 20);
      await settle(p);
      ok(await p.locator('.swipe.open').count() === 0, 'A tap elsewhere covers it again');

      await p.click('.ex-card.open .set >> nth=2 >> .set-circle');
      await settle(p);
      ok(await p.locator('.sheet.open').count() === 1, 'The last set asks for reps');
      await p.click('.rep.target');
      await p.click('.sheet .btn.big');
      await settle(p);
      ok(await p.evaluate(() => activeItem) === 'lift:ohp', 'Then the next exercise opens');

      // Leg Press reads as a stack, not a bar
      await p.evaluate(() => openItem('lift:squatAux1'));
      await settle(p);
      const press1 = await p.textContent('.ex-card.open .ex-card-body');
      ok(/pin at plate \d+/.test(press1) && !/side/.test(press1), 'Leg Press shows its pin, nothing per side');

      // Pull-ups: nothing to load, so no drawing; the equipment can be changed
      await p.evaluate(() => openItem('ub'));
      await settle(p);
      ok(await p.locator('.ex-card.open .load-strip').count() === 0, 'A bodyweight exercise shows no equipment');
      await p.locator('.ex-card.open .chip-btn:has-text("Bodyweight")').evaluate((n) => n.click());
      await settle(p);
      await p.click('.sheet .pick:has-text("Machine")');
      await settle(p);
      ok(await p.evaluate(() => freeImplement('Pull-ups')) === 'machine', 'Its equipment can be corrected by hand');

      // Accessories: finishing by tap waits a moment, then moves on
      const acc = () => p.evaluate(() => ensureSession(currentWeek(), activeDay).accessories.length);
      await p.evaluate(() => openItem('acc:0'));
      await settle(p);
      for (let i = 0; i < 3; i++) { await p.click(`.ex-card.open .set >> nth=${i} >> .set-circle`); await p.waitForTimeout(500); }
      ok(await p.evaluate(() => activeItem) === 'acc:0', 'After the final tap the exercise stays for a correction');
      await p.waitForTimeout(2600);
      ok(await p.evaluate(() => activeItem) !== 'acc:0', 'Then it folds');
      const n = await acc();
      await swipe(p, '[data-item="acc:1"] .ex-card-head');
      await press(p, '.swipe.open .swipe-del', 950);
      ok(await acc() === n - 1, 'An added exercise swipes away too');

      // Rest timer
      await p.evaluate(() => { window.rang = 0; window.bell = () => { window.rang++; }; rest.active || startRest({ exerciseKind: 'main', setKind: 'normal', liftName: 'Bench', setNo: 1 }); rest.manualTarget = 15; rest.startedAt = Date.now() - 14600; });
      await p.waitForTimeout(1200);
      ok(await p.evaluate(() => window.rang === 1 && !rest.active && !document.querySelector('#restbar').classList.contains('open')), 'When rest ends it rings once and goes away');
      await p.evaluate(() => { startRest({ exerciseKind: 'main', setKind: 'normal', liftName: 'Bench', setNo: 1 }); rest.manualTarget = 15; rest.startedAt = Date.now() - 90000; });
      await p.waitForTimeout(500);
      ok(await p.evaluate(() => window.rang === 1 && !rest.active), 'A rest that ended while the app slept closes silently');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async past() {
      const p = await open(phone);
      const bar = () => p.locator('.ux-live-bar').isVisible();
      const at = () => p.evaluate(() => signatureForTest());
      await p.evaluate(() => { window.signatureForTest = () => `${view} ${currentWeek()}-${activeDay}`; });
      const reps = () => p.evaluate(() => state.sessions['3-0'].lifts[days()[0].lifts[0]].sets[0].reps);
      const nav = (name) => p.locator(`#nav button:has-text("${name}")`).evaluate((n) => n.click());
      const sheet = () => p.locator('.sheet.open:has-text("You changed a past workout")').count();
      ok(!await bar(), 'No workout bar before a workout starts');
      await tap(p, '.next-card .cta');
      await tap(p, '.link-btn:text("Skip warm-up")');
      await p.click('.ux-log');
      await settle(p);
      const live = await at();
      ok(/^Active/.test(await p.textContent('.topbar-note')), 'The active workout says Active');
      const restAt = await p.evaluate(() => rest.startedAt);
      ok(!await bar(), 'Nor inside the workout itself');
      for (const tab of ['Home', 'Program', 'Progress', 'Settings']) {
        await nav(tab);
        await settle(p);
        ok(await bar(), `${tab} shows the workout is active`);
      }
      ok(/Workout active.*1 of \d+ sets/s.test(await p.textContent('.ux-live-bar')), 'With its progress');

      await nav('Home');
      await settle(p);
      ok(/Active now/.test(await p.textContent('.week-tile.is-live')) && await p.evaluate(() => !loggedWorkouts().some((x) => x.week === 6 && x.dayIndex === 1)), 'Home marks it active and keeps it out of the past workouts');
      await p.evaluate(() => goToDay(3, 0));
      await settle(p);
      ok(await bar() && /Past workout/.test(await p.textContent('.topbar')) && !await p.locator('.ux-dock').isVisible()
        && await p.locator('#app .set, #app .rep-step, #app .add-pill, #app textarea').count() === 0 && await p.locator('.record .list-row').count() === 6, 'A past workout is a record: labelled, nothing to log or change');
      await p.click('.btn:has-text("Correct this workout")');
      await settle(p);
      ok(/^Correcting/.test(await p.textContent('#app h1')) && /not your active workout/.test(await p.textContent('.past-note')), 'Correcting it is a separate, labelled step');
      await nav('Home');
      await settle(p);
      ok(!await sheet(), 'Only looking asks nothing');

      const edit = async () => {
        await p.evaluate(() => { correctPast(3, 0); openItem(`lift:${days()[0].lifts[0]}`); });
        await settle(p);
        await p.locator('.ex-card.open .set >> nth=0 >> .rep-more').evaluate((n) => n.click());
      };
      const was = await reps();
      await edit();
      ok(await reps() === was + 1 && /You changed this/.test(await p.textContent('.past-note')), 'A change is flagged at once');
      ok(await p.evaluate(() => rest.startedAt) === restAt, 'and leaves the running rest timer alone');
      await nav('Progress');
      await settle(p);
      ok(await sheet() === 1 && await at() === 'today 3-0' && await p.evaluate(() => view) === 'today', 'Leaving asks first');
      await p.click('.sheet .link-btn:text("Keep editing")');
      await settle(p);
      await p.evaluate(() => render());
      ok(await reps() === was + 1 && /^Correcting/.test(await p.textContent('#app h1')), 'Keep editing stays');
      await p.goBack();
      await settle(p);
      ok(await sheet() === 1, 'The phone\'s own back asks too');
      await p.click('.sheet .btn:has-text("Reset")');
      await settle(p);
      ok(await reps() === was && await p.evaluate(() => view) !== 'today', 'Reset puts it back and leaves');
      await edit();
      await p.click('.ux-live-bar');
      await settle(p);
      await p.click('.sheet .btn:has-text("Save changes")');
      await settle(p);
      ok(await reps() === was + 1 && await at() === live, 'Save keeps it, and Resume lands in the active workout');

      // Clearing and logging again in the past: no rest timer, dated that day
      ok(await p.evaluate(() => {
        correctPast(3, 0);
        const id = days()[0].lifts[0], e = state.sessions['3-0'].lifts[id], started = rest.startedAt;
        clearLiftSet({ entry: e, index: 0 });
        openItem(`lift:${id}`);
        document.querySelector('.ex-card.open .set .set-circle').click();
        const fine = e.sets[0].done && e.sets[0].at === state.sessions['3-0'].finishedAt && rest.startedAt === started;
        resetPast([...pastEdits.values()]); render();
        return fine;
      }), 'A set logged into the past keeps that date and starts no rest');

      // The history list
      await p.evaluate(() => { view = 'history'; openWorkouts.add('1:2-1'); openExercises.add(`1:2-1:lift:${days()[1].lifts[0]}`); editingExercises.add(`1:2-1:lift:${days()[1].lifts[0]}`); render(); });
      ok(await p.locator('.wk-body .past-note').count() === 1, 'Editing in the list shows the notice');
      await p.evaluate(() => { state.sessions['2-1'].lifts[days()[1].lifts[0]].sets[0].reps += 2; save(); render(); });
      await nav('Home');
      await settle(p);
      ok(await sheet() === 1, 'and leaving the list asks');
      await p.click('.sheet .btn:has-text("Save changes")');
      await settle(p);
      ok(await p.evaluate(() => view) === 'home', 'Then goes on');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async reset() {
      const p = await open(phone);
      const sheet = () => p.locator('#sheet.open').count();
      const at = (k) => p.evaluate((key) => { const s = state.sessions[key]; return `${!!s.finishedAt} ${sessionStarted(...key.split('-').map(Number))} ${!!s.resetAt}`; }, k);
      const name = await p.evaluate(() => { const r = loggedWorkouts()[0]; return `${r.week}-${r.dayIndex}`; });
      const [w, d] = name.split('-').map(Number);
      const content = () => p.evaluate((k) => loggedContent(state.sessions[k]), name);
      const was = await content();
      const maxes = () => p.evaluate(() => JSON.stringify(E.allSlots(programId()).map((s) => (hasTm(s.id) ? trainingMax(s.id, 20) : 0))));
      const tms = await maxes();
      const row = '.wk-list .list-row';
      const count = await p.evaluate(() => loggedWorkouts().length);
      await p.locator(row).first().evaluate((n) => n.scrollIntoView({ block: 'center' }));
      await press(p, row, 150);
      ok(!await sheet() && await p.locator('.wk.open').count() === 1, 'A tap on a past workout still opens it');
      await press(p, row, 600);
      ok(await sheet() === 1 && /Reset this workout.*logged sets.*not done/s.test(await p.textContent('.sheet')), 'Holding it warns first');
      if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/warning.png` });
      await p.click('.sheet .btn:has-text("Cancel")');
      await settle(p);
      ok(await content() === was, 'Cancel changes nothing');
      await press(p, row, 600);
      await press(p, '.sheet .btn.danger', 300);
      ok(await sheet() === 1 && await content() === was, 'Letting go early changes nothing');
      await p.waitForTimeout(300);
      await press(p, '.sheet .btn.danger', 1000);
      ok(await at(name) === 'false false true' && await p.evaluate(() => loggedWorkouts().length) === count - 1, 'Holding Reset empties it and takes it off the list');
      ok(await maxes() !== tms, 'and the training maxes are worked out without it');
      await p.click('.toast.undo button');
      await settle(p);
      ok(await content() === was && await maxes() === tms, 'Undo brings all of it back');

      await p.evaluate(([a, b]) => goToDay(a, b), [w, d]);
      await settle(p);
      if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/record.png`, fullPage: true });
      await press(p, '.page-head', 600);
      await p.click('.sheet .btn.danger');
      ok(await at(name) === 'true true true' && await sheet() === 1, 'One tap on Reset is not enough');
      await p.click('.sheet .btn.danger');
      await settle(p);
      ok(await at(name) === 'false false true' && await p.evaluate(() => view) === 'home', 'A second tap is, and lands on Home');

      // The workout under way (the Undo toast would cover the title)
      await p.evaluate(() => { document.querySelector('.toast')?.remove(); const n = nextWorkout(); goToDay(n.week, n.dayIndex); });
      await settle(p);
      await press(p, '.page-head', 600);
      ok(!await sheet(), 'Nothing logged, nothing to reset');
      await p.evaluate(() => { const id = days()[activeDay].lifts[0]; const e = ensureLiftEntry(currentWeek(), activeDay, id); e.sets[0] = { weight: 50, reps: 5, done: true, at: Date.now() }; ensureSession(currentWeek(), activeDay).startedAt = Date.now(); startRest({}); save(); render(); });
      await press(p, '.page-head', 600);
      await press(p, '.sheet .btn.danger', 1000);
      ok(await p.evaluate(() => !activeWorkout() && !rest.active), 'Resetting the active workout ends it and its rest timer');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async plates() {
      const p = await open(phone);
      await p.click('.ux-load');
      await settle(p);
      const sheet = () => p.textContent('.sheet');
      ok(await p.locator('.plate-toggle').count() === 0, 'The plate choice waits behind the gear');
      await p.click('.plate-gear');
      ok(await p.locator('.plate-toggle').count() === 8 && await p.locator('.sheet .switch[aria-checked="true"]').count() === 1, 'The gear lists every plate, shared by default');
      await p.click('[data-plate="15"]');
      ok(/1 × 10 kg.*1 × 5 kg.*1 × 2\.5 kg/s.test(await sheet()) && !/× 15 kg/.test(await sheet()), 'Without 15s the bar is loaded another way');
      ok(/10 \+ 5 \+ 2\.5 per side/.test(await p.textContent('.ux-load')), 'and the page behind follows');
      const has = (n) => p.evaluate((x) => G.platesFor(x, state.profile).includes(15), n);
      ok(!await has('Squat'), 'Every barbell exercise follows');
      await p.click('.sheet .switch');
      await p.click('[data-plate="15"]');
      ok(await has('Bench Press') && !await has('Squat'), 'With the switch off, the choice is for this exercise only');
      await p.click('.sheet .switch');
      ok(!await has('Bench Press'), 'Switched on again, all use the shared set');
      for (const n of [20, 10, 5, 2.5, 1.25, 25]) await p.click(`[data-plate="${n}"]`);
      ok(await p.evaluate(() => state.profile.plates.length) === 1, 'At least one plate stays');
      ok(/can't make 55 kg|closest below/.test(await sheet()), 'A weight they cannot make is flagged');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async order() {
      const p = await open(phone);
      const names = () => p.locator('.insight-title').allTextContents();
      const picked = await p.evaluate(() => trackedLifts().length);
      const first = await names();
      ok(first.length === 4 && picked === 10, 'Home shows four of the lifts picked in setup');
      await tap(p, '.section-row .link-btn:text("Reorder")');
      await settle(p);
      ok(await p.locator('.order-row').count() === picked, 'The order sheet lists them all');
      await p.locator('.order-row >> nth=1 >> .order-up').click();
      ok((await names())[0] === first[1] && (await names())[1] === first[0], 'An arrow moves one up');
      const from = await p.locator('.order-row >> nth=5 >> .order-grip').boundingBox();
      const to = await p.locator('.order-row >> nth=0').boundingBox();
      const moved = await p.locator('.order-row >> nth=5 >> b').textContent();
      await p.mouse.move(from.x + 20, from.y + 28);
      await p.mouse.down();
      await p.mouse.move(from.x + 20, to.y + 100, { steps: 12 });
      await p.mouse.move(from.x + 20, to.y + 4, { steps: 8 });
      await p.mouse.up();
      ok((await names())[0] === moved, 'Dragging takes a lift to the top, and onto Home');
      await p.keyboard.press('Escape');
      await settle(p);
      await p.evaluate(() => { view = 'progress'; render(); });
      ok((await names()).length === picked && (await names())[0] === moved, 'Progress keeps the same order');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async warmup() {
      const p = await open(phone);
      await tap(p, '.next-card .cta');
      await settle(p);
      const n = await p.locator('.warm-box .set').count();
      ok(n > 0 && await p.locator('.sets-list .is-warmup').count() === 0, 'Warm-ups sit in their own box');
      const chip = () => p.textContent('.topbar-note');
      await tap(p, '.warm-box .set-circle');
      const on = await chip();
      await tap(p, '.warm-box .set-circle');
      ok(/^Active/.test(on) && await chip() === 'Not started', 'The first warm-up starts the workout, and taking it back undoes that');
      for (let i = 0; i < n; i++) await tap(p, `.warm-box .set >> nth=${i} >> .set-circle`);
      ok(await p.locator('.warm-box .set').count() === 0 && /Warm-up done/.test(await p.textContent('.warm-box')), 'Done, they fold to one line');
      ok(await p.locator('.sets-list .set.is-next').count() === 1, 'and set 1 is next');
      await tap(p, '.sets-list .set .set-circle');
      ok(await p.locator('.warm-box.is-done').count() === 1, 'The line stays while the sets go on');
      await tap(p, '.warm-head');
      ok(await p.locator('.warm-box .set').count() === n, 'A tap unfolds them');
      await tap(p, '.warm-head');
      ok(await p.locator('.warm-box .set').count() === 0, 'and folds them again');
      ok(!p.errors.length, `No page errors ${p.errors}`);
    },

    async rules() {
      const p = await open(phone);
      ok(await p.evaluate(() => {
        chooseProgram('novice');
        const blocked = !canDeleteLiftSet({ prescribed: { kind: 'normal' }, liftId: 'nPec1', index: 0, week: 1 });
        chooseProgram('strength');
        const counted = !canDeleteLiftSet({ prescribed: { kind: 'normal' }, liftId: 'bench', index: 0, week: 1 });
        return blocked && counted;
      }), 'Programs that set or count the sets themselves only offer Clear');
      ok(await p.evaluate(() => { const d = ringBell(44100); return d.length > 44100 * 3 && d.every((x) => Number.isFinite(x) && Math.abs(x) <= 1); }), 'The bell renders cleanly');
      const forms = await open(phone);
      await tap(forms, '.next-card .cta');
      await settle(forms);
      await forms.click('.list-row.add');
      await settle(forms);
      await forms.fill('#ux-name', 'latral rases');
      ok(/Lateral raises/.test(await forms.textContent('.ux-tips')), 'A misspelt exercise gets a one-tap fix');
      ok(!forms.errors.length, `No page errors ${forms.errors}`);
    },

    async keyboard() {
      const d = await open({ viewport: { width: 1280, height: 800 } });
      await tap(d, '.next-card .cta');
      await tap(d, '.link-btn:text("Skip warm-up")');
      await d.locator('.set.is-next .set-circle').focus();
      await d.keyboard.press('Enter');
      await d.waitForTimeout(600);
      ok(await d.evaluate(() => document.activeElement.matches('.set.is-next .set-circle')), 'Logging by keyboard moves on to the next set');
      await d.locator('.set.is-done .set-circle').focus();
      for (let i = 0; i < 2; i++) await d.keyboard.press('Enter');
      ok(await d.evaluate(() => document.activeElement.matches('.set.is-done .set-circle') && document.activeElement.textContent === '5'), 'Counting reps works by keyboard and keeps its place');
      await d.locator('.set.is-done .set-body').focus();
      await d.keyboard.press('Enter');
      await settle(d);
      let inside = true;
      for (let i = 0; i < 40; i++) {
        await d.keyboard.press('Tab');
        inside = inside && await d.evaluate(() => document.activeElement === document.body || $('#sheet').contains(document.activeElement));
      }
      ok(inside, 'Tab stays inside an open dialog');
      const del = d.locator('.sheet .hold', { hasText: 'delete set' });
      await del.focus();
      await d.keyboard.press('Enter');
      await d.keyboard.press('Enter');
      await settle(d);
      ok(await d.evaluate(() => setCountFor('bench', currentWeek())) === 3, 'Delete works by keyboard with two presses');
      await d.locator('.set-circle').first().click({ button: 'right' });
      await settle(d);
      ok(await d.locator('.sheet.open').count() === 1, 'A right click opens the options');
      ok(!d.errors.length, `No page errors ${d.errors}`);
    },

    async calm() {
      const r = await open({ ...phone, reducedMotion: 'reduce' });
      await r.evaluate(() => {
        window.played = 0;
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...a) { window.played++; return animate.apply(this, a); };
      });
      await tap(r, '.next-card .cta');
      await r.click('.ux-log');
      await swipe(r, '.ex-card.open .swipe .set');
      await press(r, '.swipe.open .swipe-del', 300);
      await r.click('[aria-label^="Back"]');
      await r.click('#nav button:has-text("Settings")');
      await tap(r, '.switch');
      ok(await r.evaluate(() => window.played) === 0, 'Reduced motion plays no animation');
    },

    stack: async () => {
      const p = await open(phone);
      await p.evaluate(() => { state = seedLifts(defaultState()); openWeek0(); week0Open = 'Seated cable row'; render(); });
      await p.click('.load-strip');
      await p.click('text=Choose this machine\'s weights');
      const cell = (n) => p.getByRole('button', { name: `${n} kg`, exact: true });
      for (const n of [16, 24, 30.5, 31]) await cell(n).click();
      await cell(31).click();
      ok(await p.evaluate(() => state.profile.stacks['seated cable row'].join()) === '16,24,30.5', 'A machine keeps the uneven weights tapped for it');
      await p.click('.sheet .btn:has-text("Done")');
      await p.click('.sheet [aria-label="Close"]');
      const climb = await p.evaluate(() => [0, 1, 2].map(() => {
        const x = WEEK0_PLAN[1];
        const w = week0Next(x);
        week0Log(x, null, { weight: w, reps: 8, rir: 5 });
        return w;
      }).join());
      ok(climb === '16,24,30.5', 'Week 0 climbs through exactly those weights');
      await p.evaluate(() => { week0Open = 'Seated cable row'; render(); });
      await p.click('.set.is-done >> nth=1 >> .set-circle');
      await p.click('[aria-label="Next heavier weight"]');
      ok(/^30.5/.test(await p.textContent('.big-value')), '+ goes to the next weight on the machine');
      ok(!p.errors.length, 'No page errors on the stack page');
    },

    // Skipped sets, set counts, unsaved text and long names.
    edges: async () => {
      const p = await open(phone);
      ok(await p.evaluate(() => {
        const s = { weight: null, reps: null, done: false, skipped: true };
        stepReps(days()[0].lifts[0], s, 8, 1, 'Set 1');
        return !s.skipped && !s.done && s.reps == null;
      }), 'Adding a rep to a set skipped before it was lifted puts it back to do');

      ok(await p.evaluate(() => {
        state = seedLifts(defaultState());
        state.cycle.startedOn = localDateStr();
        for (const l of Object.values(state.config.lifts)) l.startTm = 100;
        const id = days()[0].lifts[0];
        const plan = liftPlan(id, 1);
        ensureSession(1, 0).startedAt = Date.now();
        const e = ensureLiftEntry(1, 0, id);
        plan.sets.forEach((x, i) => { e.sets[i] = { weight: 60, reps: x.kind === 'repout' ? 14 : x.targetReps, done: true, at: Date.now() }; });
        save();
        const before = liftPlan(id, 2).sets[0].weight;
        setDefaultSets(plan.sets.length + 1);
        return liftPlan(id, 2).sets[0].weight === before && setCountFor(id, 1) === plan.sets.length;
      }), 'Another default number of sets leaves logged workouts and their result alone');

      await p.evaluate(() => openPlanAccessorySheet(0, -1));
      await settle(p);
      await p.click('#sheet-panel .btn.primary');
      ok(await p.locator('.field-error').isVisible(), 'An empty name says what is missing');
      await p.fill('#sheet-panel .text-input >> nth=0', 'Cable fly');
      ok(await p.locator('.field-error').count() === 0, 'and the message goes once you type');
      await p.keyboard.press('Escape');
      await settle(p);
      await p.click('.toast.undo button');
      await settle(p);
      ok(await p.inputValue('#sheet-panel .text-input >> nth=0') === 'Cable fly', 'Text typed in a closed sheet can be brought back');
      await p.evaluate(() => closeSheet());
      await settle(p);

      const wide = await p.evaluate(async () => {
        const id = days()[0].lifts[0];
        state.config.lifts[id].name = 'Averyveryverylongexercisenamewithoutanyspaces';
        const bad = [];
        const views = { home: () => { view = 'home'; render(); }, day: () => goToDay(1, 0), exercise: () => openDetails(`lift:${id}`),
          plan: () => { view = 'plan'; render(); }, settings: () => { view = 'settings'; render(); }, lift: () => openLift(id), summary: () => openSummary(1, 0) };
        for (const size of ['16px', '32px']) for (const [name, go] of Object.entries(views)) {
          document.documentElement.style.fontSize = size;
          go();
          await new Promise((r) => setTimeout(r, 350));
          const out = [...document.querySelectorAll('#app *, #nav *')].some((n) => n.getBoundingClientRect().right > innerWidth + 1 && n.getBoundingClientRect().width && !n.closest('svg, .chip-row:not(.wrap)'));
          if (out) bad.push(`${name} ${size}`);
        }
        return bad.join();
      });
      ok(!wide, `A long name and double text size stay on the screen${wide ? `: ${wide}` : ''}`);
      ok(!p.errors.length, `No page errors on the edges page${p.errors.length ? `: ${p.errors[0]}` : ''}`);
    }
  };
  await Promise.all(Object.entries(jobs).map(([name, run]) => run().catch((e) => ok(false, `${name}: ${e.message.split('\n')[0]} ${(e.stack.match(/ui-interactions.js:\d+/) || [''])[0]}`))));

  await browser.close();
  server.close();
  console.log(failures ? `${failures} check(s) failed.` : 'All checks passed.');
  process.exit(failures ? 1 : 0);
})();
