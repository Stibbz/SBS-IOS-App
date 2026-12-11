/* ============================================================================
   SBS Hypertrophy Template - calculation engine
   ----------------------------------------------------------------------------
   A faithful port of the logic in "SBS Hypertrophy Template.xlsx"
   (Stronger By Science / Greg Nuckols). Every table and coefficient below was
   read out of that workbook rather than reconstructed from memory:

     Quick Setup!A2            -> rounding increment
     Quick Setup!C60:W69       -> weekly intensity, main lifts and auxiliaries
     Quick Setup!C45:W55       -> last-set ("rep out") rep targets by intensity
     Quick Setup!C31:W41       -> normal-set rep targets by intensity
     Quick Setup!H6:P15        -> set count + training-max adjustment table
     Quick Setup!E5:E16        -> "single @8" percentage (default 90%)
     Setup!A3:E14              -> per-week, per-lift parameter expansion
     2x / 3x / 4x / 5x / 6x    -> day templates and exercise order

   No DOM access in this file: it is pure logic so it can be unit-checked.
   ========================================================================= */

'use strict';

/* --------------------------------------------------------------------------
   Rounding
   Excel MROUND rounds halves away from zero. JS Math.round rounds halves
   toward +Infinity, which only differs for negatives - weights are never
   negative here, but the sign is handled anyway so the helper is honest.
   -------------------------------------------------------------------------- */
function mround(value, multiple) {
  if (!multiple) return value;
  const sign = value < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(value) / multiple) * multiple;
}

/* --------------------------------------------------------------------------
   Weekly intensity
   Quick Setup row 60 (main lifts). The program is 21 weeks = three 7-week
   blocks. Within a block, weeks 1-6 run two ascending 3-week waves and week 7
   is a deload at 60%. Each block starts 2.5 percentage points above the last.

     block 1: .700 .725 .750 | .725 .750 .775 | deload .60
     block 2: .725 .750 .775 | .750 .775 .800 | deload .60
     block 3: .750 .775 .800 | .775 .800 .825 | deload .60

   Auxiliary lifts run 5 percentage points lower (Quick Setup row 64:
   "=C60-0.05").
   -------------------------------------------------------------------------- */
const INTENSITY_WAVE = [0.700, 0.725, 0.750, 0.725, 0.750, 0.775];
const DELOAD_INTENSITY = 0.60;
const BLOCK_WEEKS = 7;
const AUX_INTENSITY_OFFSET = 0.05;
const TOTAL_WEEKS = 21;

function isDeloadWeek(week) {
  return week % BLOCK_WEEKS === 0; // weeks 7, 14, 21
}

/**
 * Intensity (fraction of training max) for a given week.
 * @param {number} week 1-based week number.
 * @param {boolean} isAuxiliary Auxiliary lifts sit 5 points lower.
 */
function intensityForWeek(week, isAuxiliary) {
  const block = Math.floor((week - 1) / BLOCK_WEEKS);
  const position = (week - 1) % BLOCK_WEEKS;
  const base = position === BLOCK_WEEKS - 1
    ? DELOAD_INTENSITY
    : INTENSITY_WAVE[position] + 0.025 * block;
  const intensity = base - (isAuxiliary ? AUX_INTENSITY_OFFSET : 0);
  // Guard against float drift so the rep-target lookup keys match exactly.
  return Math.round(intensity * 1000) / 1000;
}

/* --------------------------------------------------------------------------
   Rep targets
   Both tables are keyed by intensity in 2.5-point steps from 50% to 100%.

   LAST_SET_REPS is Quick Setup row 46 verbatim - the number of reps the final
   set to failure is expected to produce.

   NORMAL_SET_REPS is Quick Setup row 32, which is "=mround(lastSet*0.8, 1)"
   for every column except the 67.5% column, where the workbook hard-codes 11
   (the formula would have produced 10). The table is written out literally so
   the app matches the spreadsheet cell for cell instead of re-deriving it.
   -------------------------------------------------------------------------- */
const LAST_SET_REPS = {
  0.500: 25, 0.525: 23, 0.550: 21, 0.575: 19, 0.600: 18, 0.625: 16,
  0.650: 15, 0.675: 13, 0.700: 12, 0.725: 11, 0.750: 10, 0.775: 9,
  0.800: 8, 0.825: 6, 0.850: 5, 0.875: 4, 0.900: 3, 0.925: 2,
  0.950: 2, 0.975: 1, 1.000: 1
};

const NORMAL_SET_REPS = {
  0.500: 20, 0.525: 18, 0.550: 17, 0.575: 15, 0.600: 14, 0.625: 13,
  0.650: 12, 0.675: 11, 0.700: 10, 0.725: 9, 0.750: 8, 0.775: 7,
  0.800: 6, 0.825: 5, 0.850: 4, 0.875: 3, 0.900: 2, 0.925: 2,
  0.950: 2, 0.975: 1, 1.000: 1
};

function lookupRepTable(table, intensity) {
  const key = Math.round(intensity * 1000) / 1000;
  if (key in table) return table[key];
  // Intensity outside the tabulated range (only reachable if a user edits
  // intensities): fall back to the nearest tabulated column.
  const keys = Object.keys(table).map(Number);
  let nearest = keys[0];
  for (const k of keys) {
    if (Math.abs(k - key) < Math.abs(nearest - key)) nearest = k;
  }
  return table[nearest];
}

const normalSetReps = (intensity) => lookupRepTable(NORMAL_SET_REPS, intensity);
const lastSetReps = (intensity) => lookupRepTable(LAST_SET_REPS, intensity);

/* --------------------------------------------------------------------------
   Training-max autoregulation
   Quick Setup I6:P15. The delta is (reps achieved on the final set) minus
   (rep out target). The resulting percentage is applied to the training max,
   which is what next week's working weight is computed from.
   -------------------------------------------------------------------------- */
const TM_ADJUSTMENTS = [
  { label: 'Below target by 2+ reps', test: (d) => d <= -2, factor: -0.05 },
  { label: 'Below target by 1 rep', test: (d) => d === -1, factor: -0.02 },
  { label: 'Hit rep target', test: (d) => d === 0, factor: 0.0 },
  { label: 'Beat by 1 rep', test: (d) => d === 1, factor: 0.005 },
  { label: 'Beat by 2 reps', test: (d) => d === 2, factor: 0.01 },
  { label: 'Beat by 3 reps', test: (d) => d === 3, factor: 0.015 },
  { label: 'Beat by 4 reps', test: (d) => d === 4, factor: 0.02 },
  { label: 'Beat by 5+ reps', test: (d) => d >= 5, factor: 0.03 }
];

/**
 * Training-max multiplier for a given rep-out result.
 * @param {number} repsAchieved Reps completed on the final set.
 * @param {number} repTarget The rep out target for that set.
 * @returns {{factor:number,label:string,delta:number}}
 */
function trainingMaxAdjustment(repsAchieved, repTarget) {
  const delta = repsAchieved - repTarget;
  const row = TM_ADJUSTMENTS.find((r) => r.test(delta)) || TM_ADJUSTMENTS[2];
  return { factor: row.factor, label: row.label, delta };
}

/* --------------------------------------------------------------------------
   Lift catalogue
   Four "main" lifts run at the higher intensity; the six auxiliaries run 5
   points lower. Slot names come from Quick Setup B11:B16.
   -------------------------------------------------------------------------- */
const MAIN_SLOTS = [
  { id: 'squat', slot: 'Main 1', defaultName: 'Squat' },
  { id: 'bench', slot: 'Main 2', defaultName: 'Bench Press' },
  { id: 'deadlift', slot: 'Main 3', defaultName: 'Block Pulls' },
  { id: 'ohp', slot: 'Main 4', defaultName: 'OHP' }
];

const AUX_SLOTS = [
  { id: 'squatAux1', slot: 'Squat auxiliary 1', defaultName: 'Leg Press' },
  { id: 'squatAux2', slot: 'Squat auxiliary 2', defaultName: 'Hack Squat' },
  { id: 'benchAux1', slot: 'Bench auxiliary 1', defaultName: 'Incline Press' },
  { id: 'benchAux2', slot: 'Bench auxiliary 2', defaultName: 'DB Bench' },
  { id: 'deadliftAux', slot: 'Deadlift auxiliary', defaultName: 'Romanian Deadlift' },
  { id: 'ohpAux', slot: 'OHP auxiliary', defaultName: 'DB OHP' }
];

const ALL_SLOTS = [...MAIN_SLOTS, ...AUX_SLOTS];
const MAIN_IDS = new Set(MAIN_SLOTS.map((s) => s.id));
const isMainLift = (liftId) => MAIN_IDS.has(liftId);

/* Upper-back dropdown options, Quick Setup B19:B26. */
const UPPER_BACK_OPTIONS = [
  'Barbell rows', 'DB rows', 'Chest supported rows', 'T-bar rows',
  'Pull-ups', 'Chin-ups', 'Neutral grip pull-ups', 'Pull-downs'
];

/*
 * Exercises the workbook offers for each slot: the Quick Setup dropdowns
 * (data validation lists). Main lifts have no dropdown; the instructions say
 * to swap in another variation of the same core lift, so a main slot takes
 * its pattern's auxiliary list. Good Morning sits in SBS's squat list and
 * Incline Press in both the bench and OHP lists: the slot, not the name,
 * decides the pattern.
 */
const SQUAT_ALTS = [ // Quick Setup C11:C12 dropdown
  'Front Squat', 'Paused Squat', 'High Bar Squat', 'Beltless Squat', 'Wider Stance Squat',
  'Narrower Stance Squat', 'Box Squat', 'Pin Squat', 'Half Squat', 'Good Morning',
  'Squat With Slow Eccentric', 'Leg Press', 'Hack Squat', 'Bulgarian Split Squat', 'Lunges'
];
const BENCH_ALTS = [ // Quick Setup C13:C14 dropdown
  'Close Grip Bench', 'Long Pause Bench', 'Spoto Press', 'Incline Press', 'Wider Grip Bench',
  'Board Press', 'Pin Press', 'Slingshot Bench', 'Bench With Feet Up', 'Bench With Slow Eccentric', 'DB Bench'
];
const DEADLIFT_ALTS = [ // Quick Setup C15 dropdown
  'Sumo Deadlift', 'Conventional Deadlift', 'Block Pull', 'Rack Pull', 'Deficit Deadlift',
  'Romanian Deadlift', 'Stiff Leg Deadlift', 'Snatch Grip Deadlift', 'Trap Bar Deadlift'
];
const OHP_ALTS = [ // Quick Setup C16 dropdown
  'Push Press', 'Behind The Neck OHP', 'Seated OHP', 'Incline Press', 'DB OHP'
];
const ALTERNATIVES = {
  squat: ['Squat', ...SQUAT_ALTS], squatAux1: SQUAT_ALTS, squatAux2: SQUAT_ALTS,
  bench: ['Bench Press', ...BENCH_ALTS], benchAux1: BENCH_ALTS, benchAux2: BENCH_ALTS,
  deadlift: ['Deadlift', 'Block Pulls', ...DEADLIFT_ALTS], deadliftAux: DEADLIFT_ALTS,
  ohp: ['OHP', ...OHP_ALTS], ohpAux: OHP_ALTS
};

/* Accessory rows per day: 3x!A12:A14 (and the same three under each day).
   The instructions call these the default and say to add rows only by choice. */
const ACCESSORY_SLOTS_PER_DAY = 3;

/* --------------------------------------------------------------------------
   Day templates, transcribed from the 2x-6x sheets of the workbook.
   -------------------------------------------------------------------------- */
const SPLITS = {
  '2x': [
    { name: 'Day 1', lifts: ['squat', 'bench', 'deadliftAux', 'ohpAux'] },
    { name: 'Day 2', lifts: ['deadlift', 'ohp', 'squatAux1', 'benchAux1'] }
  ],
  '3x': [
    { name: 'Day 1', lifts: ['squat', 'deadliftAux', 'benchAux2'] },
    { name: 'Day 2', lifts: ['bench', 'ohp', 'squatAux1'] },
    { name: 'Day 3', lifts: ['deadlift', 'benchAux1', 'squatAux2', 'ohpAux'] }
  ],
  '4x': [
    { name: 'Day 1', lifts: ['squat', 'benchAux2', 'deadliftAux'] },
    { name: 'Day 2', lifts: ['bench', 'squatAux1', 'ohpAux'] },
    { name: 'Day 3', lifts: ['deadlift', 'benchAux1'] },
    { name: 'Day 4', lifts: ['ohp', 'squatAux2'] }
  ],
  '5x': [
    { name: 'Day 1', lifts: ['squat', 'ohpAux'] },
    { name: 'Day 2', lifts: ['bench', 'squatAux1'] },
    { name: 'Day 3', lifts: ['deadlift', 'benchAux1'] },
    { name: 'Day 4', lifts: ['ohp', 'squatAux2'] },
    { name: 'Day 5', lifts: ['benchAux2', 'deadliftAux'] }
  ],
  '6x': [
    { name: 'Day 1', lifts: ['squat', 'benchAux1'] },
    { name: 'Day 2', lifts: ['ohpAux', 'deadliftAux'] },
    { name: 'Day 3', lifts: ['bench', 'squatAux1'] },
    { name: 'Day 4', lifts: ['benchAux2', 'squatAux2'] },
    { name: 'Day 5', lifts: ['deadlift'] },
    { name: 'Day 6', lifts: ['ohp'] }
  ]
};

/* --------------------------------------------------------------------------
   1RM estimation (for the setup screen only)
   Epley, which the SBS material treats as adequate for seeding a training
   max. The workbook itself only ever asks for a number and then autoregulates
   it, so precision here does not matter much - SBS advises estimating low.
   -------------------------------------------------------------------------- */
function estimateOneRepMax(weight, reps) {
  if (!weight || !reps || reps < 1) return 0;
  if (reps === 1) return weight;
  return weight * (1 + reps / 30);
}

/* --------------------------------------------------------------------------
   Prescription
   -------------------------------------------------------------------------- */

/**
 * Build the set-by-set prescription for one lift in one session.
 *
 * On a normal week this is (sets - 1) fixed-rep sets plus one set taken to
 * failure with a rep out target. On a deload week the workbook drops the
 * failure set and the training max does not move, so every set is a normal
 * set ("just do 4 sets with the listed weights and move on").
 *
 * @param {object} opts
 * @param {number} opts.trainingMax Current training max for the lift.
 * @param {number} opts.week 1-based week.
 * @param {boolean} opts.isAux Auxiliary lift?
 * @param {number} opts.sets Set count (workbook default 4).
 * @param {number} opts.rounding Weight increment.
 * @param {number|null} opts.lastSetRir If set, the final set stops this many
 *        reps short of failure instead of going to failure. This is the
 *        on-ramp for a detrained lifter; at null the set goes to failure
 *        exactly as the workbook prescribes.
 */
function prescribe(opts) {
  const {
    trainingMax, week, isAux, sets = 4, rounding = 2.5, lastSetRir = null
  } = opts;

  const intensity = intensityForWeek(week, isAux);
  const weight = mround(trainingMax * intensity, rounding);
  const deload = isDeloadWeek(week);
  const normalReps = normalSetReps(intensity);
  const repOutTarget = deload ? null : lastSetReps(intensity);

  const setList = [];
  const normalCount = deload ? sets : sets - 1;
  for (let i = 0; i < normalCount; i++) {
    setList.push({
      index: i + 1, kind: 'normal', weight, targetReps: normalReps
    });
  }
  if (!deload) {
    // When the set is capped short of failure, the number to chase is the
    // failure target minus the cap: stopping 2 short and hitting target-2 is
    // performing exactly to target, so the training max holds steady.
    const effective = lastSetRir
      ? Math.max(1, repOutTarget - lastSetRir)
      : repOutTarget;
    setList.push({
      index: sets,
      kind: 'repout',
      weight,
      targetReps: effective,
      failureTarget: repOutTarget,
      cappedAtRir: lastSetRir
    });
  }

  return {
    intensity, weight, deload, normalReps, repOutTarget, sets: setList
  };
}

/**
 * Advance a lift's training max using the logged final set.
 * Returns the unchanged training max on deload weeks and when the rep-out set
 * was not logged, matching the workbook's "if(F5<>\"\", ..., B4)" guard.
 */
function nextTrainingMax(opts) {
  const {
    trainingMax, week, repsAchieved, repOutTarget, rounding = 2.5
  } = opts;

  if (isDeloadWeek(week) || repsAchieved == null || repOutTarget == null) {
    return { trainingMax, factor: 0, label: 'No change', delta: null };
  }
  const adj = trainingMaxAdjustment(repsAchieved, repOutTarget);
  // The workbook keeps the training max unrounded and rounds only the working
  // weight, so no mround here.
  return {
    trainingMax: trainingMax * (1 + adj.factor),
    factor: adj.factor,
    label: adj.label,
    delta: adj.delta
  };
}

/** Training max implied by a heavy single at RPE 8 (Quick Setup E5:E16). */
function trainingMaxFromSingleAt8(single, singleAt8Pct = 0.9) {
  if (!single || !singleAt8Pct) return null;
  return single / singleAt8Pct;
}

/* --------------------------------------------------------------------------
   Barbell plate maths - a logging convenience, not part of SBS.
   -------------------------------------------------------------------------- */
function platesFor(totalWeight, barWeight, available) {
  let perSide = (totalWeight - barWeight) / 2;
  if (perSide < 0) return { ok: false, plates: [], leftover: totalWeight };
  const plates = [];
  for (const plate of [...available].sort((a, b) => b - a)) {
    while (perSide >= plate - 1e-9) {
      plates.push(plate);
      perSide -= plate;
    }
  }
  return { ok: perSide < 1e-9, plates, leftover: Math.round(perSide * 100) / 100 };
}

/* --------------------------------------------------------------------------
   Self-check against known cells of the workbook.
   Runs in a few microseconds; logs to console only when something drifts.
   -------------------------------------------------------------------------- */
function selfTest() {
  const failures = [];
  const expect = (label, got, want) => {
    if (Math.abs(got - want) > 1e-9) failures.push(`${label}: got ${got}, want ${want}`);
  };

  // Slot dropdowns, Quick Setup C11:C16, and the default picks C11:C16.
  expect('Squat aux list length (C11)', SQUAT_ALTS.length, 15);
  expect('Bench aux list length (C13)', BENCH_ALTS.length, 11);
  expect('Deadlift aux list length (C15)', DEADLIFT_ALTS.length, 9);
  expect('OHP aux list length (C16)', OHP_ALTS.length, 5);
  for (const s of ALL_SLOTS) {
    expect(`${s.id} default is in its list`, ALTERNATIVES[s.id].includes(s.defaultName) ? 1 : 0, 1);
  }
  expect('Accessory rows per day (3x A12:A14)', ACCESSORY_SLOTS_PER_DAY, 3);

  // Week-1 working weights from the 3x sheet (column B), rounding 2.5.
  expect('W1 Squat (TM 490 @ 70%)', mround(490 * intensityForWeek(1, false), 2.5), 342.5);
  expect('W1 Bench (TM 325 @ 70%)', mround(325 * intensityForWeek(1, false), 2.5), 227.5);
  expect('W1 Block Pulls (TM 525 @ 70%)', mround(525 * intensityForWeek(1, false), 2.5), 367.5);
  expect('W1 OHP (TM 200 @ 70%)', mround(200 * intensityForWeek(1, false), 2.5), 140);
  expect('W1 RDL (TM 500 @ 65%)', mround(500 * intensityForWeek(1, true), 2.5), 325);
  expect('W1 DB Bench (TM 280 @ 65%)', mround(280 * intensityForWeek(1, true), 2.5), 182.5);
  expect('W1 Leg Press (TM 420 @ 65%)', mround(420 * intensityForWeek(1, true), 2.5), 272.5);
  expect('W1 Incline (TM 310 @ 65%)', mround(310 * intensityForWeek(1, true), 2.5), 202.5);
  expect('W1 Hack Squat (TM 460 @ 65%)', mround(460 * intensityForWeek(1, true), 2.5), 300);
  expect('W1 DB OHP (TM 245 @ 65%)', mround(245 * intensityForWeek(1, true), 2.5), 160);

  // Week-2 and week-3 columns (I and P) of the 3x sheet.
  expect('W2 Squat', mround(490 * intensityForWeek(2, false), 2.5), 355);
  expect('W3 Squat', mround(490 * intensityForWeek(3, false), 2.5), 367.5);
  expect('W2 Incline', mround(310 * intensityForWeek(2, true), 2.5), 210);
  expect('W3 DB OHP', mround(245 * intensityForWeek(3, true), 2.5), 172.5);
  expect('W2 Leg Press', mround(420 * intensityForWeek(2, true), 2.5), 282.5);

  // Intensity schedule, Quick Setup row 60.
  const wantIntensity = {
    1: 0.700, 2: 0.725, 3: 0.750, 4: 0.725, 5: 0.750, 6: 0.775, 7: 0.600,
    8: 0.725, 9: 0.750, 10: 0.775, 11: 0.750, 12: 0.775, 13: 0.800, 14: 0.600,
    15: 0.750, 16: 0.775, 17: 0.800, 18: 0.775, 19: 0.800, 20: 0.825, 21: 0.600
  };
  for (const [week, want] of Object.entries(wantIntensity)) {
    expect(`intensity w${week}`, intensityForWeek(Number(week), false), want);
  }

  // Rep targets, Setup!C3:D3 and C9:D9.
  expect('normal reps @70%', normalSetReps(0.70), 10);
  expect('rep out @70%', lastSetReps(0.70), 12);
  expect('normal reps @65%', normalSetReps(0.65), 12);
  expect('rep out @65%', lastSetReps(0.65), 15);
  expect('normal reps @72.5%', normalSetReps(0.725), 9);
  expect('rep out @72.5%', lastSetReps(0.725), 11);
  expect('normal reps @67.5% (hard-coded 11)', normalSetReps(0.675), 11);
  expect('rep out @67.5%', lastSetReps(0.675), 13);

  // Autoregulation table.
  expect('adj -3 reps', trainingMaxAdjustment(9, 12).factor, -0.05);
  expect('adj -1 rep', trainingMaxAdjustment(11, 12).factor, -0.02);
  expect('adj on target', trainingMaxAdjustment(12, 12).factor, 0);
  expect('adj +2 reps', trainingMaxAdjustment(14, 12).factor, 0.01);
  expect('adj +7 reps', trainingMaxAdjustment(19, 12).factor, 0.03);

  // Single @8 -> training max, from the instructions' worked example
  // ("you hit 460 ... your new training max would be 511").
  expect('single @8 of 460', Math.round(trainingMaxFromSingleAt8(460, 0.9)), 511);

  if (failures.length) {
    console.error('[SBS engine] self-test failures:\n' + failures.join('\n'));
  }
  return failures;
}

const SBSEngine = {
  mround,
  intensityForWeek,
  isDeloadWeek,
  normalSetReps,
  lastSetReps,
  trainingMaxAdjustment,
  nextTrainingMax,
  trainingMaxFromSingleAt8,
  estimateOneRepMax,
  prescribe,
  platesFor,
  selfTest,
  MAIN_SLOTS,
  AUX_SLOTS,
  ALL_SLOTS,
  isMainLift,
  UPPER_BACK_OPTIONS,
  ALTERNATIVES,
  ACCESSORY_SLOTS_PER_DAY,
  SPLITS,
  TM_ADJUSTMENTS,
  TOTAL_WEEKS,
  BLOCK_WEEKS
};

if (typeof window !== 'undefined') window.SBSEngine = SBSEngine;
if (typeof module !== 'undefined' && module.exports) module.exports = SBSEngine;
