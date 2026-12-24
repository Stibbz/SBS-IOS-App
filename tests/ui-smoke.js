#!/usr/bin/env node
/*
 * UI smoke test on the demo build: synthetic data, no server, no network.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 *   node tests/ui-smoke.js /tmp/sbs-demo.html
 *
 * Needs Playwright with Chromium (`npm i -g playwright` or a preinstalled
 * copy). Not run in CI, which deliberately installs nothing; run it before
 * pushing UI changes. Exits non-zero on the first failed check or on any
 * page error.
 */
'use strict';
const path = require('node:path');
const { chromium, devices } = require('playwright');

const file = path.resolve(process.argv[2] || '/tmp/sbs-demo.html');
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`);
  if (!cond) failures++;
};

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ ...devices['iPhone 13'] })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`file://${file}`);
  await page.waitForTimeout(500);
  const text = (sel) => page.textContent(sel);
  /** What Home says is next: "Day 2 · Week 6", or the cycle card's own title. */
  const nextUp = () => page.evaluate(() => {
    const card = document.querySelector('.next-title');
    if (card) return card.textContent;
    const week = document.querySelector('.page-sub').textContent.match(/week (\d+)/);
    return `${document.querySelector('h1').textContent} · Week ${week[1]}`;
  });
  const home = () => page.evaluate(() => { view = 'home'; render(); });

  // Fill weeks 1..upto: every set at its prescription, last sets one over target.
  await page.evaluate(() => {
    window.fillWeeks = (upto, skip = []) => {
      state.sessions = {};
      for (let w = 1; w <= upto; w++) {
        if (skip.includes(w)) continue;
        days().forEach((day, d) => {
          const sess = { startedAt: Date.now(), finishedAt: Date.now() + 1, lifts: {}, upperBack: null, accessories: [], notes: '' };
          state.sessions[`${w}-${d}`] = sess;
          for (const id of day.lifts) {
            invalidateTm();
            const plan = liftPlan(id, w);
            sess.lifts[id] = {
              sets: plan.sets.map((s) => ({ weight: s.weight, reps: s.kind === 'repout' ? s.targetReps + 1 : s.targetReps, done: true, at: Date.now() })),
              single8: null, notes: ''
            };
          }
        });
      }
      invalidateTm();
    };
  });

  // Demo state: five weeks and Day 1 of week 6 done.
  ok((await nextUp()) === 'Day 2 · Week 6', 'Home shows the next workout');

  await page.click('text=Start workout');
  ok((await text('.ex-card.open .ex-card-head b')) === 'Bench Press', 'Start opens the first exercise on the workout page');
  ok(await page.locator('.ex-card').count() === 6, 'Workout lists lifts, upper back and planned accessories');
  ok(await page.locator('.ex-card.open .set.is-warmup.is-next').count() === 1, 'Warm-up comes before set 1');
  await page.click('.ex-card.open .link-btn:text("Skip warm-up")');
  for (const n of [1, 2, 3]) await page.click(`.ex-card.open button[aria-label="Log set ${n}"]`);
  await page.locator('.ex-card.open .set-body').first().press('Enter');
  ok(await page.locator('.sheet.open').count() === 1, 'A set\'s text opens its options');
  await page.click('.sheet button[aria-label="Close"]');
  await page.waitForTimeout(300);
  await page.click('.ex-card.open button[aria-label="Log last set"]');
  ok(await page.locator('.sheet.open').count() === 1, 'Last set asks for reps');
  await page.click('.sheet .rep.target');
  await page.click('.sheet button.btn.big');
  await page.waitForTimeout(100);
  ok((await text('.ex-card.open .ex-card-head b')) === 'OHP', 'Finished exercise folds and the next one opens');
  ok(await page.locator('.ex-card.is-done').count() === 1, 'Bench Press marked done');
  await page.evaluate(() => { openDetails('lift:bench'); });
  ok(await page.locator('.sbs-says').count() === 1 && await page.locator('.ex-nav').count() === 0, 'Details page has the plan and no day arrows');
  await page.evaluate(() => { view = 'plan'; render(); });
  ok(await page.locator('.balance-row').count() === 8, 'Program page shows the weekly muscle balance');

  await home();
  await page.locator('.link-btn', { hasText: /^All \d/ }).click();
  ok((await text('h1')) === 'Workouts', 'Workouts list opens');

  // Deload week next
  await page.evaluate(() => fillWeeks(6));
  await home();
  ok((await nextUp()) === 'Day 1 · Week 7', 'Deload week comes next after week 6');
  ok((await page.textContent('.next-card')).includes('Deload'), 'Next card flags the deload');

  // A missed week does not hold the cycle back
  await page.evaluate(() => fillWeeks(10, [9]));
  await home();
  ok((await nextUp()) === 'Day 1 · Week 11', 'Skipped week 9 does not block week 11');
  ok(/^(Today|Tomorrow|In \d+ days),/.test(await page.textContent('.page-sub')), 'Next date is today or later');

  // End of the cycle
  await page.evaluate(() => fillWeeks(21));
  await home();
  ok((await nextUp()) === 'Cycle 1 done', 'Cycle complete after week 21');
  await page.evaluate(() => { openSummary(21, 2); });
  ok((await text('h1')) === 'Workout complete', 'Week 21 summary renders');
  await page.evaluate(() => { view = 'lift'; activeLift = 'bench'; render(); });
  ok((await text('h1')) === 'Bench Press', 'Lift page renders at cycle end');
  await page.evaluate(() => openReview(null));
  ok((await text('h1')) === 'Cycle complete', 'Cycle review renders');

  // Guard rails
  await page.evaluate(() => { view = 'settings'; render(); });
  await page.click('.formrow:has(.lbl:text-is("Training days")) button');
  await page.click('.sheet .pick >> nth=2');
  ok((await text('.sheet h2')) === 'Change training days mid-cycle?', 'Split change asks first');
  await page.click('.sheet .btn.ghost');

  // Next cycle: maxes carry over, cycle 1's log stays on file
  const endTm = await page.evaluate(() => trainingMax('squat', 22));
  const kept = await page.evaluate(() => Object.keys(state.sessions).length);
  await page.evaluate(() => { openReview(null); });
  await page.click('text=/^Start cycle 2$/');
  await page.click('.sheet button:has-text("Start cycle 2")');
  ok((await nextUp()) === 'Day 1 · Week 1', 'Cycle 2 starts at week 1');
  ok(Math.abs(await page.evaluate(() => state.config.lifts.squat.startTm) - endTm) < 0.01, 'Cycle 2 starts from the final training max');
  ok(await page.evaluate((n) => Object.keys(state.sessions).length === n && state.cycles.length === 1, kept), 'Cycle 1 sessions and review kept');
  await page.evaluate(() => { state.cycle.number = 1; state.cycles = []; invalidateTm(); });

  // Logged workouts open to exercises and sets; Edit fixes a past set and later maxes follow
  await page.evaluate(() => { view = 'history'; render(); });
  await page.locator('.wk > .list-row').nth(1).click();
  await page.locator('.wk-ex-head').first().click();
  await page.getByRole('button', { name: /^Edit / }).first().click();
  ok(await page.locator('.wk-ex.editing .wk-set').count() > 0, 'A logged workout expands to its sets, with Edit');
  ok(await page.evaluate(() => {
    let r = null, ex = null;
    for (const w of loggedWorkouts()) {
      ex = sessionExercises(w.week, w.dayIndex).find((x) => x.kind === 'lift' && repOutResult(x.liftId, w.week)?.kind === 'repout');
      if (ex) { r = w; break; }
    }
    if (!ex) return false;
    const before = trainingMax(ex.liftId, r.week + 1);
    const last = ex.entry.sets[ex.entry.sets.length - 1];
    const keep = last.reps;
    last.reps = keep + 3; invalidateTm();
    const after = trainingMax(ex.liftId, r.week + 1);
    last.reps = keep; invalidateTm(); view = 'home'; render();
    return after > before;
  }), 'Correcting a past last set re-flows the next week\'s max');
  // Nothing logged
  await page.evaluate(() => { state.sessions = {}; invalidateTm(); });
  await home();
  ok((await nextUp()) === 'Day 1 · Week 1', 'Empty log starts at week 1');
  await page.evaluate(() => { view = 'progress'; render(); });
  ok(await page.locator('.insight').count() > 0, 'Progress renders with no data');

  // Planner rules: refused moves say why, accessory rows are capped, each listed exercise is used once
  await page.evaluate(() => { state.config.frequency = '3x'; state.config.dayOf = {}; state.config.extras = []; invalidateTm(); });
  ok(await page.evaluate(() => /DB Bench/.test(dropProblem('lift:bench', 0)?.text || '')), 'Bench refused on a day that has a bench auxiliary');
  ok(await page.evaluate(() => !!dropProblem('lift:squat', 2)), 'Squat refused on the deadlift day');
  ok(await page.evaluate(() => dropProblem('lift:deadliftAux', 1) === null), 'RDL allowed on the bench day');
  ok(await page.evaluate(() => {
    const x = dayExtras()[0];
    x.accessories = [1, 2, 3].map((n) => ({ name: `Curl ${n}`, sets: 3, reps: '10–15', muscles: ['Biceps'] }));
    const full = !!placeProblem({ name: 'Calf raises', accessory: true }, 0);
    x.accessories = [];
    return full;
  }), 'A fourth accessory on a day is refused');
  ok(await page.evaluate(() => E.ALL_SLOTS.every((s) => E.ALTERNATIVES[s.id].includes(s.defaultName))), 'Every default is on its slot list');

  // Program choice: RTF takes its own workbook's tables and names
  ok(await page.evaluate(() => {
    const before = state.config.program;
    chooseProgram('rtf');
    state.config.lifts.squat.startTm = 100; invalidateTm();
    const plan = liftPlan('squat', 1);
    const good = state.config.lifts.deadlift.name === 'Deadlift' && plan.sets.length === 5 && plan.normalReps === 5 && plan.repOutTarget === 10;
    chooseProgram(before || 'hypertrophy');
    return good;
  }), 'RTF uses its own sets, rep targets and default lifts');
  ok(await page.evaluate(() => { applyFrequency('lf3x'); const r = !!dropProblem('lift:squat', 1) && dayWarnings(0).every((w) => w.level !== 'warn'); applyFrequency('3x'); return r; }),
    'Lower frequency keeps lifts on the workbook days without flagging its pairings');

  // Last-set RIR: the rated RIR moves the max; a finished workout with sets missing lowers it
  ok(await page.evaluate(() => {
    const before = programId();
    chooseProgram('rir');
    const saved = state.sessions; state.sessions = {};
    state.config.lifts.squat.startTm = 100; invalidateTm();
    const d = dayIndexFor('squat');
    const sess = ensureSession(1, d);
    const plan = liftPlan('squat', 1);
    sess.lifts.squat = { sets: plan.sets.map((x) => ({ weight: x.weight, reps: x.targetReps, done: true, at: 1 })) };
    sess.lifts.squat.sets[4].rir = 5; invalidateTm();
    const up = Math.abs(trainingMax('squat', 2) - 101) < 1e-9;
    delete sess.lifts.squat.sets[4].rir; sess.lifts.squat.sets.splice(3); sess.finishedAt = 2; invalidateTm();
    const down = Math.abs(trainingMax('squat', 2) - 95) < 1e-9;
    state.sessions = saved; chooseProgram(before); invalidateTm();
    return up && down && plan.rirTarget === 3 && plan.sets.length === 5;
  }), 'Last-set RIR: +1% for 2 above target, -5% for two sets missing');

  // Sets to RIR: the set count at the cutoff moves the max
  ok(await page.evaluate(() => {
    const before = programId();
    chooseProgram('strength');
    const saved = state.sessions; state.sessions = {};
    state.config.lifts.squat.startTm = 100; invalidateTm();
    const sess = ensureSession(1, dayIndexFor('squat'));
    const mk = (n) => Array.from({ length: n }, () => ({ weight: 70, reps: 5, done: true, at: 1 }));
    sess.lifts.squat = { sets: mk(7), cutoffAt: 7 }; invalidateTm();
    const up = Math.abs(trainingMax('squat', 2) - 102) < 1e-9;
    sess.lifts.squat = { sets: mk(5), cutoffAt: 5 }; invalidateTm();
    const hold = Math.abs(trainingMax('squat', 2) - 100) < 1e-9;
    sess.lifts.squat = { sets: mk(3), cutoffAt: 3 }; invalidateTm();
    const down = Math.abs(trainingMax('squat', 2) - 95) < 1e-9;
    state.sessions = saved; chooseProgram(before); invalidateTm();
    return up && hold && down;
  }), 'Sets to RIR: 7 sets +2%, 5 hold, 3 sets -5%');
  // Linear Progression: its own slots and days, steeper RIR table, no deloads
  ok(await page.evaluate(() => {
    const before = programId();
    chooseProgram('lp');
    const saved = state.sessions; state.sessions = {};
    state.config.lifts.squat.startTm = 100; state.config.lifts.back3.startTm = 80; invalidateTm();
    const onDay1 = days()[0].lifts.includes('back3');
    const plan = liftPlan('squat', 1);
    const sess = ensureSession(1, dayIndexFor('squat'));
    sess.lifts.squat = { sets: plan.sets.map((x) => ({ weight: x.weight, reps: x.targetReps, done: true, at: 1 })) };
    sess.lifts.squat.sets[2].rir = 2; invalidateTm();
    const up = Math.abs(trainingMax('squat', 2) - 103) < 1e-9;
    const names = state.config.lifts.squatAux2.name === 'Squat' && state.config.lifts.ohp.name === 'Push Press';
    const back = liftPlan('back3', 1).weight === 60;
    const r = onDay1 && up && names && back && plan.weight === 87.5 && plan.sets.length === 3 && plan.normalReps === 3
      && plan.rirTarget === 0 && !E.isDeloadWeek(7) && !liftPlan('squat', 7).deload;
    state.sessions = saved; state.config.lifts.back3.startTm = null; chooseProgram(before); invalidateTm();
    return r;
  }), 'Linear Progression: 3×3 at 87.5%, back lifts on its days, +3% for 2 RIR, no deload');
  // Novice Hypertrophy: sets, then reps, then weight; a missed set repeats the week
  ok(await page.evaluate(() => {
    const before = programId();
    chooseProgram('novice');
    const saved = state.sessions; state.sessions = {};
    state.config.lifts.nPec1.startTm = 40;
    // The workbook's own figures, so the increment is pinned to a barbell's:
    // the same lift on a dumbbell rack rounds to 44, checked below.
    const savedImplement = state.config.lifts.nPec1.implement;
    state.config.lifts.nPec1.implement = 'barbell';
    invalidateTm();
    const d = dayIndexFor('nPec1');
    const logWeek = (w, miss) => {
      const p = liftPlan('nPec1', w);
      ensureSession(w, d).lifts.nPec1 = { sets: p.sets.map((x, i) => ({ weight: x.weight, reps: miss && i === 0 ? x.targetReps - 1 : x.targetReps, done: true, at: 1 })) };
      invalidateTm();
    };
    logWeek(1); const w2 = liftPlan('nPec1', 2);
    logWeek(2, true); const w3 = liftPlan('nPec1', 3);
    for (let w = 3; w <= 10; w++) logWeek(w);
    const w11 = liftPlan('nPec1', 11);
    // The same progression on a dumbbell rack: +10% lands on a rack step.
    state.config.lifts.nPec1.implement = 'dumbbell';
    invalidateTm();
    const onRack = liftPlan('nPec1', 11).weight;
    const r = w2.sets.length === 4 && w2.normalReps === 8 && w3.sets.length === 4 && w11.weight === 45 && w11.sets.length === 3 && w11.normalReps === 8
      && onRack === 44 && days().length === 3;
    state.sessions = saved; state.config.lifts.nPec1.startTm = null;
    state.config.lifts.nPec1.implement = savedImplement;
    chooseProgram(before); invalidateTm();
    return r;
  }), 'Novice: 3×8 to 4×8, a miss repeats, +10% after 5×12 (45 on a bar, 44 on a rack)');
  // Skipped sets: too hard scores as the workbook's miss, out of time holds the max
  ok(await page.evaluate(() => {
    const before = programId();
    const saved = state.sessions;
    const run = (pid, mutate) => {
      chooseProgram(pid); state.sessions = {};
      state.config.lifts.squat.startTm = 100; invalidateTm();
      const d = dayIndexFor('squat');
      const plan = liftPlan('squat', 1);
      const entry = { sets: plan.sets.map((x) => ({ weight: x.weight, reps: x.targetReps, done: true, at: 1 })) };
      ensureSession(1, d).lifts.squat = entry;
      mutate(entry); invalidateTm();
      return Math.round(trainingMax('squat', 2) * 1000) / 1000;
    };
    const skipLast = (reason) => (e) => { const l = e.sets[e.sets.length - 1]; Object.assign(l, { done: false, reps: null, skipped: true }); e.missReason = reason; };
    const r = {
      hypHard: run('hypertrophy', skipLast('hard')), hypTime: run('hypertrophy', skipLast('time')),
      rirHard: run('rir', skipLast('hard')), rirTime: run('rir', skipLast('time')),
      novHard: (() => { chooseProgram('novice'); state.sessions = {}; state.config.lifts.nPec1.startTm = 40; invalidateTm();
        const p = liftPlan('nPec1', 1); const e = { sets: p.sets.map((x) => ({ weight: x.weight, reps: x.targetReps, done: true, at: 1 })), missReason: 'hard' };
        Object.assign(e.sets[2], { done: false, skipped: true }); ensureSession(1, dayIndexFor('nPec1')).lifts.nPec1 = e; invalidateTm();
        const n = liftPlan('nPec1', 2); state.config.lifts.nPec1.startTm = null; return `${n.sets.length}x${n.normalReps}@${n.weight}`; })()
    };
    state.sessions = saved; chooseProgram(before); invalidateTm();
    window.__skip = r;
    return r.hypHard === 95 && r.hypTime === 100 && r.rirHard === 98 && r.rirTime === 100 && r.novHard === '3x8@40';
  }), 'Skip: too hard -5% (rep out) / -2% (RIR, 1 set short) / Novice repeats; out of time holds');
  // The options of the set due now offer Skip; skipping a lift's set asks why
  await page.evaluate(() => { const n = nextWorkout(); goToDay(n.week, n.dayIndex); });
  await page.evaluate(() => { const it = nextItem(dayItems(currentWeek(), activeDay)); if (it) openItem(it.key); });
  if (await page.locator('text=Skip warm-up').count()) await page.locator('text=Skip warm-up').first().click();
  const skipDue = async () => { await page.locator('.set.is-next .set-body').press('Enter'); await page.click('.sheet .btn:text("Skip set")'); };
  for (let i = 0; i < 8 && !(await page.locator('.sheet .reason-btn').count()); i++) await skipDue();
  {
    ok(await page.locator('.sheet .reason-btn').count() === 2, 'Skipping through a program lift asks: too hard or out of time');
    await page.locator('.sheet .reason-btn').nth(1).click();
    await page.evaluate(() => { view = 'home'; render(); });
  }
  // Every ready program renders home, workout, progress and plan without errors
  for (const id of await page.evaluate(() => E.PROGRAM_LIST.filter((x) => x.ready).map((x) => x.id))) {
    await page.evaluate((pid) => { chooseProgram(pid); for (const v of ['home', 'today', 'progress', 'plan', 'settings']) { view = v; render(); } }, id);
  }
  await page.evaluate(() => { chooseProgram('hypertrophy'); view = 'home'; render(); });
  ok(errors.length === 0, 'Every ready program renders its pages');

  // Implements: the loading model, the rounding it drives and its graphics.
  const load = await page.evaluate(() => {
    const lifts = state.config.lifts;
    lifts.benchAux1.implement = 'dumbbell';
    lifts.squatAux1.implement = 'machine';
    lifts.back1.implement = 'cable';
    invalidateTm();
    return {
      dbStep: stepFor('benchAux1'),
      machineStep: stepFor('squatAux1'),
      barStep: stepFor('squat'),
      dbNote: loadingNote(18, 'dumbbell'),
      stackNote: loadingNote(45, 'machine'),
      barNote: loadingNote(100, 'barbell'),
      dbDetail: loadingDetail(18, 'dumbbell'),
      dbOffRack: loadingDetail(19, 'dumbbell'),
      stackDetail: loadingDetail(45, 'machine'),
      stackBetween: loadingDetail(47, 'machine'),
      dbDrawn: G.rowPicture('dumbbell', 18, state.profile),
      stackDrawn: G.rowPicture('machine', 45, state.profile),
      barDrawn: G.rowPicture('barbell', 100, state.profile),
      undrawn: [...new Set([...Object.values(E.ALTERNATIVES).flat(), ...E.UPPER_BACK_OPTIONS, ...Object.values(SUGGEST).flat()])]
        .filter((n) => { const g = G.gearOf(n, E.implementFromName(n)); return !(G.glyph(g) && G.rowPicture(g, 40, state.profile) && G.scene(g, 40, state.profile)); }),
      cableGraphic: E.IMPLEMENT_GRAPHIC[implementOf('back1')],
      guessed: E.implementFromName('Seated cable row')
    };
  });
  ok(load.dbStep === 2, 'Dumbbell lifts round to the rack step');
  ok(load.barStep === 2.5, 'A barbell lift keeps the plate step');
  ok(load.machineStep === 2.5, 'A machine lift takes the stack step');
  ok(load.dbNote === '18 kg per hand', 'A dumbbell set reads per hand');
  ok(load.stackNote === 'pin at plate 9', 'A stack set reads as a pin position');
  ok(load.barNote === '40 kg / side', 'A barbell set still reads per side');
  ok(load.dbDetail.includes('36 kg in total'), 'The dumbbell editor shows both hands');
  ok(load.dbOffRack.includes('nearest'), 'A weight the rack cannot make is called out');
  ok(load.stackDetail === 'Pin at plate 9', 'The stack editor names the plate');
  ok(load.stackBetween.includes('between plates'), 'A weight between plates is called out');
  ok(load.dbDrawn.includes('>18<'), 'A dumbbell lift draws the dumbbell with its weight');
  ok(load.stackDrawn.includes('#d05a50'), 'A machine lift draws the stack with its pin');
  ok(load.barDrawn.includes('#b9473f'), 'A barbell lift draws the bar and its plates');
  ok(!load.undrawn.length, `Every listed exercise has a drawing ${load.undrawn}`);
  ok(await page.evaluate(() => [['Bench Press', 'bench'], ['Incline Press', 'bench'], ['Squat', 'rack'], ['OHP', 'rack'], ['Deadlift', 'floor'],
    ['Barbell rows', 'floor'], ['Block Pulls', 'blocks'], ['Rack Pull', 'rack']].every(([n, at]) => G.barRests('barbell', n) === at)), 'Each barbell is drawn where that lift starts');
  ok(load.cableGraphic === 'stack', 'Cables draw a stack too');
  ok(load.guessed === 'cable', 'A cable exercise is guessed from its name');
  // Avatars draw the implement; the program page shows one per lift.
  const glyphs = await page.evaluate(() => {
    view = 'program'; render();
    const seen = [...document.querySelectorAll('.avatar[data-implement]')].map((a) => a.dataset.implement);
    const free = avatar('Hammer curls', 'teal', 0, null, freeImplement('Hammer curls')).dataset.implement;
    const blank = avatar('Upper back', 'purple', 0, null, null);
    view = 'home'; render();
    return { seen, free, blankText: blank.textContent, blankGlyph: !!blank.querySelector('svg') };
  });
  ok(glyphs.seen.includes('dumbbell') && glyphs.seen.includes('machine') && glyphs.seen.includes('barbell'),
    'Program avatars draw bar, dumbbell and stack');
  ok(glyphs.free === 'dumbbell', 'An accessory avatar is guessed from its name');
  ok(glyphs.blankText === 'UB' && !glyphs.blankGlyph, 'An unpicked slot keeps its initials');
  // The stack sheet marks the pin and warns when the weight is between plates.
  await page.evaluate(() => openLoadSheet(47, 'machine', 'Test lift'));
  await page.waitForTimeout(250);
  ok(await page.locator('.sheet.open .stack-row.pinned').count() === 1, 'The stack sheet pins one plate');
  ok(await page.locator('.sheet.open .notice.warn').count() === 1, 'and warns that 47 is between plates');
  await page.click('.sheet button[aria-label="Close"]');
  await page.waitForTimeout(250);
  await page.evaluate(() => openLoadSheet(18, 'dumbbell', 'Test lift'));
  await page.waitForTimeout(250);
  ok(await page.locator('.sheet.open .db-num b').count() === 1, 'The dumbbell sheet shows the per-hand weight');
  ok(await page.locator('.sheet.open .notice.warn').count() === 0, '18 kg needs no warning on a 2 kg rack');
  await page.click('.sheet button[aria-label="Close"]');
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    delete state.config.lifts.benchAux1.implement;
    delete state.config.lifts.squatAux1.implement;
    delete state.config.lifts.back1.implement;
    view = 'home'; render();
  });

  ok(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
