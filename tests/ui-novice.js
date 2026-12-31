#!/usr/bin/env node
/*
 * Novice Hypertrophy, and what any exercise can do in a workout: swap, skip,
 * superset, own rest time, notes, typed weights. Runs on the demo build, on an
 * iPhone-size screen, with the program's default exercises and made-up weights.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 *   node tests/ui-novice.js /tmp/sbs-demo.html
 */
const http = require('node:http');
const fs = require('node:fs');
const { chromium, devices } = require('playwright');

const html = fs.readFileSync(process.argv[2]);
let failed = 0;
const ok = (pass, name, got) => { if (!pass) failed++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ` ${JSON.stringify(got)}`}`); };

(async () => {
  const server = http.createServer((q, r) => { r.writeHead(q.url === '/' ? 200 : 404, { 'Content-Type': 'text/html' }); r.end(q.url === '/' ? html : ''); }).listen(0);
  const browser = await chromium.launch();

  const open = async (extra = {}) => {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1, ...extra });
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.errors = [];
    p.on('pageerror', (e) => p.errors.push(e.message));
    await p.goto(`http://localhost:${server.address().port}/`);
    await p.waitForFunction(() => document.querySelector('#app')?.children.length);
    await p.evaluate(() => {
      document.querySelector('.demo-switch')?.remove();
      state = seedLifts(defaultState());
      store.state = state;
      chooseProgram('novice');
      for (const s of E.allSlots()) state.config.lifts[s.id].startTm = state.config.lifts[s.id].bodyweight ? 5 : 40;
      state.cycle.startedOn = localDateStr();
      viewWeek = null;
      invalidateTm();
      goToDay(1, 0);
    });
    return p;
  };
  const tap = (p) => p.evaluate(() => { turnGuard = countGuard = 0; document.querySelector('#app .set.is-next .set-circle').click(); return { at: activeItem, resting: rest.active }; });
  const chip = (p, name) => p.locator('.ex-card.open .chip-btn', { hasText: new RegExp(`^${name}`) }).first().click();
  const pick = (p, name) => p.locator('#sheet-panel .pick:not(.disabled)', { hasText: name }).first().click();

  /* --- in the workout --- */
  async function workout() {
    const p = await open();
    const lifts = await p.evaluate(() => days()[0].lifts);
    const entry = (id) => p.evaluate((x) => state.sessions['1-0'].lifts[x], id);
    const [a, b, c, d, e] = lifts;
    const openCard = (id) => p.evaluate((x) => openItem(`lift:${x}`), id);

    await openCard(a);
    if (await p.locator('.warm-box .link-btn').count()) await p.click('.warm-box .link-btn');
    await p.locator('.ex-card.open .set-body').first().press('Enter');
    await p.click('.big-value.typed');
    await p.keyboard.type('42,5');
    await p.locator('#sheet-panel .btn.sticky').click();
    ok((await entry(a)).sets[0].weight === 42.5, 'A weight can be typed, with a comma', await entry(a));
    await tap(p); await tap(p);
    ok((await entry(a)).sets.every((s) => s.done && s.weight === 42.5), 'The next sets take over the changed weight', await entry(a));
    ok(await p.evaluate((x) => { const s = noviceState(x, 2); return s.weight === 42.5 && s.sets === 4; }, a), 'and next week goes on from it');

    await openCard(b);
    await chip(p, 'Swap');
    await p.locator('#sheet-panel .pick:not(.disabled)').first().click();
    await p.click('#sheet-panel .btn.primary');
    ok(!!(await entry(b)).swap, 'An exercise swaps for today');
    await tap(p);
    ok(await p.locator('#sheet-panel .btn.sticky').isDisabled(), 'A stand-in never done before asks for a weight first');
    await p.click('.big-value.typed');
    await p.keyboard.type('30');
    await p.locator('#sheet-panel .btn.sticky').click();
    await tap(p); await tap(p);
    ok((await entry(b)).sets.every((s) => s.weight === 30), 'and once is enough', await entry(b));
    ok(await p.evaluate((x) => { const s = noviceState(x, 2); return s.weight === 40 && s.sets === 3 && liftHistory(x).length === 0; }, b), 'The planned exercise stays where it was');

    await openCard(c);
    await chip(p, 'More');
    await pick(p, 'Superset');
    await pick(p, await p.evaluate((x) => state.config.lifts[x].name, d));
    await p.evaluate(() => stopRest());
    let r = await tap(p);
    ok(r.at === `lift:${d}` && !r.resting, 'Superset: the first set leads to the partner without rest', r);
    r = await tap(p);
    ok(r.at === `lift:${c}` && r.resting, 'then rest, and back', r);
    for (let i = 0; i < 4; i++) await tap(p);
    ok((await entry(c)).sets.concat((await entry(d)).sets).every((s) => s.done), 'until both are done');

    await openCard(e);
    await chip(p, 'More');
    await pick(p, 'Skip this exercise');
    ok((await entry(e)).sets.every((s) => s.skipped), 'An exercise is skipped in one go');
    await p.click('.toast button');
    ok((await entry(e)).sets.every((s) => !s.skipped && !s.done), 'and comes back with Undo');
    await p.evaluate(() => stopRest());
    await chip(p, 'Rest');
    await pick(p, 'No timer');
    ok(!(await tap(p)).resting, 'No timer means no timer');
    await chip(p, 'No timer');
    await pick(p, '1:15');
    await tap(p);
    ok(await p.evaluate(() => restVerdict().targetSec) === 75, 'An own rest time is used');
    await chip(p, 'Note');
    await p.locator('#sheet-panel textarea').first().fill('Seat 4');
    await p.click('#sheet-panel .btn.primary');
    ok(await p.locator('.ex-card.open .ex-note').textContent() === 'Seat 4', 'A lasting note shows with the exercise');
    ok(await p.evaluate((x) => { goToDay(2, 0); openItem(`lift:${x}`); return document.querySelector('.ex-card.open .ex-note')?.textContent; }, e) === 'Seat 4', 'and again next week');

    const csv = await p.evaluate(() => logAsCsv().split('\r\n'));
    ok(csv[0].startsWith('date,cycle,week') && csv.length === 1 + 14 && csv.every((l) => l.split(',').length === 12), 'The spreadsheet has a row per set', csv.length);
    ok(!p.errors.length, 'No page errors', p.errors);
  }

  /* --- the log keeps its own story --- */
  async function changes() {
    const p = await open();
    const id = await p.evaluate(() => days()[0].lifts[0]);
    await p.evaluate(() => { const e = ensureLiftEntry(1, 0, days()[0].lifts[0]); e.warmupSkipped = true; render(); });
    for (let i = 0; i < 3; i++) await tap(p);
    const old = await p.evaluate((x) => state.config.lifts[x].name, id);
    await p.evaluate((x) => { goToDay(2, 0); openItem(`lift:${x}`); }, id);
    const change = async () => {
      await chip(p, 'Swap');
      await p.locator('#sheet-panel .pick:not(.disabled)').first().click();
      await p.click('#sheet-panel .btn.ghost');
    };
    await change();
    await p.click('#sheet-panel button[aria-label="Close"]');
    ok(await p.evaluate((x) => state.config.lifts[x].name, id) === old, 'Closing the weight question changes nothing');
    await change();
    await p.click('.big-value.typed');
    await p.keyboard.type('55');
    await p.click('#sheet-panel .btn.primary');
    const now = await p.evaluate((x) => ({
      name: state.config.lifts[x].name, first: liftPlan(x, 1).weight, second: liftPlan(x, 2).weight, sets: liftPlan(x, 2).sets.length,
      logged: sessionExercises(1, 0)[0].name, history: liftHistory(x).length, last: previousSet(x, 2, 0)
    }), id);
    ok(now.name !== old && now.logged === old, 'A lasting swap leaves the logged workout under its own name', now);
    ok(now.first === 40 && now.second === 55 && now.sets === 3, 'and starts at its own weight from here on', now);
    ok(now.history === 0 && !now.last, 'without borrowing the other exercise\'s numbers', now);

    const bw = await p.evaluate(() => days().flatMap((d) => d.lifts).find((x) => isBodyweight(x)));
    ok(await p.evaluate((x) => {
      const d = liftDayIn(1, x), e = ensureLiftEntry(1, d, x);
      e.sets.forEach((s) => Object.assign(s, { weight: null, reps: 5, done: true, at: Date.now() }));
      invalidateTm();
      return liftHistory(x)[0]?.best === 5 && previousSet(x, 2, 0)?.reps === 5 && noviceState(x, 2).sets === 4;
    }, bw), 'Bodyweight sets have a history');
    await p.evaluate((x) => { const d = liftDayIn(2, x), e = ensureLiftEntry(2, d, x), plan = liftPlan(x, 2); goToDay(2, d); openLiftSetSheet({ entry: e, index: 0, prescribed: plan.sets[0], plan, liftId: x, week: 2, dayIndex: d }); }, bw);
    const sheet = await p.textContent('#sheet-panel');
    ok(/Bodyweight/.test(sheet) && !/NaN|0 kg|× —/.test(sheet), 'A bodyweight set sheet speaks of bodyweight', sheet);
    await p.click('#sheet-panel button[aria-label="Close"]');

    for (const v of ['home', 'progress', 'program', 'plan', 'settings', 'history']) {
      await p.evaluate((x) => { view = x; render(); }, v);
      const t = (await p.textContent('#app')).replace('no training max', '');
      ok(!/training max|\bTM\b|NaN|undefined|Last set not/i.test(t), `${v} speaks Novice`, t.match(/.{30}(training max|\bTM\b|NaN|undefined).{20}/i)?.[0]);
    }
    for (const [n, f] of [['summary', () => openSummary(1, 0)], ['review', () => openReview(null)], ['exercise', () => openLift(days()[0].lifts[0])]]) {
      await p.evaluate(f);
      const t = (await p.textContent('#app')).replace('no training max', '');
      ok(!/training max|\bTM\b|NaN|undefined|Last set not/i.test(t), `${n} speaks Novice`, t.match(/.{30}(training max|\bTM\b|NaN|undefined).{20}/i)?.[0]);
      ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${n} fits the screen`);
    }
    ok(!p.errors.length, 'No page errors', p.errors);
  }

  /* --- a workout left open, and the next cycle --- */
  async function endings() {
    const p = await open({ reducedMotion: 'reduce' });
    await p.evaluate(() => {
      const t = Date.now() - 50 * 3600000;
      const s = ensureSession(1, 0);
      s.startedAt = t;
      Object.assign(ensureLiftEntry(1, 0, days()[0].lifts[0]).sets[0], { weight: 40, reps: 8, done: true, at: t + 600000 });
      invalidateTm(); view = 'home'; render();
    });
    await p.click('text=Finish it as it is');
    ok(await p.evaluate(() => summariseSession(1, 0).duration) === '0:10', 'A workout finished days later lasted as long as it lasted', await p.evaluate(() => summariseSession(1, 0)));

    await p.evaluate(() => {
      const id = days()[0].lifts[1];
      ensureLiftEntry(2, 0, id).sets.forEach((s) => Object.assign(s, { weight: 40, reps: 8, done: true, at: Date.now() }));
      invalidateTm(); openReview(null);
    });
    await p.locator('.btn', { hasText: 'Change program or days' }).click();
    await p.click('#sheet-panel .btn.danger');
    await p.evaluate(() => chooseProgram('hypertrophy'));
    ok(await p.evaluate(() => cycleNo() === 2 && programId() === 'hypertrophy' && !state.cycle.startedOn), 'The next cycle can have another program');
    await p.locator('.btn', { hasText: 'Go back to cycle 1' }).click();
    ok(await p.evaluate(() => cycleNo() === 1 && programId() === 'novice' && !state.cycles.length && noviceState(days()[0].lifts[1], 3).sets === 4), 'and until it starts there is a way back');
    await p.evaluate(() => startNextCycle(cycleReview()));
    ok(await p.evaluate(() => { const s = noviceState(days()[0].lifts[1], 1); return s.sets === 4 && s.weight === 40; }), 'A new Novice cycle goes on at the sets it had reached');

    // Any program: a max set by hand counts from the next workout, not from week 1.
    ok(await p.evaluate(() => {
      chooseProgram('hypertrophy');
      for (const s of E.allSlots()) state.config.lifts[s.id].startTm = 100;
      invalidateTm();
      const d = liftDayIn(1, 'squat'), e = ensureLiftEntry(1, d, 'squat'), plan = liftPlan('squat', 1);
      e.sets.forEach((x, i) => Object.assign(x, { weight: plan.weight, reps: plan.sets[i].targetReps, done: true, at: Date.now() }));
      invalidateTm();
      setLiftValue('squat', 120);
      return trainingMax('squat', 1) === 100 && trainingMax('squat', 2) === 120;
    }), 'A new max leaves the weeks already lifted alone');
    ok(!p.errors.length, 'No page errors', p.errors);
  }

  /* --- adding an accessory --- */
  async function planning() {
    const p = await open();
    await p.evaluate(() => { view = 'plan'; render(); openPlanAccessorySheet(0, -1); });
    await p.fill('#sheet-panel input', 'Zottman wave');
    await p.locator('#sheet-panel .chip-btn', { hasText: '12–20' }).click();
    await p.locator('#sheet-panel .btn.primary').click();
    ok(await p.inputValue('#sheet-panel input') === 'Zottman wave' && /Which muscle/.test(await p.textContent('#sheet-panel [role=alert]')), 'A refusal keeps what you typed');
    ok(await p.locator('#sheet-panel .chip-btn.on', { hasText: '12–20' }).count() === 1, 'and the reps you picked');
    ok(!p.errors.length, 'No page errors', p.errors);
  }

  for (const r of await Promise.allSettled([workout(), changes(), endings(), planning()])) if (r.status === 'rejected') ok(false, r.reason.message.slice(0, 600));
  await browser.close();
  server.close();
  console.log(failed ? `${failed} check(s) failed.` : 'All checks passed.');
  process.exit(failed ? 1 : 0);
})();
