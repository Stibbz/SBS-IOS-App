/* ============================================================================
   SBS programs - calculation engine
   ----------------------------------------------------------------------------
   A faithful port of the Stronger By Science (Greg Nuckols) program workbooks:
   "SBS Hypertrophy Template.xlsx", "SBS Strength Program reps to
   failure.xlsx" and "SBS Strength Program last set RIR.xlsx", "SBS Strength Program.xlsx" and
   "SBS Linear Progression.xlsx" and "SBS Novice hypertrophy program.xlsx", each in PROGRAMS below, plus the LF day sheets. Every
   table and coefficient was read out of the workbooks rather than
   reconstructed from memory. Cell references (the same layout in each file):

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
   Programs
   Each SBS program is its own workbook with its own tables. A program here
   carries those tables, each with the cell it was read from. The workbooks
   share their layout, so the cell references are the same in each file:

     Quick Setup!C60:W60   weekly intensity, main lifts (weeks 1-21)
     Quick Setup!C64:W64   weekly intensity, auxiliaries
     Quick Setup!C32:W32   normal-set reps, by intensity (C31:W31 = 50%..100%)
     Quick Setup!C46:W46   last-set rep target, by intensity (C45:W45)
     Quick Setup!H6:H15    sets per lift
     Quick Setup!C5:C16    default exercise in each slot

   All 21-week programs deload in weeks 7, 14 and 21.
   -------------------------------------------------------------------------- */
const BLOCK_WEEKS = 7;
const TOTAL_WEEKS = 21;
const REP_TABLE_INTENSITIES = [
  0.500, 0.525, 0.550, 0.575, 0.600, 0.625, 0.650, 0.675, 0.700, 0.725, 0.750,
  0.775, 0.800, 0.825, 0.850, 0.875, 0.900, 0.925, 0.950, 0.975, 1.000
];
const repTable = (reps) => Object.fromEntries(REP_TABLE_INTENSITIES.map((k, i) => [k, reps[i]]));

const PROGRAMS = {
  /* "SBS Hypertrophy Template.xlsx" (and its LF twin, identical but for the
     day sheets). Auxiliaries run 5 points lower: C64 is "=C60-0.05".
     Normal-set reps C32:W32 are "=mround(lastSet*0.8,1)" except J32 (67.5%),
     hard-coded 11 where the formula gives 10. Written out literally. */
  hypertrophy: {
    id: 'hypertrophy',
    style: 'repout', // sets, then one set to failure against a rep target
    sets: 4, // H6:H15
    mainIntensity: [0.700, 0.725, 0.750, 0.725, 0.750, 0.775, 0.600, 0.725, 0.750, 0.775, 0.750, 0.775, 0.800, 0.600, 0.750, 0.775, 0.800, 0.775, 0.800, 0.825, 0.600],
    auxIntensity: [0.650, 0.675, 0.700, 0.675, 0.700, 0.725, 0.550, 0.675, 0.700, 0.725, 0.700, 0.725, 0.750, 0.550, 0.700, 0.725, 0.750, 0.725, 0.750, 0.775, 0.550],
    normalReps: repTable([20, 18, 17, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 2, 2, 1, 1]),
    lastReps: repTable([25, 23, 21, 19, 18, 16, 15, 13, 12, 11, 10, 9, 8, 6, 5, 4, 3, 2, 2, 1, 1]),
    defaults: {
      squat: 'Squat', bench: 'Bench Press', deadlift: 'Block Pulls', ohp: 'OHP',
      squatAux1: 'Leg Press', squatAux2: 'Hack Squat', benchAux1: 'Incline Press',
      benchAux2: 'DB Bench', deadliftAux: 'Romanian Deadlift', ohpAux: 'DB OHP'
    }
  },
  /* "SBS Strength Program reps to failure.xlsx" (and LF). Auxiliaries run 10
     points lower (LF file: C64 "=C60-0.1"); its deloads drop them to 50%. */
  rtf: {
    id: 'rtf',
    style: 'repout',
    sets: 5, // H6:H15
    mainIntensity: [0.700, 0.750, 0.800, 0.725, 0.775, 0.825, 0.600, 0.750, 0.800, 0.850, 0.775, 0.825, 0.875, 0.600, 0.800, 0.850, 0.900, 0.850, 0.900, 0.950, 0.600],
    auxIntensity: [0.600, 0.650, 0.700, 0.625, 0.675, 0.725, 0.500, 0.650, 0.700, 0.750, 0.675, 0.725, 0.775, 0.500, 0.700, 0.750, 0.800, 0.750, 0.800, 0.850, 0.500],
    normalReps: repTable([8, 8, 8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1]),
    lastReps: repTable([18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 2, 1, 1, 1]),
    defaults: {
      squat: 'Squat', bench: 'Bench Press', deadlift: 'Deadlift', ohp: 'OHP',
      squatAux1: 'Front Squat', squatAux2: 'Paused Squat', benchAux1: 'Close Grip Bench',
      benchAux2: 'Incline Press', deadliftAux: 'Sumo Deadlift', ohpAux: 'Push Press'
    }
  },
  /* "SBS Strength Program last set RIR.xlsx" (and LF). Every set has the same
     reps (C32:W32, "Rep target"); the last one is rated in reps in reserve
     against C46:W46 ("Last set RIR target"). Intensities, sets and default
     lifts are the RTF file's. */
  rir: {
    id: 'rir',
    style: 'lastSetRir',
    sets: 5, // H6:H15
    mainIntensity: [0.700, 0.750, 0.800, 0.725, 0.775, 0.825, 0.600, 0.750, 0.800, 0.850, 0.775, 0.825, 0.875, 0.600, 0.800, 0.850, 0.900, 0.850, 0.900, 0.950, 0.600],
    auxIntensity: [0.600, 0.650, 0.700, 0.625, 0.675, 0.725, 0.500, 0.650, 0.700, 0.750, 0.675, 0.725, 0.775, 0.500, 0.700, 0.750, 0.800, 0.750, 0.800, 0.850, 0.500],
    normalReps: repTable([8, 8, 8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1]),
    rirTargets: repTable([3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 1, 1, 1, 1, 1, 0, 0]),
    defaults: {
      squat: 'Squat', bench: 'Bench Press', deadlift: 'Deadlift', ohp: 'OHP',
      squatAux1: 'Front Squat', squatAux2: 'Paused Squat', benchAux1: 'Close Grip Bench',
      benchAux2: 'Incline Press', deadliftAux: 'Sumo Deadlift', ohpAux: 'Push Press'
    }
  },
  /* "SBS Strength Program.xlsx" (and LF): sets of a fixed rep count until one
     reaches the RIR cutoff. This file's Quick Setup sits two rows lower:
     reps C34:W34 (by intensity C33:W33), RIR cutoffs C48:W48, intensity
     C61:W61 and C65:W65, set range H6:I6, TM change J6:K6. */
  strength: {
    id: 'strength',
    style: 'setsToRir',
    sets: 4, // H6, the lower threshold: the rows shown before "another set"
    setRange: { lower: 4, upper: 6 }, // H6:I6
    increase: 0.02, // J6: more sets than the upper threshold
    decrease: -0.05, // K6: fewer than the lower threshold
    mainIntensity: [0.700, 0.750, 0.800, 0.725, 0.775, 0.825, 0.600, 0.750, 0.800, 0.850, 0.775, 0.825, 0.875, 0.600, 0.800, 0.850, 0.900, 0.850, 0.900, 0.950, 0.600],
    auxIntensity: [0.600, 0.650, 0.700, 0.625, 0.675, 0.725, 0.500, 0.650, 0.700, 0.750, 0.675, 0.725, 0.775, 0.500, 0.700, 0.750, 0.800, 0.750, 0.800, 0.850, 0.500],
    normalReps: repTable([8, 8, 8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1]),
    rirCutoffs: repTable([5, 5, 5, 5, 4, 4, 4, 4, 3, 3, 3, 3, 2, 2, 2, 2, 1, 1, 1, 0, 0]),
    defaults: {
      squat: 'Squat', bench: 'Bench Press', deadlift: 'Deadlift', ohp: 'OHP',
      squatAux1: 'Front Squat', squatAux2: 'Paused Squat', benchAux1: 'Close Grip Bench',
      benchAux2: 'Incline Press', deadliftAux: 'Sumo Deadlift', ohpAux: 'Push Press'
    }
  },
  /* "Novice programs/SBS Linear Progression.xlsx" (and LF). Fixed sets of the
     same reps, last set rated in RIR like the last-set RIR file, but at one
     intensity per slot that never changes (Quick Setup C58:W70, each row
     "=C58" across), no deload weeks, a steeper TM table and three back
     exercises run off their own maxes. This file's Quick Setup sits higher:
     reps C24:W24 by intensity C23:W23, RIR targets C41:W53. */
  lp: {
    id: 'lp',
    style: 'lastSetRir',
    sets: 3, // H6:H18
    deloads: false, // week 7 (3x!AS) is an ordinary week; week 8's TM moves from it
    uniqueNames: false, // C12 "Squat", C14 "Bench Press", C15 "Deadlift": main lifts again, lighter
    upperBackExtras: false, // back work is the three back slots, not a per-day pick
    backSlots: true, // Quick Setup B17:B19
    mainIntensity: Array(21).fill(0.875), // C58:W61
    auxIntensity: Array(21).fill(0.75), // C63:W63, C65:W70
    slotIntensity: { squatAux1: 0.825, benchAux1: 0.825 }, // C62:W62, C64:W64
    normalReps: repTable([20, 18, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 2, 1, 1, 1]), // C24:W24
    rirTargets: repTable(Array(21).fill(0)), // C41:W53, every cell 0
    rirAdjust: [-0.05, -0.02, 0, 0.01, 0.03, 0.05, 0.05, 0.05], // I6:P6
    defaults: { // C5:C8, C11:C19
      squat: 'Squat', bench: 'Bench Press', deadlift: 'Deadlift', ohp: 'Push Press',
      squatAux1: 'Front Squat', squatAux2: 'Squat', benchAux1: 'Close Grip Bench',
      benchAux2: 'Bench Press', deadliftAux: 'Deadlift', ohpAux: 'OHP',
      back1: 'Barbell rows', back2: 'DB rows', back3: 'Pull-downs'
    }
  },
  /* "Novice programs/SBS Novice hypertrophy program.xlsx". No percentages and
     no training max: each exercise starts at a weight you pick ("fill" in
     week 1) and climbs sets, then reps, then load, each time every set is
     completed (the 3x sheet's N4:P4 formulas, below in noviceNext). */
  novice: {
    id: 'novice',
    style: 'novice',
    sets: 3, // Quick Setup I5:I26, starting sets
    deloads: false,
    uniqueNames: false,
    upperBackExtras: false, // rows and pull-downs are four of its 22 exercises
    freeDays: true, // the instructions: move exercises to whichever day suits
    weighted: { startSets: 3, endSets: 5, startReps: 8, endReps: 12, setInc: 1, repInc: 2, weightInc: 0.10 }, // I5:O5 (every row alike)
    bodyweight: { startSets: 3, endSets: 5, repInc: 1 }, // F5:H5
    defaults: {}
  }
};

/* The program the app is running. Every function below takes an optional
   program id and otherwise uses this one. */
let activeProgram = 'hypertrophy';
function setProgram(id) { if (PROGRAMS[id]) activeProgram = id; return activeProgram; }
const programOf = (id) => PROGRAMS[id || activeProgram] || PROGRAMS.hypertrophy;

/* Reps per set on deload weeks: hard-coded 5.0 in the weekly sheets (3x!AS5
   for week 7, CP5 for week 14, and week 21), not the rep table's value. */
const DELOAD_REPS = 5;

function isDeloadWeek(week, programId) {
  if (programOf(programId).deloads === false) return false;
  return week % BLOCK_WEEKS === 0; // weeks 7, 14, 21
}

/**
 * Intensity (fraction of training max) for a given week.
 * @param {number} week 1-based week number.
 * @param {boolean} isAuxiliary Auxiliaries have their own row.
 * @param {string} [programId]
 * @param {string} [liftId] For programs that set an intensity per slot.
 */
function intensityForWeek(week, isAuxiliary, programId, liftId) {
  const p = programOf(programId);
  if (p.slotIntensity && liftId in p.slotIntensity) return p.slotIntensity[liftId];
  const row = isAuxiliary ? p.auxIntensity : p.mainIntensity;
  const i = Math.min(Math.max(1, week), TOTAL_WEEKS) - 1;
  // Guard against float drift so the rep-target lookup keys match exactly.
  return Math.round(row[i] * 1000) / 1000;
}

function lookupRepTable(table, intensity) {
  const key = Math.round(intensity * 1000) / 1000;
  if (key in table) return table[key];
  // Intensity outside the tabulated range: fall back to the nearest column.
  const keys = Object.keys(table).map(Number);
  let nearest = keys[0];
  for (const k of keys) {
    if (Math.abs(k - key) < Math.abs(nearest - key)) nearest = k;
  }
  return table[nearest];
}

const normalSetReps = (intensity, programId) => lookupRepTable(programOf(programId).normalReps, intensity);
const lastSetReps = (intensity, programId) => {
  const p = programOf(programId);
  return p.lastReps ? lookupRepTable(p.lastReps, intensity) : null;
};
const rirCutoff = (intensity, programId) => {
  const p = programOf(programId);
  return p.rirCutoffs ? lookupRepTable(p.rirCutoffs, intensity) : null;
};

/* Sets-to-RIR (3x!I4 in the Strength workbook): more sets than the upper
   threshold raises the max (J6), fewer than the lower lowers it (K6), and
   anything in the range holds it. */
function setsToRirAdjustment(setsCompleted, programId) {
  const p = programOf(programId);
  if (setsCompleted > p.setRange.upper) return { factor: p.increase, label: `More than ${p.setRange.upper} sets` };
  if (setsCompleted < p.setRange.lower) return { factor: p.decrease, label: `Fewer than ${p.setRange.lower} sets` };
  return { factor: 0, label: `${p.setRange.lower}–${p.setRange.upper} sets, in range` };
}

const lastSetRirTarget = (intensity, programId) => {
  const p = programOf(programId);
  return p.rirTargets ? lookupRepTable(p.rirTargets, intensity) : null;
};

/* --------------------------------------------------------------------------
   Last-set RIR autoregulation
   The weekly sheets' TM cell (3x!J4 in the last-set RIR workbook), in order:
     sets completed 2+ short of the goal        -> I6 (-5%)
     1 set short, or last-set RIR below target  -> J6 (-2%)
     RIR on target                              -> K6 (0)
     1, 2, 3, 4 above target                    -> L6:O6 (+0.5% .. +2%)
     5+ above                                   -> P6 (+3%)
   Labels are Quick Setup I5:P5. The Linear Progression file has the same
   formula with its own, steeper I6:P6 (program.rirAdjust).
   -------------------------------------------------------------------------- */
const RIR_ADJUST = [-0.05, -0.02, 0, 0.005, 0.01, 0.015, 0.02, 0.03]; // last set RIR file, I6:P6
function lastSetRirAdjustment({ setsCompleted, setGoal, rir, rirTarget, program }) {
  const t = programOf(program).rirAdjust || RIR_ADJUST;
  const short = setsCompleted - setGoal;
  const out = (factor, label) => ({ factor, label });
  if (short < -1.9) return out(t[0], '2+ fewer sets completed');
  if (short === -1) return out(t[1], '1 fewer set completed');
  if (rir == null || rir < rirTarget) return out(t[1], 'Last set below RIR target');
  const d = rir - rirTarget;
  if (d === 0) return out(t[2], 'Set target completed; last at RIR target');
  if (d > 4.1) return out(t[7], '5 above RIR target');
  return out(t[2 + d], `${d} above RIR target`);
}

/* --------------------------------------------------------------------------
   Novice Hypertrophy progression, the 3x sheet's next-week cells:
     N4 weight: all sets done at the ending sets AND ending reps ->
        the larger of mround(weight * (1 + O5), rounding) and weight + rounding
     O4 sets:   done and below ending sets -> + set increase (M5);
                done at ending sets -> back to starting sets
     P4 reps:   done at ending sets, below ending reps -> + reps increase (N5);
                done at ending sets and reps -> back to starting reps
   Bodyweight rows (A5 "yes") have no weight: sets go +1 up to G5, then back
   to F5 with H5 more reps a set. Anything not completed repeats as it was.
   -------------------------------------------------------------------------- */
function noviceStart(startValue, bodyweight, programId) {
  const p = programOf(programId || 'novice');
  if (bodyweight) return { weight: null, sets: p.bodyweight.startSets, reps: startValue };
  return { weight: startValue, sets: p.weighted.startSets, reps: p.weighted.startReps };
}
function noviceNext(st, success, { bodyweight = false, rounding = 2.5, programId } = {}) {
  if (!success) return { ...st };
  const p = programOf(programId || 'novice');
  if (bodyweight) {
    const b = p.bodyweight;
    if (st.sets < b.endSets) return { ...st, sets: st.sets + 1 };
    return { ...st, sets: b.startSets, reps: st.reps + b.repInc };
  }
  const w = p.weighted;
  if (st.sets < w.endSets) return { ...st, sets: st.sets + w.setInc };
  if (st.reps < w.endReps) return { ...st, sets: w.startSets, reps: st.reps + w.repInc };
  const bumped = mround(st.weight * (1 + w.weightInc), rounding);
  return { weight: bumped > st.weight + rounding ? bumped : st.weight + rounding, sets: w.startSets, reps: w.startReps };
}

/**
 * What a logged Novice week says about the weight, before noviceNext moves it.
 *
 * The workbook has one starting weight you type in and assumes you lift what
 * it lists. In the gym the weight is sometimes changed for the whole exercise:
 * then that is the weight the week was done at, and the next week goes on from
 * it, as if it had been typed into the sheet. Sets on both sides of the plan
 * don't move it, and a set lighter than the week's weight doesn't complete it.
 * @param {{weight:?number, sets:number, reps:number}} st The week as planned.
 * @param {?number} planned The weight shown (st.weight on that machine); null for bodyweight.
 * @param {Array} sets The logged sets, in order.
 * @returns {{weight:?number, success:boolean}}
 */
function noviceWeek(st, planned, sets) {
  const done = (sets || []).slice(0, st.sets).filter((x) => x && x.done);
  const hit = (x) => Number(x.reps) >= st.reps;
  if (planned == null) return { weight: null, success: done.filter(hit).length >= st.sets };
  const kg = (x) => (x.weight == null ? planned : Number(x.weight));
  const all = done.map(kg);
  const lo = Math.min(...all), hi = Math.max(...all);
  // One set on its own says little; two or more at another weight is a choice.
  const at = all.length < 2 ? planned : lo > planned + 0.001 ? lo : hi < planned - 0.001 && hi > 0 ? hi : planned;
  return { weight: at === planned ? st.weight : at, success: done.filter((x) => hit(x) && kg(x) >= at - 0.001).length >= st.sets };
}

/** The program's TM table as rows of { label, factor } (Quick Setup I5:P6, or H6:K6 for sets to RIR). */
function tmResponseTable(programId) {
  const p = programOf(programId);
  if (p.style === 'setsToRir') {
    return [
      { label: `More than ${p.setRange.upper} sets`, factor: p.increase },
      { label: `${p.setRange.lower}–${p.setRange.upper} sets`, factor: 0 },
      { label: `Fewer than ${p.setRange.lower} sets`, factor: p.decrease }
    ];
  }
  if (p.style === 'novice') return [];
  if (p.style === 'lastSetRir') {
    const t = p.rirAdjust || RIR_ADJUST;
    return ['2+ fewer sets completed', '1 fewer set, or last set below RIR target', 'All sets, last at RIR target',
      '1 above RIR target', '2 above RIR target', '3 above RIR target', '4 above RIR target', '5+ above RIR target']
      .map((label, i) => ({ label, factor: t[i] }));
  }
  return TM_ADJUSTMENTS.map(({ label, factor }) => ({ label, factor }));
}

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

/* Linear Progression's back exercises (Quick Setup B17:C19): lifts with their
   own max, run at the auxiliary intensity. Other programs have none. */
const BACK_SLOTS = [
  { id: 'back1', slot: 'Back exercise 1', defaultName: 'Barbell rows' },
  { id: 'back2', slot: 'Back exercise 2', defaultName: 'DB rows' },
  { id: 'back3', slot: 'Back exercise 3', defaultName: 'Pull-downs' }
];
const LP_SLOTS = [...ALL_SLOTS, ...BACK_SLOTS];

/* Novice Hypertrophy's 22 exercises, Quick Setup C5:C26, with the pattern
   each row is labelled with in D5:D26. Every one is run off its own working
   weight; there are no main lifts and no training maxes. */
const NOVICE_SLOTS = [
  { id: 'nPec1', slot: 'Pec press 1', group: 'Pressing', defaultName: 'Dumbbell bench press' },
  { id: 'nPec2', slot: 'Pec press 2', group: 'Pressing', defaultName: 'Dumbbell incline press' },
  { id: 'nDelt1', slot: 'Shoulder press 1', group: 'Pressing', defaultName: 'Seated dumbbell shoulder press' },
  { id: 'nDelt2', slot: 'Shoulder press 2', group: 'Pressing', defaultName: 'Machine shoulder press' },
  { id: 'nRow1', slot: 'Row 1', group: 'Pulling', defaultName: 'T-bar row' },
  { id: 'nRow2', slot: 'Row 2', group: 'Pulling', defaultName: 'Seated cable row' },
  { id: 'nPull1', slot: 'Vertical pull 1', group: 'Pulling', defaultName: 'Neutral grip pull-up' },
  { id: 'nPull2', slot: 'Vertical pull 2', group: 'Pulling', defaultName: 'Reverse grip pull-down' },
  { id: 'nHip1', slot: 'Hip hinge 1', group: 'Legs', defaultName: 'Romanian deadlift' },
  { id: 'nHip2', slot: 'Hip hinge 2', group: 'Legs', defaultName: 'Glute-ham raise' },
  { id: 'nKnee1', slot: 'Squat 1', group: 'Legs', defaultName: 'Barbell squat' },
  { id: 'nKnee2', slot: 'Squat 2', group: 'Legs', defaultName: 'Leg press' },
  { id: 'nHam', slot: 'Hamstring accessory', group: 'Legs', defaultName: 'Seated hamstrings curl' },
  { id: 'nQuad', slot: 'Quad accessory', group: 'Legs', defaultName: 'Split squats' },
  { id: 'nCalf1', slot: 'Calves 1', group: 'Calves', defaultName: 'Leg press calf raises' },
  { id: 'nCalf2', slot: 'Calves 2', group: 'Calves', defaultName: 'Seated calf raises' },
  { id: 'nVan1', slot: 'Vanity lift 1', group: 'Vanity lifts', defaultName: 'Preacher curls' },
  { id: 'nVan2', slot: 'Vanity lift 2', group: 'Vanity lifts', defaultName: 'Skullcrushers' },
  { id: 'nVan3', slot: 'Vanity lift 3', group: 'Vanity lifts', defaultName: 'Dumbbell rear delt raises' },
  { id: 'nVan4', slot: 'Vanity lift 4', group: 'Vanity lifts', defaultName: 'Trap bar shrugs' },
  { id: 'nVan5', slot: 'Vanity lift 5', group: 'Vanity lifts', defaultName: 'Dumbbell flyes' },
  { id: 'nVan6', slot: 'Vanity lift 6', group: 'Vanity lifts', defaultName: 'Dumbbell side delt raises' }
];
/** Slots the workbook marks bodyweight by default (Quick Setup A5:A26: only A11). */
const NOVICE_BODYWEIGHT = new Set(['nPull1']);

/** Every slot the app may hold a lift for, across all programs. */
const EVERY_SLOT = [...LP_SLOTS, ...NOVICE_SLOTS];
/** The slots of one program, in its Quick Setup order. */
const allSlots = (programId) => {
  const p = programOf(programId);
  return p.style === 'novice' ? NOVICE_SLOTS : p.backSlots ? LP_SLOTS : ALL_SLOTS;
};
const auxSlots = (programId) => allSlots(programId).filter((s) => !MAIN_IDS.has(s.id));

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
const SQUAT_ALTS = [ // Quick Setup C11:C12 dropdown (Hypertrophy workbook)
  'Front Squat', 'Paused Squat', 'High Bar Squat', 'Beltless Squat', 'Wider Stance Squat',
  'Narrower Stance Squat', 'Box Squat', 'Pin Squat', 'Half Squat', 'Good Morning',
  'Squat With Slow Eccentric', 'Leg Press', 'Hack Squat', 'Bulgarian Split Squat', 'Lunges'
];
// The strength workbooks' C11:C12 dropdown stops at Leg Press.
const STRENGTH_SQUAT_ALTS = SQUAT_ALTS.slice(0, SQUAT_ALTS.indexOf('Leg Press') + 1);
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
const alternativesWith = (squatAlts) => ({
  squat: ['Squat', ...squatAlts], squatAux1: squatAlts, squatAux2: squatAlts,
  bench: ['Bench Press', ...BENCH_ALTS], benchAux1: BENCH_ALTS, benchAux2: BENCH_ALTS,
  deadlift: ['Deadlift', 'Block Pulls', ...DEADLIFT_ALTS], deadliftAux: DEADLIFT_ALTS,
  ohp: ['OHP', ...OHP_ALTS], ohpAux: OHP_ALTS
});
/* Linear Progression's dropdowns (its Quick Setup C11:C19) add the main lift
   itself to each auxiliary list, and the back slots take the B78:B85 list,
   the same eight as UPPER_BACK_OPTIONS. */
const LP_ALTS = (() => {
  const a = alternativesWith([...STRENGTH_SQUAT_ALTS, 'Squat']);
  const benchAux = [...BENCH_ALTS, 'Bench Press'];
  const deadAux = [...DEADLIFT_ALTS.slice(0, -1), 'Deadlift', 'Trap Bar Deadlift']; // C15
  const ohpAux = [...OHP_ALTS, 'OHP'];
  return {
    ...a, squat: ['Squat', ...STRENGTH_SQUAT_ALTS], benchAux1: benchAux, benchAux2: benchAux,
    deadliftAux: deadAux, ohpAux, ohp: ['Push Press', 'OHP', ...OHP_ALTS.slice(1)],
    back1: UPPER_BACK_OPTIONS, back2: UPPER_BACK_OPTIONS, back3: UPPER_BACK_OPTIONS
  };
})();
/* Novice Hypertrophy's dropdowns, Quick Setup C5:C20 (the workbook writes
   them in lower case; shown here with a capital). The vanity rows C21:C26
   have none, so they take the six defaults plus common single-joint lifts. */
const cap = (n) => n.charAt(0).toUpperCase() + n.slice(1);
const NOVICE_ALTS = (() => {
  const list = (str) => str.split(',').map(cap);
  const pec = list('Bench press,dumbbell bench press,incline press,dumbbell incline press,machine chest press,machine incline press,dips,push-ups'); // C5:C6
  const delt = list('standing shoulder press,standing dumbbell shoulder press,seated shoulder press,seated dumbbell shoulder press,machine shoulder press,barbell push press,dumbbell push press'); // C7:C8
  const row = list('barbell row,one-arm dumbbell row,t-bar row,chest-supported row,chest-supported dumbbell row,seated cable row,machine row'); // C9:C10
  const pull = list('pull-up,chin-up,neutral grip pull-up,pull-down,reverse grip pull-down,neutral grip pull-down,machine pull-down'); // C11:C12
  const hip = list('deadlift,romanian deadlift,stiff-legged deadlift,trap bar deadlift,sumo deadlift,glute-ham raise,good morning'); // C13:C14
  const knee = list('barbell squat,barbell front squat,leg press,machine hack squat,smith machine squat'); // C15:C16
  const vanity = [...NOVICE_SLOTS.filter((x) => x.group === 'Vanity lifts').map((x) => x.defaultName),
    'Cable curls', 'Hammer curls', 'Triceps pushdowns', 'Overhead extensions', 'Lateral raises', 'Cable flyes', 'Face pulls', 'Cable crunches', 'Hanging leg raises'];
  return {
    nPec1: pec, nPec2: pec, nDelt1: delt, nDelt2: delt, nRow1: row, nRow2: row, nPull1: pull, nPull2: pull,
    nHip1: hip, nHip2: hip, nKnee1: knee, nKnee2: knee,
    nHam: list('lying hamstrings curl,seated hamstrings curl,standing hamstrings curl,weighted hip thrust,weighted glute bridge,back raise,single leg RDL'), // C17
    nQuad: list('knee extensions,step-ups,split squats,walking lunges,reverse lunges'), // C18
    nCalf1: list('standing calf raise machine,smith machine calf raises,leg press calf raises,seated calf raises'), // C19
    nCalf2: list('standing calf raise machine,smith machine calf raises (toes elevated),leg press calf raises,seated calf raises'), // C20
    nVan1: vanity, nVan2: vanity, nVan3: vanity, nVan4: vanity, nVan5: vanity, nVan6: vanity
  };
})();
const ALTERNATIVES_BY_PROGRAM = {
  hypertrophy: alternativesWith(SQUAT_ALTS),
  rtf: alternativesWith(STRENGTH_SQUAT_ALTS),
  rir: alternativesWith(STRENGTH_SQUAT_ALTS),
  strength: alternativesWith(STRENGTH_SQUAT_ALTS),
  lp: LP_ALTS,
  novice: NOVICE_ALTS
};
const ALTERNATIVES = ALTERNATIVES_BY_PROGRAM.hypertrophy;
const alternativesFor = (slotId, programId) => (ALTERNATIVES_BY_PROGRAM[programId || activeProgram] || ALTERNATIVES)[slotId] || [];
const defaultNameFor = (slotId, programId) => {
  const p = programOf(programId);
  if (p.style === 'novice') return (NOVICE_SLOTS.find((x) => x.id === slotId) || {}).defaultName;
  return p.defaults[slotId];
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

/* Lower-frequency day templates, from the LF workbooks' 3x/4x/5xa/5xb/6x sheets
 * (identical in the Hypertrophy, RTF and last-set RIR LF files). These group a
 * pattern's lifts together, so they break the full-body planner rules on purpose. */
const LF_SPLITS = {
  'lf3x': [
    { name: 'Day 1', lifts: ['squat',  'deadlift',  'squatAux1'] },
    { name: 'Day 2', lifts: ['bench',  'ohp',  'benchAux1'] },
    { name: 'Day 3', lifts: ['ohpAux',  'squatAux2',  'benchAux2',  'deadliftAux'] }
  ],
  'lf4x': [
    { name: 'Day 1', lifts: ['squat',  'deadliftAux',  'squatAux2'] },
    { name: 'Day 2', lifts: ['bench',  'ohpAux',  'benchAux2'] },
    { name: 'Day 3', lifts: ['deadlift',  'squatAux1'] },
    { name: 'Day 4', lifts: ['ohp',  'benchAux1'] }
  ],
  'lf5xa': [
    { name: 'Day 1', lifts: ['squat',  'squatAux2'] },
    { name: 'Day 2', lifts: ['bench',  'ohpAux',  'benchAux2'] },
    { name: 'Day 3', lifts: ['deadlift'] },
    { name: 'Day 4', lifts: ['ohp',  'benchAux1'] },
    { name: 'Day 5', lifts: ['squatAux1',  'deadliftAux'] }
  ],
  'lf5xb': [
    { name: 'Day 1', lifts: ['squat',  'deadliftAux'] },
    { name: 'Day 2', lifts: ['bench',  'ohpAux'] },
    { name: 'Day 3', lifts: ['deadlift',  'squatAux2'] },
    { name: 'Day 4', lifts: ['ohp',  'benchAux1'] },
    { name: 'Day 5', lifts: ['squatAux1',  'benchAux2'] }
  ],
  'lf6x': [
    { name: 'Day 1', lifts: ['squat',  'squatAux2'] },
    { name: 'Day 2', lifts: ['bench',  'benchAux1'] },
    { name: 'Day 3', lifts: ['deadlift'] },
    { name: 'Day 4', lifts: ['ohp'] },
    { name: 'Day 5', lifts: ['squatAux1',  'deadliftAux'] },
    { name: 'Day 6', lifts: ['benchAux2',  'ohpAux'] }
  ]
};

/* Linear Progression's own day sheets: SBS Linear Progression.xlsx 3x-6x and
 * SBS Linear Progression LF.xlsx 3x/4x/5xa/5xb/6x (their Setup rows 3-17 give
 * each lift's day). The three back exercises sit on separate days. */
const daysOf = (...list) => list.map((lifts, i) => ({ name: `Day ${i + 1}`, lifts }));
const LP_SPLITS = {
  '3x': daysOf(['squat', 'ohp', 'deadliftAux', 'benchAux2', 'back3'], ['bench', 'squatAux1', 'ohpAux', 'back1'], ['deadlift', 'benchAux1', 'squatAux2', 'back2']),
  '4x': daysOf(['squat', 'benchAux2', 'deadliftAux', 'back2'], ['bench', 'squatAux1', 'ohpAux'], ['deadlift', 'benchAux1', 'back3'], ['ohp', 'squatAux2', 'back1']),
  '5x': daysOf(['squat', 'ohpAux', 'back1'], ['bench', 'squatAux1'], ['deadlift', 'benchAux1', 'back3'], ['ohp', 'squatAux2'], ['benchAux2', 'deadliftAux', 'back2']),
  '6x': daysOf(['squat', 'benchAux2'], ['deadliftAux', 'back3'], ['bench', 'squatAux1'], ['deadlift', 'ohpAux', 'back2'], ['squatAux2', 'benchAux1'], ['ohp', 'back1']),
  'lf3x': daysOf(['squat', 'deadlift', 'squatAux1', 'back3'], ['bench', 'ohpAux', 'benchAux1', 'back1'], ['ohp', 'squatAux2', 'benchAux2', 'deadliftAux', 'back2']),
  'lf4x': daysOf(['squat', 'deadliftAux', 'squatAux1', 'back2'], ['bench', 'ohpAux', 'benchAux2'], ['deadlift', 'squatAux2', 'back3'], ['ohp', 'benchAux1', 'back1']),
  'lf5xa': daysOf(['squat', 'squatAux1', 'back1'], ['bench', 'ohpAux', 'benchAux1'], ['deadlift', 'back3'], ['ohp', 'benchAux2'], ['squatAux2', 'deadliftAux', 'back2']),
  'lf5xb': daysOf(['squat', 'deadliftAux', 'back1'], ['bench', 'ohpAux'], ['deadlift', 'squatAux1', 'back3'], ['ohp', 'benchAux2'], ['squatAux2', 'benchAux1', 'back2']),
  'lf6x': daysOf(['squat', 'squatAux1'], ['bench', 'benchAux1', 'back3'], ['deadlift'], ['ohp', 'back2'], ['squatAux2', 'deadliftAux'], ['benchAux2', 'ohpAux', 'back1'])
};
PROGRAMS.lp.splits = LP_SPLITS;

/* Novice Hypertrophy's 3x/4x/5x sheets: each of the 22 exercises once a week. */
PROGRAMS.novice.splits = {
  '3x': daysOf(['nPec1', 'nRow1', 'nDelt2', 'nPull2', 'nPec2', 'nRow2', 'nVan1', 'nVan2'],
    ['nKnee1', 'nHip1', 'nKnee2', 'nHip2', 'nQuad', 'nCalf1', 'nVan3'],
    ['nDelt1', 'nPull1', 'nHam', 'nCalf2', 'nVan4', 'nVan5', 'nVan6']),
  '4x': daysOf(['nPec1', 'nRow1', 'nDelt2', 'nPull2', 'nVan1', 'nVan2'], ['nKnee1', 'nHip2', 'nQuad', 'nCalf1', 'nVan3'],
    ['nDelt1', 'nPull1', 'nPec2', 'nRow2', 'nVan4', 'nVan5'], ['nHip1', 'nKnee2', 'nHam', 'nCalf2', 'nVan6']),
  '5x': daysOf(['nPec1', 'nRow1', 'nDelt2', 'nPull2'], ['nKnee1', 'nHip2', 'nQuad', 'nCalf1'], ['nDelt1', 'nPull1', 'nPec2', 'nRow2'],
    ['nHip1', 'nKnee2', 'nHam', 'nCalf2'], ['nVan1', 'nVan2', 'nVan3', 'nVan4', 'nVan5', 'nVan6'])
};

/* Programs in the app, in the order the picker shows them. ready = its engine
   is in and checked against the workbook. frequencies = its day sheets. */
const FULL_BODY = ['2x', '3x', '4x', '5x', '6x'];
const LF = ['lf3x', 'lf4x', 'lf5xa', 'lf5xb', 'lf6x'];
const PROGRAM_LIST = [
  { id: 'hypertrophy', ready: true, frequencies: [...FULL_BODY, ...LF] },
  { id: 'rtf', ready: true, frequencies: [...FULL_BODY, ...LF] },
  { id: 'rir', ready: true, frequencies: [...FULL_BODY, ...LF] },
  { id: 'strength', ready: true, frequencies: [...FULL_BODY, ...LF] },
  { id: 'lp', ready: true, frequencies: ['3x', '4x', '5x', '6x', ...LF] },
  { id: 'novice', ready: true, frequencies: ['3x', '4x', '5x'] }
];
const isLowFrequency = (key) => String(key).startsWith('lf');
const splitFor = (key, programId) => {
  const own = programOf(programId).splits;
  if (own) return own[key] || own['3x'];
  return SPLITS[key] || LF_SPLITS[key] || SPLITS['3x'];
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
    trainingMax, week, isAux, rounding = 2.5, lastSetRir = null, program, liftId
  } = opts;
  const sets = opts.sets || programOf(program).sets;

  const intensity = intensityForWeek(week, isAux, program, liftId);
  const weight = mround(trainingMax * intensity, rounding);
  const deload = isDeloadWeek(week, program);
  // Deload weeks type the reps in rather than looking them up: every set is
  // 5 reps (3x!AS5, CP5 and the week-21 column hold 5.0 in each workbook).
  const normalReps = deload ? DELOAD_REPS : normalSetReps(intensity, program);
  if (programOf(program).style === 'setsToRir') {
    // Sets of the same reps until one reaches the cutoff; the rows shown are
    // the lower threshold and more are added as they are done.
    const cutoff = deload ? null : rirCutoff(intensity, program);
    const list = [];
    for (let i = 0; i < sets; i++) list.push({ index: i + 1, kind: 'normal', weight, targetReps: normalReps });
    return { intensity, weight, deload, normalReps, repOutTarget: null, rirCutoff: cutoff, setRange: programOf(program).setRange, sets: list };
  }
  if (programOf(program).style === 'lastSetRir') {
    // Every set alike; the last one is rated in reps in reserve (not on deloads).
    const rirTarget = deload ? null : lastSetRirTarget(intensity, program);
    const list = [];
    for (let i = 0; i < sets; i++) {
      const last = !deload && i === sets - 1;
      list.push({ index: i + 1, kind: last ? 'rir' : 'normal', weight, targetReps: normalReps, targetRir: last ? rirTarget : null });
    }
    return { intensity, weight, deload, normalReps, repOutTarget: null, rirTarget, sets: list };
  }
  const repOutTarget = deload ? null : lastSetReps(intensity, program);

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

  if (isDeloadWeek(week, opts.program) || repsAchieved == null || repOutTarget == null) {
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
  const target = (totalWeight - barWeight) / 2;
  let perSide = target;
  if (perSide < 0) return { ok: false, plates: [], leftover: totalWeight };
  const plates = [];
  for (const plate of [...available].sort((a, b) => b - a)) {
    while (perSide >= plate - 1e-9) {
      plates.push(plate);
      perSide -= plate;
    }
  }
  if (perSide < 1e-9) return { ok: true, plates, leftover: 0 };
  // Biggest first can miss: 20 from 15s and 10s is 10 + 10, not 15 with 5 left.
  // So look for the fewest plates that make it, or the closest weight below it.
  const cents = (v) => Math.round(v * 100);
  const goal = Math.floor((target + 1e-9) * 100);
  const sizes = [...available].filter((p) => cents(p) > 0).sort((a, b) => b - a);
  const best = new Array(goal + 1).fill(null);
  best[0] = { n: 0 };
  let reach = 0;
  for (let v = 1; v <= goal; v++) {
    for (const p of sizes) {
      const from = v >= cents(p) && best[v - cents(p)];
      if (from && (!best[v] || from.n + 1 < best[v].n)) best[v] = { n: from.n + 1, p };
    }
    if (best[v]) reach = v;
  }
  const found = [];
  for (let v = reach; v > 0; v -= cents(best[v].p)) found.push(best[v].p);
  const leftover = Math.round((target - reach / 100) * 100) / 100;
  return { ok: leftover < 0.005, plates: found.sort((a, b) => b - a), leftover };
}

/* --------------------------------------------------------------------------
   Implements: what a lift is loaded with. A logging convenience like the
   plate maths above, never part of SBS. It decides two things: the smallest
   jump the app will prescribe for that lift, and which loading graphic the
   set row draws. The training maths is untouched - an implement only ever
   changes the rounding increment handed to prescribe/noviceNext.
   -------------------------------------------------------------------------- */
const IMPLEMENTS = ['barbell', 'dumbbell', 'machine', 'cable', 'bodyweight'];

/** How each implement is loaded, for the UI to label it. */
const IMPLEMENT_LABELS = {
  barbell: 'Barbell', dumbbell: 'Dumbbell', machine: 'Machine stack',
  cable: 'Cable stack', bodyweight: 'Bodyweight'
};
/** Which graphic a set row draws: a loaded bar, a dumbbell, or a pin stack. */
const IMPLEMENT_GRAPHIC = {
  barbell: 'bar', dumbbell: 'dumbbell', machine: 'stack', cable: 'stack', bodyweight: null
};

/* Smallest jump each implement can usually make. Fresh installs start here;
   an existing log keeps whatever rounding it already had (see the app's
   migration), and either can be changed per implement in settings.
   Dumbbells are the odd one out: racks go in whole steps, so a 1.25 kg
   barbell jump has no dumbbell equivalent. */
const DEFAULT_INCREMENTS = {
  kg: { barbell: 2.5, dumbbell: 2, machine: 2.5, cable: 2.5 },
  lb: { barbell: 5, dumbbell: 5, machine: 5, cable: 5 }
};
/** Usual smallest plate on a selectorised stack, for drawing the pin. */
const DEFAULT_STACK_STEP = { kg: 5, lb: 10 };

/**
 * The jump to round a lift's weights to.
 * @param {string} implement One of IMPLEMENTS.
 * @param {object} increments Per-implement increments from the profile.
 * @param {number} fallback The profile's own rounding, for anything missing.
 */
function incrementFor(implement, increments, fallback) {
  const want = Number(increments && increments[implement]);
  if (want > 0) return want;
  const fb = Number(fallback);
  return fb > 0 ? fb : 2.5;
}

/* Which implement an exercise name reads as. Only ever a starting guess:
   every lift carries its own implement once set, and the user can change it.
   First match wins, so the more specific lists come first. */
const IMPLEMENT_HINTS = [
  // 1. The name says it. A Smith machine is a bar on rails loaded with plates,
  //    not a pin stack; an assisted pull-up or dip is done on a machine.
  ['barbell', ['smith']],
  ['dumbbell', ['dumbbell', ' db ', 'kettlebell', ' kb ', 'goblet']],
  ['cable', ['cable', ' rope ']],
  ['machine', ['machine', 'assisted']],
  ['barbell', ['barbell', ' bb ', ' ez', 'trap bar', 'landmine', 't-bar']],
  // 2. Your own body.
  ['bodyweight', ['bodyweight', 'pull-up', 'pullup', 'pull up', 'chin-up', 'chinup', 'chin up', ' dip', 'push-up', 'pushup', 'push up',
    'glute-ham', 'glute ham', 'ghr', 'nordic', 'back raise', 'back extension', 'hyperextension', 'inverted row', 'leg raise', 'knee raise',
    'sit-up', 'situp', 'sit up', 'crunch', 'plank', 'dead bug', 'ab wheel', 'rollout', 'burpee', 'pull-apart', 'pull apart']],
  // 3. Names that nearly always mean one thing.
  ['cable', ['overhead ext', 'triceps ext', 'tricep ext', 'pushdown', 'push-down', 'push down', 'pressdown', 'pull-down', 'pulldown', 'pull down',
    'pull-through', 'face pull', 'crossover', 'seated row', 'low row']],
  ['machine', ['leg press', 'hack squat', 'pec deck', 'extension', 'leg curl', 'hamstring', 'calf', 'calves', 'abduct', 'adduct', 'reverse hyper']],
  ['dumbbell', ['hammer curl', 'incline curl', 'concentration', 'lateral raise', 'side raise', 'front raise', 'delt raise', 'fly', 'arnold', 'step-up', 'step up', 'pullover']],
  // 4. Everything else is done with a bar.
  ['barbell', ['bench', 'squat', 'deadlift', 'press', 'row', 'shrug', 'curl', 'skullcrusher', 'hip thrust', 'glute bridge', 'good morning']]
];

/**
 * A first guess at how an exercise is loaded, from its name.
 * @param {string} name The exercise name.
 * @param {boolean} bodyweight Whether the lift is already flagged bodyweight.
 * @returns {string} One of IMPLEMENTS; 'barbell' when nothing matches.
 */
function implementFromName(name, bodyweight = false) {
  if (bodyweight) return 'bodyweight';
  // Padded, so ' db ' and ' dip' match whole words at either end too.
  const n = ` ${String(name || '').toLowerCase()} `;
  for (const [implement, words] of IMPLEMENT_HINTS) {
    if (words.some((w) => n.includes(w))) return implement;
  }
  return 'barbell';
}

/**
 * A dumbbell weight is per hand, and racks come in whole steps.
 * @returns {{perHand: number, ok: boolean, nearest: number}} ok is false when
 *   the weight is not a step the rack can make.
 */
function dumbbellPlan(weight, increment) {
  const step = Number(increment) > 0 ? Number(increment) : 1;
  const w = Number(weight) || 0;
  const nearest = mround(w, step);
  return { perHand: w, ok: Math.abs(w - nearest) < 1e-9, nearest };
}

/**
 * Where the pin goes on a selectorised stack. Plate 1 is the top of the
 * stack, so a lower pin is more weight - which is how the graphic draws it.
 * @returns {{pin: number, ok: boolean, nearest: number, step: number}} pin is
 *   how many plates are selected; ok is false when the stack cannot make it.
 */
function stackPlan(weight, stackStep) {
  const step = Number(stackStep) > 0 ? Number(stackStep) : 5;
  const w = Number(weight) || 0;
  const pin = Math.max(0, Math.round(w / step));
  return { pin, ok: Math.abs(w - pin * step) < 1e-9, nearest: pin * step, step };
}

/**
 * The nearest weight a machine really has, for a stack whose weights were
 * entered by hand (`list`, ascending; steps may be uneven). A tie goes to the
 * lighter one. Null outside the list: it may be incomplete, so it never pulls
 * a weight down to the last one that happens to be entered.
 */
function stackNearest(weight, list) {
  if (!list?.length || !(weight >= list[0]) || weight > list[list.length - 1]) return null;
  return list.reduce((a, b) => (Math.abs(b - weight) < Math.abs(a - weight) ? b : a));
}

/** One step up (dir 1) or down (dir -1) on such a stack; past its ends, the usual step. */
function stackMove(weight, list, dir, step) {
  if (dir > 0) return list.find((x) => x > weight) ?? weight + step;
  const below = list.filter((x) => x < weight).pop();
  const down = Math.max(0, weight - step);
  return below == null ? down : weight > list[list.length - 1] ? Math.max(below, down) : below;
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

  // Deloads: 5 reps a set at the deload weight (Hypertrophy 3x!AR5 = 295 for TM 490, AS5 = 5).
  expect('Deload W7 Squat weight AR5', prescribe({ trainingMax: 490, week: 7, isAux: false }).weight, 295);
  expect('Deload W7 reps AS5', prescribe({ trainingMax: 490, week: 7, isAux: false }).normalReps, 5);
  expect('Deload W14 reps CP5', prescribe({ trainingMax: 490, week: 14, isAux: true }).normalReps, 5);
  expect('Deload W7 sets AU5', prescribe({ trainingMax: 490, week: 7, isAux: false }).sets.length, 4);

  // RTF workbook, 3x sheet cached values (TM 490 squat, 500 sumo, 280 incline, 420 front squat).
  expect('RTF W1 Squat B5', mround(490 * intensityForWeek(1, false, 'rtf'), 2.5), 342.5);
  expect('RTF W1 Squat normal reps C5', normalSetReps(intensityForWeek(1, false, 'rtf'), 'rtf'), 5);
  expect('RTF W1 Squat rep out D5', lastSetReps(intensityForWeek(1, false, 'rtf'), 'rtf'), 10);
  expect('RTF sets E5', PROGRAMS.rtf.sets, 5);
  expect('RTF W1 Sumo B7', mround(500 * intensityForWeek(1, true, 'rtf'), 2.5), 300);
  expect('RTF W1 Sumo normal reps C7', normalSetReps(intensityForWeek(1, true, 'rtf'), 'rtf'), 7);
  expect('RTF W1 Sumo rep out D7', lastSetReps(intensityForWeek(1, true, 'rtf'), 'rtf'), 14);
  expect('RTF W1 Incline B9', mround(280 * intensityForWeek(1, true, 'rtf'), 2.5), 167.5);
  expect('RTF W2 Squat I5', mround(490 * intensityForWeek(2, false, 'rtf'), 2.5), 367.5);
  expect('RTF W2 Squat reps J5', normalSetReps(intensityForWeek(2, false, 'rtf'), 'rtf'), 4);
  expect('RTF W2 Squat rep out K5', lastSetReps(intensityForWeek(2, false, 'rtf'), 'rtf'), 8);
  expect('RTF W3 Squat P5', mround(490 * intensityForWeek(3, false, 'rtf'), 2.5), 392.5);
  expect('RTF W20 main intensity V60', intensityForWeek(20, false, 'rtf'), 0.95);
  expect('RTF W7 aux deload I64', intensityForWeek(7, true, 'rtf'), 0.5);
  expect('RTF squat aux list ends at Leg Press (C11)', alternativesFor('squatAux1', 'rtf').length, 12);
  expect('RTF prescribe: 4 normal + 1 rep out', prescribe({ trainingMax: 490, week: 1, isAux: false, program: 'rtf' }).sets.length, 5);
  expect('LF 3x Day 1 has squat and deadlift (LF 3x sheet)', splitFor('lf3x')[0].lifts.join() === 'squat,deadlift,squatAux1' ? 1 : 0, 1);

  // Last-set RIR workbook, 3x sheet cached values (TM 490 squat).
  const rirW1 = prescribe({ trainingMax: 490, week: 1, isAux: false, program: 'rir' });
  expect('RIR W1 Squat B5', rirW1.weight, 342.5);
  expect('RIR W1 reps C5', rirW1.normalReps, 5);
  expect('RIR W1 RIR target D5', rirW1.rirTarget, 3);
  expect('RIR W1 set goal E5', rirW1.sets.length, 5);
  const rirW2 = prescribe({ trainingMax: 490, week: 2, isAux: false, program: 'rir' });
  expect('RIR W2 Squat J5', rirW2.weight, 367.5);
  expect('RIR W2 reps K5', rirW2.normalReps, 4);
  expect('RIR W2 RIR target L5', rirW2.rirTarget, 2);
  expect('RIR W20 RIR target EZ5', prescribe({ trainingMax: 490, week: 20, isAux: false, program: 'rir' }).rirTarget, 1);
  expect('RIR W20 Squat EX5', prescribe({ trainingMax: 490, week: 20, isAux: false, program: 'rir' }).weight, 465);
  expect('RIR W7 deload AX5', prescribe({ trainingMax: 490, week: 7, isAux: false, program: 'rir' }).weight, 295);
  expect('RIR W7 deload reps AY5', prescribe({ trainingMax: 490, week: 7, isAux: false, program: 'rir' }).normalReps, 5);
  // J4's nested IF: sets short first, then RIR against target.
  expect('RIR 2 sets short', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 5, rir: 5, rirTarget: 3 }).factor, -0.05);
  expect('RIR 1 set short', lastSetRirAdjustment({ setsCompleted: 4, setGoal: 5, rir: 5, rirTarget: 3 }).factor, -0.02);
  expect('RIR below target', lastSetRirAdjustment({ setsCompleted: 5, setGoal: 5, rir: 2, rirTarget: 3 }).factor, -0.02);
  expect('RIR on target', lastSetRirAdjustment({ setsCompleted: 5, setGoal: 5, rir: 3, rirTarget: 3 }).factor, 0);
  expect('RIR +2', lastSetRirAdjustment({ setsCompleted: 5, setGoal: 5, rir: 5, rirTarget: 3 }).factor, 0.01);
  expect('RIR +5', lastSetRirAdjustment({ setsCompleted: 5, setGoal: 5, rir: 8, rirTarget: 3 }).factor, 0.03);

  // Strength (sets to RIR) workbook, 3x sheet cached values.
  const stW1 = prescribe({ trainingMax: 490, week: 1, isAux: false, program: 'strength' });
  expect('Strength W1 Squat B5', stW1.weight, 342.5);
  expect('Strength W1 reps C5', stW1.normalReps, 5);
  expect('Strength W1 RIR cutoff D5', stW1.rirCutoff, 3);
  const stSumo = prescribe({ trainingMax: 500, week: 1, isAux: true, program: 'strength' });
  expect('Strength W1 Sumo B7', stSumo.weight, 300);
  expect('Strength W1 Sumo reps C7', stSumo.normalReps, 7);
  expect('Strength W1 Sumo cutoff D7', stSumo.rirCutoff, 4);
  const stW2 = prescribe({ trainingMax: 490, week: 2, isAux: false, program: 'strength' });
  expect('Strength W2 Squat I5', stW2.weight, 367.5);
  expect('Strength W2 reps J5', stW2.normalReps, 4);
  expect('Strength W2 cutoff K5', stW2.rirCutoff, 3);
  expect('Strength W7 deload AR5', prescribe({ trainingMax: 490, week: 7, isAux: false, program: 'strength' }).weight, 295);
  expect('Strength set range H6', PROGRAMS.strength.setRange.lower, 4);
  expect('Strength set range I6', PROGRAMS.strength.setRange.upper, 6);
  expect('Strength 7 sets: +2% (J6)', setsToRirAdjustment(7, 'strength').factor, 0.02);
  expect('Strength 6 sets: holds', setsToRirAdjustment(6, 'strength').factor, 0);
  expect('Strength 4 sets: holds', setsToRirAdjustment(4, 'strength').factor, 0);
  expect('Strength 3 sets: -5% (K6)', setsToRirAdjustment(3, 'strength').factor, -0.05);

  // Linear Progression, 3x sheet week 1 (Quick Setup maxes D5:D19).
  const lp = (tm, liftId, aux) => prescribe({ trainingMax: tm, week: 1, isAux: aux, program: 'lp', liftId });
  expect('LP Squat B5 (TM 150 @ 87.5%)', lp(150, 'squat', false).weight, 132.5);
  expect('LP Squat reps C5', lp(150, 'squat', false).normalReps, 3);
  expect('LP Squat RIR target D5', lp(150, 'squat', false).rirTarget, 0);
  expect('LP Squat set goal E5', lp(150, 'squat', false).sets.length, 3);
  expect('LP Push Press B7 (TM 80)', lp(80, 'ohp', false).weight, 70);
  expect('LP Deadlift aux B9 (TM 200 @ 75%)', lp(200, 'deadliftAux', true).weight, 150);
  expect('LP Deadlift aux reps C9', lp(200, 'deadliftAux', true).normalReps, 8);
  expect('LP Bench aux 2 B11 (TM 100)', lp(100, 'benchAux2', true).weight, 75);
  expect('LP Pull-downs B13 (TM 85)', lp(85, 'back3', true).weight, 65);
  expect('LP Front Squat B22 (TM 125 @ 82.5%)', lp(125, 'squatAux1', true).weight, 102.5);
  expect('LP Front Squat reps C22', lp(125, 'squatAux1', true).normalReps, 5);
  expect('LP week 7 is no deload', isDeloadWeek(7, 'lp') ? 1 : 0, 0);
  expect('LP week 21 intensity W58', intensityForWeek(21, false, 'lp'), 0.875);
  expect('LP 1 above RIR target L6', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 3, rir: 1, rirTarget: 0, program: 'lp' }).factor, 0.01);
  expect('LP 2 above M6', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 3, rir: 2, rirTarget: 0, program: 'lp' }).factor, 0.03);
  expect('LP 3 above N6', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 3, rir: 3, rirTarget: 0, program: 'lp' }).factor, 0.05);
  expect('LP 5+ above P6', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 3, rir: 6, rirTarget: 0, program: 'lp' }).factor, 0.05);
  expect('LP on target K6', lastSetRirAdjustment({ setsCompleted: 3, setGoal: 3, rir: 0, rirTarget: 0, program: 'lp' }).factor, 0);
  expect('LP 2 sets short I6', lastSetRirAdjustment({ setsCompleted: 1, setGoal: 3, rir: 0, rirTarget: 0, program: 'lp' }).factor, -0.05);
  expect('LP 3x day 1 has 5 lifts (rows 4-13)', splitFor('3x', 'lp')[0].lifts.length, 5);
  for (const s of LP_SLOTS) {
    expect(`LP ${s.id} default is in its list`, LP_ALTS[s.id].includes(PROGRAMS.lp.defaults[s.id]) ? 1 : 0, 1);
  }
  // Every LP slot sits on exactly one day of every LP day sheet.
  for (const [key, split] of Object.entries(LP_SPLITS)) {
    const ids = split.flatMap((d) => d.lifts).sort().join();
    expect(`LP ${key} holds each slot once`, ids === LP_SLOTS.map((x) => x.id).sort().join() ? 1 : 0, 1);
  }

  // Novice Hypertrophy: the instructions' worked example (Quick Setup I5:O5
  // defaults) and the 3x sheet's N4:P4 formulas.
  let st = noviceStart(100, false);
  expect('Novice starts at 3 sets (I5)', st.sets, 3);
  expect('Novice starts at 8 reps (K5)', st.reps, 8);
  const seen = [];
  for (let i = 0; i < 9; i++) { seen.push(`${st.sets}x${st.reps}@${st.weight}`); st = noviceNext(st, true, { rounding: 5 }); }
  expect('Novice 9 weeks per weight, sets then reps', seen.join() === '3x8@100,4x8@100,5x8@100,3x10@100,4x10@100,5x10@100,3x12@100,4x12@100,5x12@100' ? 1 : 0, 1);
  expect('Novice +10% after 5x12 (O5, N4)', st.weight, 110);
  expect('Novice back to 3 sets (O4)', st.sets, 3);
  expect('Novice back to 8 reps (P4)', st.reps, 8);
  expect('Novice missed sets repeat', noviceNext({ weight: 50, sets: 4, reps: 10 }, false).sets, 4);
  expect('Novice small weight: at least one increment (N4)', noviceNext({ weight: 20, sets: 5, reps: 12 }, true, { rounding: 5 }).weight, 25);
  const nw = (planned, ...kgs) => noviceWeek({ weight: planned, sets: 3, reps: 8 }, planned, kgs.map((w) => ({ weight: w, reps: 8, done: true })));
  expect('Novice week as planned completes', nw(40, 40, 40, 40).success ? 1 : 0, 1);
  expect('Novice week done heavier goes on from there', nw(40, 45, 45, 45).weight, 45);
  expect('Novice week done lighter goes on from there', nw(40, 35, 35, 35).weight, 35);
  expect('Novice week done lighter still completes', nw(40, 35, 35, 35).success ? 1 : 0, 1);
  expect('Novice one heavier set moves nothing', nw(40, 45, 40, 40).weight, 40);
  expect('Novice one lighter set does not complete the week', nw(40, 40, 40, 35).success ? 1 : 0, 0);
  expect('Novice single heavier set and then stopping moves nothing', nw(40, 45).weight, 40);
  expect('Novice week with a set missing repeats', nw(40, 40, 40).success ? 1 : 0, 0);
  const bw = noviceNext({ weight: null, sets: 5, reps: 6 }, true, { bodyweight: true });
  expect('Novice bodyweight: back to 3 sets after 5 (F5:G5)', bw.sets, 3);
  expect('Novice bodyweight: +1 rep a set (H5)', bw.reps, 7);
  expect('Novice bodyweight: +1 set below 5', noviceNext({ weight: null, sets: 3, reps: 6 }, true, { bodyweight: true }).sets, 4);
  for (const [key, split] of Object.entries(PROGRAMS.novice.splits)) {
    const ids = split.flatMap((d) => d.lifts).sort().join();
    expect(`Novice ${key} holds all 22 exercises once`, ids === NOVICE_SLOTS.map((x) => x.id).sort().join() ? 1 : 0, 1);
  }
  for (const s of NOVICE_SLOTS) {
    expect(`Novice ${s.id} default is in its list`, NOVICE_ALTS[s.id].includes(s.defaultName) ? 1 : 0, 1);
  }

  // Implements: the app's own loading model, not the workbook's.
  const inc = DEFAULT_INCREMENTS.kg;
  expect('Dumbbells step in whole kg, not plate fractions', inc.dumbbell, 2);
  const side = (w, list) => { const r = platesFor(w, 20, list); return `${r.plates.join('+')}${r.ok ? '' : ` short ${r.leftover}`}`; };
  const ALL = [25, 20, 15, 10, 5, 2.5, 1.25];
  expect('Plates: biggest first', side(100, ALL), '25+15');
  expect('Plates: without 15s', side(100, ALL.filter((p) => p !== 15)), '20+20');
  expect('Plates: without 15s, small ones', side(55, ALL.filter((p) => p !== 15)), '10+5+2.5');
  expect('Plates: biggest first would miss this one', side(60, [15, 10]), '10+10');
  expect('Plates: the closest below', side(62.5, [25, 10, 5]), '10+10 short 1.25');
  expect('Plates: nothing fits', side(22.5, [25, 10, 5]), ' short 1.25');
  const uneven = [10, 16, 24, 30];
  expect('Stack takes the nearest weight it has', stackNearest(21, uneven), 24);
  expect('A tie on the stack goes to the lighter weight', stackNearest(20, uneven), 16);
  expect('Beyond the entered weights nothing is changed', stackNearest(35, uneven) ?? -1, -1);
  expect('Stack step up from between weights', stackMove(12, uneven, 1, 5), 16);
  expect('Stack step down', stackMove(24, uneven, -1, 5), 16);
  expect('Past the last weight the usual step applies', stackMove(30, uneven, 1, 5), 35);
  expect('And back down onto the stack', stackMove(32, uneven, -1, 5), 30);
  expect('Below the first weight, never under zero', stackMove(3, uneven, -1, 5), 0);
  expect('Increment falls back to the profile rounding', incrementFor('cable', { barbell: 2.5 }, 0.5), 0.5);
  expect('Increment prefers its own implement', incrementFor('dumbbell', inc, 0.5), 2);
  expect('A missing increment table still gives a usable step', incrementFor('barbell', null, 0), 2.5);
  for (const [name, want] of [
    ['Dumbbell bench press', 'dumbbell'], ['DB rows', 'dumbbell'], ['Hammer curls', 'dumbbell'],
    ['Seated cable row', 'cable'], ['Triceps pushdowns', 'cable'], ['Reverse grip pull-down', 'cable'],
    ['Leg press', 'machine'], ['Machine hack squat', 'machine'], ['Knee extensions', 'machine'],
    ['Seated hamstrings curl', 'machine'], ['Seated calf raises', 'machine'],
    ['Smith machine squat', 'barbell'], ['Calf raises', 'machine'],
    ['Barbell rows', 'barbell'], ['T-bar row', 'barbell'], ['Trap bar shrugs', 'barbell'],
    ['Bench Press', 'barbell'], ['Skullcrushers', 'barbell'],
    ['Overhead extensions', 'cable'], ['Leg extensions', 'machine'], ['Rear delt flyes', 'dumbbell'], ['Cable flyes', 'cable'], ['Leg Press', 'machine'],
    ['Chin-up', 'bodyweight'], ['Glute-ham raise', 'bodyweight'], ['Dips', 'bodyweight'],
    ['Squat', 'barbell'], ['Deadlift', 'barbell'], ['Romanian Deadlift', 'barbell'], ['OHP', 'barbell'], ['Close Grip Bench', 'barbell'],
    ['DB Bench', 'dumbbell'], ['DB OHP', 'dumbbell'], ['Bench DB', 'dumbbell'], ['Front raises', 'dumbbell'], ['Goblet squat', 'dumbbell'],
    ['Hack Squat', 'machine'], ['Machine chest press', 'machine'], ['Assisted pull-ups', 'machine'], ['Hip abduction', 'machine'],
    ['Pull-downs', 'cable'], ['Cable crunches', 'cable'], ['Face pulls', 'cable'], ['Seated rows', 'cable'],
    ['Hanging leg raises', 'bodyweight'], ['Leg raises', 'bodyweight'], ['Crunches', 'bodyweight'], ['Back extensions', 'bodyweight'],
    ['Nordic curls', 'bodyweight'], ['Neutral grip pull-ups', 'bodyweight'], ['Push-ups', 'bodyweight'], ['Inverted rows', 'bodyweight']
  ]) {
    expect(`${name} reads as ${want}`, implementFromName(name) === want ? 1 : 0, 1);
  }
  expect('A bodyweight lift is never guessed from its name', implementFromName('Barbell squat', true) === 'bodyweight' ? 1 : 0, 1);
  expect('An unknown name falls back to barbell', implementFromName('Mystery lift') === 'barbell' ? 1 : 0, 1);
  expect('Every implement has a graphic entry', IMPLEMENTS.every((i) => i in IMPLEMENT_GRAPHIC) ? 1 : 0, 1);
  expect('Every implement has a label', IMPLEMENTS.every((i) => i in IMPLEMENT_LABELS) ? 1 : 0, 1);
  // A dumbbell weight is per hand and must sit on a rack step.
  expect('18 kg is a 2 kg rack step', dumbbellPlan(18, 2).ok ? 1 : 0, 1);
  expect('19 kg is not', dumbbellPlan(19, 2).ok ? 1 : 0, 0);
  expect('and rounds to the 20 kg pair', dumbbellPlan(19, 2).nearest, 20);
  expect('A dumbbell weight is reported per hand', dumbbellPlan(18, 2).perHand, 18);
  // The pin: plate 1 is the top of the stack, so more plates is more weight.
  expect('45 kg is pin 9 on a 5 kg stack', stackPlan(45, 5).pin, 9);
  expect('and lands exactly', stackPlan(45, 5).ok ? 1 : 0, 1);
  expect('47 kg does not', stackPlan(47, 5).ok ? 1 : 0, 0);
  expect('and reads as the nearest plate', stackPlan(47, 5).nearest, 45);
  expect('An empty stack is pin 0', stackPlan(0, 5).pin, 0);
  expect('A negative weight never moves the pin off the stack', stackPlan(-10, 5).pin, 0);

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
  lastSetRirTarget,
  lastSetRirAdjustment,
  rirCutoff,
  setsToRirAdjustment,
  trainingMaxAdjustment,
  nextTrainingMax,
  trainingMaxFromSingleAt8,
  estimateOneRepMax,
  prescribe,
  platesFor,
  IMPLEMENTS,
  IMPLEMENT_LABELS,
  IMPLEMENT_GRAPHIC,
  DEFAULT_INCREMENTS,
  DEFAULT_STACK_STEP,
  incrementFor,
  stackNearest,
  stackMove,
  implementFromName,
  dumbbellPlan,
  stackPlan,
  selfTest,
  MAIN_SLOTS,
  AUX_SLOTS,
  ALL_SLOTS,
  BACK_SLOTS,
  EVERY_SLOT,
  NOVICE_SLOTS,
  NOVICE_BODYWEIGHT,
  noviceStart,
  noviceWeek,
  noviceNext,
  allSlots,
  auxSlots,
  isMainLift,
  UPPER_BACK_OPTIONS,
  ALTERNATIVES,
  ACCESSORY_SLOTS_PER_DAY,
  SPLITS,
  LF_SPLITS,
  splitFor,
  isLowFrequency,
  PROGRAMS,
  PROGRAM_LIST,
  setProgram,
  alternativesFor,
  defaultNameFor,
  TM_ADJUSTMENTS,
  tmResponseTable,
  TOTAL_WEEKS,
  BLOCK_WEEKS
};

if (typeof window !== 'undefined') window.SBSEngine = SBSEngine;
if (typeof module !== 'undefined' && module.exports) module.exports = SBSEngine;
