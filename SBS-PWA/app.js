/* ============================================================================
   SBS Hypertrophy - application
   State, rendering, rest timer and heart-rate integration.
   Depends on engine.js (SBSEngine) and hrm.js (SBSHrm).
   ========================================================================= */

'use strict';

const E = window.SBSEngine;
const G = window.SBSGear;
const H = window.SBSHrm;

/* ==========================================================================
   State
   ========================================================================== */

function defaultState() {
  return {
    version: 1,
    profile: {
      units: 'kg',
      rounding: 2.5,
      barWeight: 20,
      plates: [25, 20, 15, 10, 5, 2.5, 1.25],
      // Smallest jump per implement. `rounding` above stays the fallback for
      // anything not tied to one lift: the max estimator, a heavy single.
      increments: { ...E.DEFAULT_INCREMENTS.kg },
      // Smallest plate on a selectorised stack, for working out the pin.
      stackStep: E.DEFAULT_STACK_STEP.kg,
      hrRest: 60,
      hrMax: 190,
      audioCue: true,
      // 'bell' (a boxing-ring bell, like a round starting) or 'beep'.
      restSound: 'bell',
      vibrateCue: true,
      keepAwake: true
    },
    config: {
      // Which SBS program (workbook) this log follows. Chosen at setup, fixed for a cycle.
      program: 'hypertrophy',
      frequency: '3x',
      sets: 4,
      singleAt8Pct: 0.9,
      // Weekday each training day lands on, for the week overview only.
      schedule: ['Mon', 'Wed', 'Fri'],
      // Return-to-lifting on-ramp. Caps the final set a number of reps short
      // of failure instead of going to failure, and compares performance
      // against (rep out target - cap) so the training max still tracks.
      ramp: { enabled: true, perWeekRir: [4, 3, 3, 2] },
      // Kept past the ramp for the four main lifts, per the agreed plan.
      mainLiftFloorRir: 2,
      lifts: {}
    },
    cycle: { startedOn: null, currentWeek: 1, number: 1 },
    // Finished cycles, newest last: the review snapshot taken when each ended.
    cycles: [],
    sessions: {},
    hrSessions: {}
  };
}

/* The store owns persistence and assembles this at boot. Everything in the UI
   works against one state object as before; splitting into per-session
   documents happens only at the storage edge. */
let state = seedLifts(defaultState());
const store = new window.SBSStore.Store();

function seedLifts(s) {
  migrateLoading(s);
  for (const slot of E.EVERY_SLOT) {
    if (!s.config.lifts[slot.id]) {
      s.config.lifts[slot.id] = { name: E.defaultNameFor(slot.id, s.config.program) || slot.defaultName, startTm: null, sets: null };
    }
    const lift = s.config.lifts[slot.id];
    if (E.NOVICE_BODYWEIGHT.has(slot.id) && lift.bodyweight == null) lift.bodyweight = true;
    // How the lift is loaded. Guessed from the name the first time, then kept:
    // it is the user's to change, and swapping the exercise guesses afresh.
    if (!lift.implement) lift.implement = E.implementFromName(lift.name, !!lift.bodyweight);
  }
  return s;
}

/*
 * A log from before per-implement increments keeps the rounding it already
 * had for everything that loads with plates, because those weights are
 * already in use. Dumbbells are the one case plate rounding gets wrong - a
 * rack has no 1.25 kg step - so they take the rack step instead.
 */
function migrateLoading(s) {
  const p = s.profile;
  const unit = p.units === 'lb' ? 'lb' : 'kg';
  if (!p.increments || typeof p.increments !== 'object') {
    const had = Number(p.rounding) > 0 ? Number(p.rounding) : E.DEFAULT_INCREMENTS[unit].barbell;
    p.increments = {
      barbell: had, machine: had, cable: had,
      dumbbell: E.DEFAULT_INCREMENTS[unit].dumbbell
    };
  }
  if (!(Number(p.stackStep) > 0)) p.stackStep = E.DEFAULT_STACK_STEP[unit];
}

/* Saved straight away, not after a delay: a tap is in the phone's database
   before anything else runs, so closing the app at once loses nothing. Taps
   in the same moment share one write. */
let saveTimer = null;
function save() {
  // Whatever changed may move a weight, so none is remembered across a save.
  invalidateTm();
  if (saveTimer) return;
  saveTimer = 1;
  queueMicrotask(() => { if (saveTimer) flushSave(); });
}

/** Write now rather than after the debounce: the page is going away. */
let saveFailed = false;
function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  return store.persist(state).catch((err) => {
    console.warn('Could not save.', err);
    if (!saveFailed) toast('This phone could not store your last change. Keep the app open.', 5000);
    saveFailed = true;
  }).then(() => { if (!store.status().unsaved) saveFailed = false; });
}

const isConfigured = () =>
  E.allSlots(programId()).some((s) => Number(state.config.lifts[s.id]?.startTm) > 0);

/* ==========================================================================
   Derived program values
   ========================================================================== */

const hasTm = (liftId) => Number(state.config.lifts[liftId]?.startTm) > 0;
/** Training days, each with only the lifts that have a training max: a lift
    without one is not in the program yet, so it must not hold a day open. */
const days = () => programSplit()
  .map((d) => ({ ...d, lifts: d.lifts.filter(hasTm) }));

/**
 * The week's training days with every lift slot on one of them. The workbook's
 * day template for the chosen frequency is the default; the program planner
 * can move a lift to another day (config.dayOf), which only changes where it
 * is trained. Each lift stays on exactly one day a week, as the program needs.
 */
function programSplit() {
  const base = E.splitFor(state.config.frequency, programId());
  const dayOf = state.config.dayOf || {};
  if (!Object.keys(dayOf).length) return base;
  const out = base.map((d) => ({ ...d, lifts: [] }));
  base.forEach((d, i) => {
    for (const id of d.lifts) {
      const want = Number.isInteger(dayOf[id]) && dayOf[id] >= 0 && dayOf[id] < base.length ? dayOf[id] : i;
      out[want].lifts.push(id);
    }
  });
  // Main lifts lead their day, as in the workbook.
  for (const d of out) d.lifts.sort((a, b) => (E.isMainLift(b) ? 1 : 0) - (E.isMainLift(a) ? 1 : 0));
  return out;
}
/* Sessions are filed by week and day. Cycle 1 keeps the original "week-day"
   keys; later cycles prefix theirs ("c2:week-day"), so an earlier cycle's log
   stays on file, untouched, after the next one starts. */
const cycleNo = () => Math.max(1, Math.floor(Number(state.cycle?.number) || 1));
const sessionKey = (week, dayIndex) => `${cycleNo() > 1 ? `c${cycleNo()}:` : ''}${week}-${dayIndex}`;
function parseSessionKey(key) {
  const m = /^(?:c(\d+):)?(\d+)-(\d+)$/.exec(key);
  return m ? { cycle: Number(m[1] || 1), week: Number(m[2]), dayIndex: Number(m[3]) } : null;
}
/** This cycle's sessions as { key, session, week, dayIndex }. */
function cycleSessions() {
  const out = [];
  for (const [key, session] of Object.entries(state.sessions)) {
    const k = parseSessionKey(key);
    if (k && k.cycle === cycleNo()) out.push({ key, session, week: k.week, dayIndex: k.dayIndex });
  }
  return out;
}

function dayIndexFor(liftId) {
  return programSplit().findIndex((d) => d.lifts.includes(liftId));
}

/**
 * The day a lift was actually trained in a given week. Normally its planned
 * day, but a lift moved to another day mid-cycle keeps its earlier weeks: the
 * log is searched across the week rather than trusting today's plan.
 */
function liftDayIn(week, liftId) {
  const home = dayIndexFor(liftId);
  const has = (d) => {
    const e = state.sessions[sessionKey(week, d)]?.lifts?.[liftId];
    return !!e && (e.sets?.some((x) => x.done) || e.single8 > 0 || Number(e.setCount) >= 1);
  };
  if (home >= 0 && has(home)) return home;
  for (let d = 0; d < 7; d++) if (d !== home && has(d)) return d;
  return home;
}
function liftEntryIn(week, liftId) {
  return state.sessions[sessionKey(week, liftDayIn(week, liftId))]?.lifts?.[liftId];
}

function setsFor(liftId) {
  return Number(state.config.lifts[liftId]?.sets) || Number(state.config.sets) || E.PROGRAMS[programId()].sets;
}

/** A new default is for workouts to come: the last set of those already logged stays the last set. */
function setDefaultSets(n) {
  if (!isNovice()) for (const { session } of cycleSessions()) {
    for (const [id, e] of Object.entries(session.lifts || {})) {
      if (!(Number(e.setCount) >= 1) && e.sets?.some(handled)) e.setCount = setsFor(id);
    }
  }
  state.config.sets = n;
  save();
}

/** Set count for one lift in one session. The sets dropdown on the workout
 *  screen stores an override on that session's entry, so changing today's
 *  count never moves the rep-out set of weeks already logged. */
function setCountFor(liftId, week) {
  if (isNovice()) return noviceState(liftId, week).sets;
  const entry = liftEntryIn(week, liftId);
  const n = Number(entry?.setCount);
  return n >= 1 ? n : setsFor(liftId);
}

/**
 * Reps-in-reserve cap on the final set for a lift in a given week.
 * Returns null when the set goes to failure as the workbook prescribes.
 */
function cappedRirFor(liftId, week) {
  // The cap shortens a set to failure; programs without one have nothing to cap.
  if (E.isDeloadWeek(week) || E.PROGRAMS[programId()].style !== 'repout') return null;
  const ramp = state.config.ramp;
  let cap = null;
  if (ramp.enabled && week <= ramp.perWeekRir.length) {
    cap = ramp.perWeekRir[week - 1];
  }
  // The four main lifts keep a standing floor so they never go to failure.
  if (E.isMainLift(liftId)) {
    const floor = Number(state.config.mainLiftFloorRir) || 0;
    if (floor > 0) cap = Math.max(cap ?? 0, floor);
  }
  return cap && cap > 0 ? cap : null;
}

/**
 * Training max for a lift in a given week, derived the way the spreadsheet
 * derives it: start from the entered max and walk forward one week at a time,
 * applying the autoregulation table to each logged rep-out set. A heavy
 * single at RPE 8 logged in a week replaces that week's training max outright.
 */
const tmCache = new Map();
const isNovice = () => E.PROGRAMS[programId()].style === 'novice';
/** A set is dealt with once it is ticked or skipped; only ticked sets count as lifted. */
const handled = (x) => !!(x && (x.done || x.skipped));
const isBodyweight = (liftId) => isNovice() && !!state.config.lifts[liftId]?.bodyweight;
/** How a lift is loaded: barbell, dumbbell, machine, cable or bodyweight. */
const implementOf = (liftId) => {
  const lift = state.config.lifts[liftId];
  if (isBodyweight(liftId)) return 'bodyweight';
  return lift?.implement || E.implementFromName(lift?.name, false);
};
/** The smallest jump this lift's weights are rounded to. */
const stepFor = (liftId) => E.incrementFor(implementOf(liftId), state.profile.increments, state.profile.rounding);

/** The weights entered for this exercise's machine, or null: then steps are even. */
const stackOf = (name, implement) => (['machine', 'cable'].includes(implement) ? G.stackFor(name, state.profile) : null);
const liftStack = (liftId) => stackOf(state.config.lifts[liftId]?.name, implementOf(liftId));
/** `exact` on the weights this lift's machine has; `rounded` where none were entered. */
const onStack = (liftId, exact, rounded) => E.stackNearest(exact, liftStack(liftId)) ?? rounded;

/**
 * Novice Hypertrophy: this week's weight, sets and reps for an exercise,
 * walked forward from the starting weight (or, bodyweight, starting reps)
 * one week at a time. A week counts as done when every prescribed set was
 * ticked at the target reps or more: the workbook's "were all sets completed
 * successfully?" A week the exercise wasn't trained repeats as it was.
 */
function noviceState(liftId, week) {
  const cacheKey = `nv:${liftId}:${week}`;
  if (tmCache.has(cacheKey)) return tmCache.get(cacheKey);
  const bodyweight = isBodyweight(liftId);
  const lift = state.config.lifts[liftId];
  // A new cycle carries on at the sets and reps the last one ended on.
  let st = { ...E.noviceStart(Number(lift?.startTm) || 0, bodyweight), ...(lift?.startAt || {}) };
  for (let w = 1; ; w++) {
    const reset = liftReset(liftId, w);
    if (reset) st = E.noviceStart(reset.value, bodyweight);
    if (w >= week) break;
    const entry = liftEntryIn(w, liftId);
    if (!entry?.sets?.length || entry.swap) continue;
    const did = E.noviceWeek(st, st.weight == null ? null : onStack(liftId, st.weight, st.weight), entry.sets);
    st = { ...st, weight: did.weight };
    st = noviceStep(liftId, st, did.success);
  }
  tmCache.set(cacheKey, st);
  return st;
}

/** One week on. A heavier week is the next weight the machine has, however uneven its steps. */
function noviceStep(liftId, st, success) {
  const next = E.noviceNext(st, success, { bodyweight: isBodyweight(liftId), rounding: stepFor(liftId) });
  const list = next.weight > st.weight && liftStack(liftId);
  return list ? { ...next, weight: E.stackMove(onStack(liftId, st.weight, st.weight), list, 1, next.weight - st.weight) } : next;
}

/*
 * A weight (or training max) you set yourself partway through a cycle counts
 * from that week on: `resets` on the lift, each { cycle, week, value }. Weeks
 * already logged keep the numbers they were lifted with, and everything after
 * is still derived from the log.
 */
const liftReset = (liftId, week) => (state.config.lifts[liftId]?.resets || [])
  .find((r) => r.cycle === cycleNo() && r.week === week) || null;

/** The first week this lift has nothing logged in, after the last one that does. */
function openWeek(liftId) {
  for (let w = E.TOTAL_WEEKS; w >= 1; w--) {
    const e = liftEntryIn(w, liftId);
    if (e && !e.swap && e.sets?.some((x) => x.done)) return w + 1;
  }
  return 1;
}

/** Set a lift's weight or max from its next workout on; null leaves the lift out. */
function setLiftValue(liftId, value) {
  const lift = state.config.lifts[liftId];
  const week = openWeek(liftId);
  const others = (lift.resets || []).filter((r) => !(r.cycle === cycleNo() && r.week >= week));
  if (!(value > 0)) lift.startTm = null;
  else if (week === 1) { lift.startTm = value; lift.startAt = null; lift.resets = others; }
  else {
    if (!lift.startTm) lift.startTm = value;
    lift.resets = [...others, { cycle: cycleNo(), week, value }];
  }
  invalidateTm();
  save();
  render();
}
/** What a lift is at now: the weight, reps or max of its next workout. */
const liftValue = (liftId) => (hasTm(liftId) ? trainingMax(liftId, openWeek(liftId)) : null);

/* The exercise a workout was really done with. A slot can be swapped for one
   day (entry.swap) or for good, and the log must keep saying what was lifted,
   so the name is written on the entry with its first set. */
/** Set when the entry holds another exercise than the slot has now. */
const otherImplement = (liftId, entry) => (entryName(liftId, entry) === state.config.lifts[liftId]?.name ? null : freeImplement(entryName(liftId, entry)));
const entryName = (liftId, entry) => entry?.swap || entry?.name || state.config.lifts[liftId]?.name || liftId;

function trainingMax(liftId, week) {
  const cacheKey = `${liftId}:${week}`;
  if (tmCache.has(cacheKey)) return tmCache.get(cacheKey);
  if (isNovice()) {
    // No training max here: the working weight (reps, for bodyweight) stands in for it.
    const st = noviceState(liftId, week);
    const v = st.weight == null ? st.reps : st.weight;
    tmCache.set(cacheKey, v);
    return v;
  }

  const lift = state.config.lifts[liftId];
  let tm = Number(lift?.startTm) || 0;
  for (let w = 1; w <= week; w++) {
    const reset = liftReset(liftId, w);
    if (reset) tm = reset.value;
    const entry = liftEntryIn(w, liftId);

    // Single @8 for this week overrides the training max for this week on.
    const single = Number(entry?.single8);
    if (single > 0) {
      tm = E.trainingMaxFromSingleAt8(single, Number(state.config.singleAt8Pct) || 0.9);
    }

    if (w === week) break;

    // Otherwise carry forward with autoregulation from this week's rep out.
    // The workbook keeps the max unrounded and rounds only working weights.
    const result = repOutResult(liftId, w);
    if (result) tm *= 1 + result.factor;
  }

  tmCache.set(cacheKey, tm);
  return tm;
}

function invalidateTm() { tmCache.clear(); }

/**
 * The logged final-set result for a lift in a week, with the target the
 * result is judged against.
 *
 * When the final set is capped short of failure, the target is reduced by the
 * cap: stopping 2 reps short and hitting (target - 2) is performing exactly
 * to target, so the training max holds steady instead of drifting down.
 */
function repOutResult(liftId, week) {
  if (E.isDeloadWeek(week) || isNovice()) return null;
  const entry = liftEntryIn(week, liftId);
  // Another exercise was done in its place: nothing to judge this lift by.
  if (!entry?.sets?.length || entry.swap) return null;
  if (E.PROGRAMS[programId()].style === 'lastSetRir') return lastSetRirResult(liftId, week, entry);
  if (E.PROGRAMS[programId()].style === 'setsToRir') return setsToRirResult(liftId, week, entry);

  const isAux = !E.isMainLift(liftId);
  const intensity = E.intensityForWeek(week, isAux);
  const nominalTarget = E.lastSetReps(intensity);
  const cap = cappedRirFor(liftId, week);
  const effectiveTarget = Math.max(1, nominalTarget - (cap || 0));

  // The rep-out set is the last prescribed set.
  const count = setCountFor(liftId, week);
  const last = entry.sets[count - 1];
  const reps = Number(last?.reps);
  if (!last?.done && entry.missReason === 'hard') {
    // Too hard to do the last set: scored as zero reps, the bottom row of the table.
    const adj = E.trainingMaxAdjustment(0, effectiveTarget);
    return { kind: 'repout', reps: 0, nominalTarget, effectiveTarget, cap, factor: adj.factor, label: 'Last set not done: too hard', text: 'Last set not done, too hard' };
  }
  if (!last?.done || !(reps > 0)) return null;

  const adj = E.trainingMaxAdjustment(reps, effectiveTarget);
  return { kind: 'repout', reps, nominalTarget, effectiveTarget, cap, factor: adj.factor, label: adj.label,
    text: `Last set ${reps} of ${effectiveTarget}` };
}

/**
 * Last-set RIR programs: sets completed and the RIR rated on the last one.
 * All sets done with an RIR counts; so does a finished workout with sets
 * missing, which the workbook scores on the shortfall alone.
 */
function lastSetRirResult(liftId, week, entry) {
  const goal = setCountFor(liftId, week);
  const plan = E.prescribe({ trainingMax: 1, week, isAux: !E.isMainLift(liftId), sets: goal, liftId });
  const done = entry.sets.slice(0, goal).filter((x) => x.done).length;
  const last = entry.sets[goal - 1];
  const rir = last?.done && last.rir != null ? Number(last.rir) : null;
  const finished = !!state.sessions[sessionKey(week, liftDayIn(week, liftId))]?.finishedAt;
  // Out of time: left as if blank, so the max holds. Too hard: scored on the shortfall.
  if (done < goal && entry.missReason === 'time') return null;
  const scored = done < goal && (entry.missReason === 'hard' || (finished && done > 0));
  if (rir == null && !scored) return null;
  const adj = E.lastSetRirAdjustment({ setsCompleted: done, setGoal: goal, rir, rirTarget: plan.rirTarget });
  return {
    kind: 'rir', reps: Number(last?.reps) || null, nominalTarget: plan.normalReps, effectiveTarget: plan.normalReps,
    rir, rirTarget: plan.rirTarget, setsCompleted: done, setGoal: goal, factor: adj.factor, label: adj.label,
    text: done < goal ? `${done} of ${goal} sets done` : `Last set ${rir} RIR, target ${plan.rirTarget}`
  };
}

/**
 * Sets-to-RIR programs: the sets done up to and including the one that hit
 * the cutoff. A finished workout counts what was done even without the tap.
 */
function setsToRirResult(liftId, week, entry) {
  const done = entry.sets.filter((x) => x.done).length;
  const finished = !!state.sessions[sessionKey(week, liftDayIn(week, liftId))]?.finishedAt;
  if (!(Number(entry.cutoffAt) > 0) && entry.missReason === 'time') return null;
  if (!(Number(entry.cutoffAt) > 0) && !(finished && done > 0) && entry.missReason !== 'hard') return null;
  const n = Number(entry.cutoffAt) > 0 ? Number(entry.cutoffAt) : done;
  const range = E.PROGRAMS[programId()].setRange;
  const adj = E.setsToRirAdjustment(n);
  return { kind: 'sets', reps: null, effectiveTarget: null, setsCompleted: n, setRange: range, factor: adj.factor, label: adj.label,
    text: `${n} set${n === 1 ? '' : 's'} to the cutoff, aim ${range.lower}–${range.upper}` };
}

/** The day's work for a lift in one line, in its program's terms. */
function planLine(plan, withWeight) {
  if (plan.swapped) return `${plan.sets.length} × ${plan.normalReps}${withWeight ? ` at ${planLoad(plan)}` : ''}`;
  if (plan.novice) return `${plan.sets.length} × ${plan.normalReps}${withWeight ? (plan.weight == null ? ', bodyweight' : ` at ${fmtWeight(plan.weight)}`) : ''}`;
  const at = withWeight ? ` at ${fmtWeight(plan.weight)}` : '';
  if (plan.deload && plan.setRange) return `${plan.setRange.lower}–${plan.setRange.upper} × ${plan.normalReps}${at}`;
  if (plan.deload) return `${plan.sets.length} × ${plan.normalReps}${at}`;
  if (plan.rirCutoff != null) return `sets of ${plan.normalReps}${at} to ${plan.rirCutoff} RIR, aim ${plan.setRange.lower}–${plan.setRange.upper}`;
  if (plan.rirTarget != null) return `${plan.sets.length} × ${plan.normalReps}${at}, last @ ${plan.rirTarget} RIR`;
  return `${plan.sets.length - 1} × ${plan.normalReps}${at} + ${plan.effectiveRepOut}+`;
}

/** The weight of a plan in words: bodyweight has none, and a stand-in may not have one yet. */
const planLoad = (plan) => (plan.weight != null ? fmtWeight(plan.weight) : plan.ask ? 'weight not set' : 'Bodyweight');

/** One line under a lift's name: its kind, max and intensity, or for Novice its progression. */
function planMeta(liftId, week, plan) {
  if (plan.swapped) return `Today instead of ${state.config.lifts[liftId]?.name}, which stays where it was`;
  if (plan.novice) {
    const slot = E.NOVICE_SLOTS.find((x) => x.id === liftId);
    return `${slot ? slot.slot : 'Exercise'} · ${isBodyweight(liftId) ? 'bodyweight, adds sets then reps' : 'adds sets, then reps, then weight'}`;
  }
  return `${plan.isAux ? 'Auxiliary' : 'Main lift'} · TM ${fmtWeight(trainingMax(liftId, week))} · ${Math.round(plan.intensity * 1000) / 10}%`;
}

/** Full prescription for one lift in one week, or for what stands in for it that week. */
function liftPlan(liftId, week) {
  const plan = programPlan(liftId, week);
  const entry = liftEntryIn(week, liftId);
  if (!entry?.swap) return Object.assign(plan, { implement: implementOf(liftId), step: stepFor(liftId), stack: liftStack(liftId) });
  const name = entry.swap;
  const implement = freeImplement(name);
  const last = lastDone(name, week, liftDayIn(week, liftId));
  const weight = implement === 'bodyweight' ? null : last ? Number(last.sets[last.sets.length - 1].weight) || null : null;
  return {
    ...plan, swapped: true, liftName: name, weight, ask: weight == null && implement !== 'bodyweight',
    cap: null, repOutTarget: null, effectiveRepOut: null, rirTarget: null, rirCutoff: null, setRange: null,
    sets: plan.sets.map((_, i) => ({ index: i + 1, kind: 'normal', weight, targetReps: plan.normalReps })),
    implement, step: E.incrementFor(implement, state.profile.increments, state.profile.rounding), stack: stackOf(name, implement)
  };
}

function programPlan(liftId, week) {
  if (isNovice()) {
    let st = noviceState(liftId, week);
    if (st.weight != null) st = { ...st, weight: onStack(liftId, st.weight, st.weight) };
    const sets = Array.from({ length: st.sets }, (_, i) => ({ index: i + 1, kind: 'normal', weight: st.weight, targetReps: st.reps }));
    return { novice: true, intensity: null, weight: st.weight, deload: false, normalReps: st.reps, repOutTarget: null, effectiveRepOut: null,
      cap: null, sets, isAux: true, liftName: state.config.lifts[liftId]?.name || liftId };
  }
  const isAux = !E.isMainLift(liftId);
  const plan = E.prescribe({
    trainingMax: trainingMax(liftId, week),
    week,
    isAux,
    liftId,
    sets: setCountFor(liftId, week),
    rounding: stepFor(liftId),
    lastSetRir: cappedRirFor(liftId, week)
  });
  // The workbook rounds to the nearest even step; a machine with weights of its
  // own rounds to the nearest of those instead.
  const own = onStack(liftId, trainingMax(liftId, week) * plan.intensity, null);
  if (own != null) { plan.weight = own; for (const s of plan.sets) s.weight = own; }
  const cap = cappedRirFor(liftId, week);
  plan.cap = cap;
  plan.effectiveRepOut = plan.repOutTarget == null
    ? null
    : Math.max(1, plan.repOutTarget - (cap || 0));
  plan.isAux = isAux;
  plan.liftName = state.config.lifts[liftId]?.name || liftId;
  return plan;
}

function ensureSession(week, dayIndex) {
  const key = sessionKey(week, dayIndex);
  if (!state.sessions[key]) {
    state.sessions[key] = {
      startedAt: null, finishedAt: null,
      lifts: {}, upperBack: null, accessories: [], notes: ''
    };
  }
  return state.sessions[key];
}

function ensureLiftEntry(week, dayIndex, liftId) {
  const session = ensureSession(week, dayIndex);
  if (!session.lifts[liftId]) {
    session.lifts[liftId] = { sets: [], single8: null, notes: '' };
  }
  const entry = session.lifts[liftId];
  const want = setCountFor(liftId, week);
  while (entry.sets.length < want) {
    entry.sets.push({ weight: null, reps: null, done: false, at: null });
  }
  return entry;
}

/* ==========================================================================
   Rest timer
   ========================================================================== */

const rest = {
  active: false,
  startedAt: 0,
  context: null,     // { exerciseKind, setKind, liftName, setNo }
  hrPeak: null,
  manualTarget: null
};

let ticker = null;

// The rest survives the page being reloaded or iOS closing the app in the
// background: wall-clock start, context and any manual target are kept.
const REST_KEY = 'sbs.rest';
function keepRest() {
  try {
    if (rest.active) {
      localStorage.setItem(REST_KEY, JSON.stringify({
        startedAt: rest.startedAt, context: rest.context, manualTarget: rest.manualTarget
      }));
    } else {
      localStorage.removeItem(REST_KEY);
    }
  } catch { /* private mode */ }
}

function restoreRest() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(REST_KEY)); } catch { /* ignore */ }
  // Older than 15 minutes: that rest is long over.
  if (!saved || !(Date.now() - saved.startedAt < 15 * 60 * 1000)) { keepRest(); return; }
  Object.assign(rest, { active: true, startedAt: saved.startedAt, context: saved.context,
    manualTarget: saved.manualTarget || null, hrPeak: null });
  requestWakeLock();
  renderRestBar();
  if (!ticker) ticker = setInterval(tickRest, 250);
}

/** Seconds you chose for this exercise: 0 is no timer, null is the usual rest. */
const ownRest = (name) => { const v = state.config.restBy?.[name]; return v == null ? null : Number(v); };
const usualRest = (context) => H.evaluateRest({ elapsedSec: 0, setContext: context }).targetSec;

/** Big lifts rest longer than isolation work. Novice has no main lifts, so its slots decide. */
function restKind(liftId) {
  if (isNovice()) return SLOT_PATTERN[liftId] ? 'aux' : 'accessory';
  return E.isMainLift(liftId) ? 'main' : 'aux';
}

function startRest(context, hrPeak) {
  const own = ownRest(context?.liftName);
  if (own === 0) { stopRest(); return; }
  rest.active = true;
  rest.startedAt = Date.now();
  rest.context = context;
  rest.hrPeak = hrPeak || hr.peakThisSet || null;
  rest.manualTarget = own;
  hr.peakThisSet = null;
  requestWakeLock();
  keepRest();
  renderRestBar();
  if (!ticker) ticker = setInterval(tickRest, 250);
}

function stopRest() {
  rest.active = false;
  rest.context = null;
  clearInterval(ticker);
  ticker = null;
  keepRest();
  renderRestBar();
  releaseWakeLock();
}

function restElapsed() {
  return rest.active ? (Date.now() - rest.startedAt) / 1000 : 0;
}

function restVerdict() {
  const elapsed = restElapsed();
  const verdict = H.evaluateRest({
    elapsedSec: elapsed,
    hrNow: hr.connected ? hr.bpm : null,
    hrPeak: rest.hrPeak,
    hrRest: Number(state.profile.hrRest) || null,
    setContext: rest.context || { exerciseKind: 'accessory', setKind: 'normal' }
  });
  if (rest.manualTarget) {
    verdict.targetSec = rest.manualTarget;
    verdict.ready = elapsed >= rest.manualTarget;
    verdict.reason = verdict.ready ? 'Rest target reached.' : 'Manual rest target.';
  }
  return verdict;
}

function tickRest() {
  if (!rest.active) return;
  const verdict = restVerdict();
  if (!verdict.ready) { renderRestBar(verdict); return; }
  // Rest is over: ring once and get out of the way. If the app was asleep when
  // it ended, a bell minutes late would only confuse.
  if (restElapsed() < verdict.targetSec + 10) cueReady();
  stopRest();
}

/* ---- cues ---------------------------------------------------------------- */

let audioCtx = null;
function primeAudio() {
  if (!state.profile.audioCue) return;
  // iOS starts audio suspended, and suspends it again after a lock or a call.
  // Only a real tap may start it, so every tap makes sure it is running.
  if (audioCtx) { if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {}); return; }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  } catch { /* no audio */ }
}

function beep(times = 2) {
  if (!audioCtx || !state.profile.audioCue) return;
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  const now = audioCtx.currentTime;
  for (let i = 0; i < times; i++) {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = i === times - 1 ? 988 : 740;
    const t = now + i * 0.22;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.25, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.2);
  }
}

/**
 * The bell that starts a round: a shallow steel gong hit hard three times with
 * a metal hammer. Computed here (no audio file) from how such a bell rings.
 * Its overtones sit at roughly 1, 2.8, 5.4, 8.8 and 12.9 times the lowest
 * note, the high ones loudest at the hit and first to die, and each is a pair
 * a fraction apart, which gives the ring its beat. The next blow lands on a
 * bell that is still sounding.
 */
function ringBell(rate, strikes = 3) {
  const GAP = 0.34, TAIL = 3.2;
  const out = new Float32Array(Math.ceil(rate * (GAP * (strikes - 1) + TAIL)));
  // [frequency, loudness, seconds until it has faded to a thousandth, split in Hz]
  const modes = [
    [586, 0.34, 3.2, 1.6], [1655, 1, 2.9, 2.7], [2210, 0.36, 1.9, 3.4], [3172, 0.8, 1.9, 4.2], [4240, 0.3, 1.1, 5],
    [5140, 0.5, 1, 6.5], [7540, 0.34, 0.55, 9], [10200, 0.2, 0.28, 12]
  ].filter(([f]) => f < rate * 0.45);
  let seed = 20;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let k = 0; k < strikes; k++) {
    const from = Math.round(k * GAP * rate);
    const force = k === strikes - 1 ? 1 : 0.88;
    modes.forEach(([f, amp, fade, split], m) => {
      const n = Math.min(out.length - from, Math.round(fade * rate));
      const decay = Math.exp(-6.9 / (fade * rate));
      const a = 2 * Math.PI * f / rate, b = 2 * Math.PI * (f + split) / rate;
      let env = amp * force;
      for (let i = 0; i < n; i++) {
        const attack = i < 24 ? i / 24 : 1;
        out[from + i] += env * attack * (Math.sin(a * i + m + k) * 0.6 + Math.sin(b * i + m * 2) * 0.4);
        env *= decay;
      }
    });
    // Hammer on steel: a click of bright noise, gone in 15 ms.
    const click = Math.round(0.015 * rate);
    let last = 0;
    for (let i = 0; i < click; i++) {
      const w = noise();
      out[from + i] += (w - last) * 1.1 * force * (1 - i / click) ** 3;
      last = w;
    }
  }
  // Pushed a little past clean, like a loud bell through a hall, then to full level.
  let peak = 0;
  for (let i = 0; i < out.length; i++) { out[i] = Math.tanh(out[i] * 0.75); peak = Math.max(peak, Math.abs(out[i])); }
  for (let i = 0; i < out.length; i++) out[i] *= 0.92 / peak;
  return out;
}

let bellBuffer = null;
function bell() {
  if (!audioCtx || !state.profile.audioCue) return;
  if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  if (!bellBuffer) {
    const data = ringBell(audioCtx.sampleRate);
    bellBuffer = audioCtx.createBuffer(1, data.length, audioCtx.sampleRate);
    bellBuffer.getChannelData(0).set(data);
  }
  const src = audioCtx.createBufferSource();
  src.buffer = bellBuffer;
  src.connect(audioCtx.destination);
  src.start();
}

function playRestSound() {
  if (state.profile.restSound === 'beep') beep(2); else bell();
}

function cueReady() {
  playRestSound();
  if (state.profile.vibrateCue && navigator.vibrate) {
    try { navigator.vibrate([120, 70, 120]); } catch { /* unsupported */ }
  }
}

/* ---- wake lock ----------------------------------------------------------- */

let wakeLock = null;
async function requestWakeLock() {
  if (!state.profile.keepAwake || wakeLock || !('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* denied or unsupported */ }
}
function releaseWakeLock() {
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
}

/* ==========================================================================
   Heart rate
   ========================================================================== */

const monitor = new H.HeartRateMonitor();
const hr = {
  connected: false,
  bpm: null,
  name: null,
  battery: null,
  peakThisSet: null,
  rrBuffer: [],
  sessionSamples: [],
  readiness: null,
  error: null
};

monitor.onSample((event) => {
  if (event.type === 'connected') {
    hr.connected = true;
    hr.name = event.name;
    hr.battery = event.battery;
    hr.error = null;
  } else if (event.type === 'disconnected') {
    hr.connected = false;
    hr.bpm = null;
  } else if (event.type === 'sample') {
    hr.bpm = event.sample.bpm;
    hr.sessionSamples.push(event.sample.bpm);
    if (hr.sessionSamples.length > 5000) hr.sessionSamples.shift();
    if (event.sample.rr.length) {
      hr.rrBuffer.push(...event.sample.rr);
      if (hr.rrBuffer.length > 600) hr.rrBuffer.splice(0, hr.rrBuffer.length - 600);
    }
    // Track the peak so the following rest knows what it is recovering from.
    if (hr.peakThisSet == null || event.sample.bpm > hr.peakThisSet) {
      hr.peakThisSet = event.sample.bpm;
    }
  }
  renderHrBar();
  if (rest.active) renderRestBar();
});

async function connectStrap() {
  primeAudio();
  try {
    await monitor.connect();
  } catch (err) {
    hr.error = err.message || String(err);
    renderHrBar();
  }
}

/** 60-second still recording -> RMSSD -> coarse readiness reading. */
async function measureReadiness(onProgress) {
  if (!hr.connected) throw new Error('Connect the strap first.');
  hr.rrBuffer = [];
  const seconds = 60;
  for (let i = 0; i < seconds; i++) {
    onProgress?.(i + 1, seconds);
    await new Promise((r) => setTimeout(r, 1000));
  }
  const value = H.rmssd(hr.rrBuffer);
  hr.readiness = value ? { rmssd: Math.round(value), at: Date.now() } : null;
  if (!value) throw new Error('Not enough clean beat data. Wet the strap electrodes and try again.');
  return hr.readiness;
}

/* ==========================================================================
   Rendering
   Phone-first: every number the user logs is a tap target that opens a
   stepper sheet, never a text field, so the keyboard stays away while lifting
   and a fat-fingered value cannot slip in. Ticking a set logs the plan as-is.
   ========================================================================== */

let view = 'home';
let updateReady = false;   // a new app version is installed and waiting for a reload
let activeDay = 0;
let viewWeek = null;

const $ = (sel, root = document) => root.querySelector(sel);

/**
 * Escape text that is going into innerHTML. Exercise names are typed by the
 * user and strap names come off the Bluetooth device, so neither is trusted
 * even though the data never leaves this browser.
 */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const btn = (cls, text, onClick) => {
  const b = el('button', cls, text);
  b.type = 'button';
  if (onClick) b.onclick = onClick;
  return b;
};

const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1Z"/></svg>',
  today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6.5 7v10M17.5 7v10M3.5 9.5v5M20.5 9.5v5M6.5 12h11"/></svg>',
  program: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="3"/><path d="M8 3v4M16 3v4M4 10h16"/></svg>',
  progress: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19h16M5 15l4.5-4.5 3.5 3 6-6.5"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.4 3h3.2l.5 2.5 1.7 1 2.4-.9 1.6 2.8-1.9 1.6v2l1.9 1.6-1.6 2.8-2.4-.9-1.7 1-.5 2.5h-3.2l-.5-2.5-1.7-1-2.4.9-1.6-2.8L6.1 12v-2L4.2 8.4l1.6-2.8 2.4.9 1.7-1Z" transform="translate(0 1)"/><circle cx="12" cy="12" r="2.6"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.3-9A5.2 5.2 0 0 1 12 6.1 5.2 5.2 0 0 1 21.3 12c-1.8 4.4-9.3 9-9.3 9Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/></svg>',
  grip: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>'
};

const chevron = (label) => `${esc(label)}<span class="chev">${ICONS.chevron}</span>`;

/** The program this log runs, as the engine knows it. */
function programId() {
  return E.PROGRAMS[state.config.program] ? state.config.program : 'hypertrophy';
}

function render() {
  E.setProgram(programId());
  invalidateTm();
  const root = $('#app');
  root.innerHTML = '';

  // Setup stays up until "Start week 1", so setting the first max does not
  // whisk the screen away mid-entry.
  if (!isConfigured() || !state.cycle.startedOn) {
    if (store.status().firstSync && !setupAnyway) renderFirstSync(root);
    else if (view === 'week0') renderWeek0(root);
    else renderSetup(root);
    $('#nav').classList.add('hidden');
    renderRestBar();
    return;
  }
  $('#nav').classList.remove('hidden');
  if (!['today', 'exercise'].includes(view) || !isFixing(currentWeek(), activeDay)) fixingPast = null;

  if (view === 'home') renderHome(root);
  else if (view === 'week0') renderWeek0(root);
  else if (view === 'summary') renderSummary(root);
  else if (view === 'lift') renderLiftDetail(root);
  else if (view === 'history') renderHistory(root);
  else if (view === 'review') renderReview(root);
  else if (view === 'plan') renderPlan(root);
  else if (view === 'today') renderToday(root);
  else if (view === 'exercise') renderExercisePage(root);
  else if (view === 'program') renderProgram(root);
  else if (view === 'progress') renderProgress(root);
  else if (view === 'settings') renderSettings(root);

  renderNav();
  renderRestBar();
}

function renderNav() {
  const nav = $('#nav');
  nav.innerHTML = '';
  const items = [
    ['home', 'Home', ICONS.home],
    ['program', 'Program', ICONS.program],
    ['go', null, null],
    ['progress', 'Progress', ICONS.progress],
    ['settings', 'Settings', ICONS.settings]
  ];
  for (const [id, label, icon] of items) {
    if (id === 'go') {
      // Centre button: straight to the next set of today's workout.
      const go = btn('nav-go', null, continueWorkout);
      go.innerHTML = ICONS.play;
      go.setAttribute('aria-label', 'Continue workout');
      nav.appendChild(go);
      continue;
    }
    const b = btn(null, null, () => { view = id; primeAudio(); render(); window.scrollTo(0, 0); });
    b.innerHTML = icon + `<span>${label}</span>`;
    const here = view === id
      || (id === 'home' && ['week0', 'today', 'exercise', 'summary', 'history'].includes(view))
      || (id === 'progress' && view === 'lift');
    b.setAttribute('aria-current', here ? 'page' : 'false');
    nav.appendChild(b);
  }
}

/* ---------- Header ------------------------------------------------------- */

function currentWeek() {
  return viewWeek || Number(state.cycle.currentWeek) || 1;
}

function weekLabel(w) {
  if (E.PROGRAMS[programId()].deloads === false) return PROGRAM_INFO[programId()].name; // no blocks to name
  const block = Math.floor((w - 1) / E.BLOCK_WEEKS) + 1;
  return E.isDeloadWeek(w) ? `Block ${block} · Deload` : `Block ${block}`;
}

function syncPillButton() {
  // Sync state is worth seeing without going looking for it: a session logged
  // with no signal should visibly still be waiting to go up.
  const sum = syncSummary();
  const pill = btn(`sync-pill ${sum.cls}`, null, () => {
    if (store.status().needsSignIn) { signIn(); return; }
    if (store.status().configured) store.sync().then(afterRemoteChange).catch(() => {});
    view = 'settings';
    render();
  });
  pill.innerHTML = `<i></i>${esc(sum.text)}`;
  pill.setAttribute('aria-label', `Sync: ${sum.text}`);
  return pill;
}

function hrButton() {
  // iOS Safari has no Web Bluetooth, so on the phone this would be a button
  // that only ever explains why it can't work. Settings still has the strap.
  if (!hr.connected && !H.bluetoothAvailability().usable) return document.createDocumentFragment();
  const b = btn('round-btn', null, openHrSheet);
  b.innerHTML = ICONS.heart;
  if (hr.connected) b.classList.add('hr-on');
  b.setAttribute('aria-label', 'Heart-rate strap');
  return b;
}

/** Top row: week picker, sync state, strap; then eyebrow and the big title. */
function header(root, { eyebrow, title, sub, weekPicker }) {
  const bar = el('div', 'topbar');
  if (weekPicker) {
    const w = currentWeek();
    const wk = btn('chip-btn', null, openWeekPicker);
    wk.innerHTML = chevron(`Week ${w}`);
    wk.setAttribute('aria-label', `Week ${w}, change week`);
    bar.appendChild(wk);
  }
  bar.appendChild(el('span', 'spacer'));
  if (updateReady) {
    const up = btn('sync-pill update', null, () => flushSave().finally(() => location.reload()));
    up.innerHTML = '<i></i>Update';
    up.setAttribute('aria-label', 'New version ready, reload');
    bar.appendChild(up);
  }
  bar.appendChild(syncPillButton());
  bar.appendChild(hrButton());
  const chip = personChip();
  if (chip) bar.appendChild(chip);
  root.appendChild(bar);

  const head = el('div', 'page-head');
  if (eyebrow) head.appendChild(el('div', 'page-eyebrow', eyebrow));
  head.appendChild(el('h1', null, title));
  if (sub) head.appendChild(el('div', 'page-sub', sub));
  root.appendChild(head);
}

/** Only programs with a last set to failure have anything to cap. */
const hasRamp = () => E.PROGRAMS[programId()].style === 'repout';
function rampNote(w) {
  if (E.isDeloadWeek(w) || !hasRamp()) return '';
  const r = state.config.ramp;
  return r.enabled && w <= r.perWeekRir.length ? ` · Ramp ${r.perWeekRir[w - 1]} RIR` : '';
}

function openWeekPicker() {
  const items = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
    const done = days().filter((_, i) => isDayComplete(w, i)).length;
    items.push({
      value: w,
      label: `Week ${w}`,
      sub: weekLabel(w) + (done ? ` · ${done}/${days().length} done` : ''),
      tone: E.isDeloadWeek(w) ? 'deload' : null
    });
  }
  pickerSheet('Week', items, currentWeek(), (w) => {
    viewWeek = w;
    state.cycle.currentWeek = w;
    save();
    render();
  });
}

/* ---------- Workout ------------------------------------------------------ */

/* Each lift family gets one colour, used for its avatar, its current-set
   highlight and its charts, so a lift reads the same everywhere. */
const LIFT_COLOR = {
  squat: 'coral', squatAux1: 'coral', squatAux2: 'coral',
  bench: 'blue', benchAux1: 'blue', benchAux2: 'blue',
  deadlift: 'green', deadliftAux: 'green',
  ohp: 'yellow', ohpAux: 'yellow',
  back1: 'purple', back2: 'purple', back3: 'purple',
  nPec1: 'blue', nPec2: 'blue', nDelt1: 'yellow', nDelt2: 'yellow', nRow1: 'purple', nRow2: 'purple', nPull1: 'purple', nPull2: 'purple',
  nHip1: 'green', nHip2: 'green', nKnee1: 'coral', nKnee2: 'coral', nHam: 'green', nQuad: 'coral', nCalf1: 'coral', nCalf2: 'coral',
  nVan1: 'blue', nVan2: 'blue', nVan3: 'blue', nVan4: 'blue', nVan5: 'blue', nVan6: 'blue'
};
/** Programs whose upper back is a per-day pick (all but Linear Progression, which has back lifts). */
const upperBackOn = () => E.PROGRAMS[programId()].upperBackExtras !== false;
const slotKind = (id) => (isNovice() ? E.allSlots().find((x) => x.id === id)?.slot || '' : E.isMainLift(id) ? 'Main lift' : /^back\d$/.test(id) ? 'Back' : 'Auxiliary');

let activeItem = null;   // key of the exercise page that is open, e.g. 'lift:squat'

function initials(name) {
  const plain = (n) => {
    const words = String(n || '?').trim().split(/\s+/).filter(Boolean);
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
  };
  const mine = plain(name);
  // Bench Press and Block Pulls are both "BP": when another lift in use
  // shares the initials, fall back to the first two letters of the name.
  const clash = Object.values(state.config.lifts).some((l) =>
    Number(l.startTm) > 0 && l.name && l.name !== name && plain(l.name) === mine);
  return clash ? String(name).trim().slice(0, 2).toUpperCase() : mine;
}

/** How a free exercise (upper back, accessory) is loaded: your choice, else guessed from its name. */
const freeImplement = (name) => state.config.equipment?.[name] || E.implementFromName(name, false);

/**
 * A lift's avatar: a ring that fills as sets are done, around a drawing of
 * what the lift is loaded with. Without an implement (an upper back slot not
 * picked yet) it falls back to the name's initials.
 */
function avatar(name, color, pct, size, implement) {
  const a = el('span', `avatar c-${color}${size ? ` ${size}` : ''}`);
  a.style.setProperty('--p', String(Math.max(0, Math.min(1, pct || 0))));
  const glyph = implement && G.glyph(implement);
  if (glyph) {
    a.classList.add('has-glyph');
    a.dataset.implement = implement;
    a.insertAdjacentHTML('beforeend', glyph);
  } else {
    a.appendChild(el('span', null, initials(name)));
  }
  a.setAttribute('aria-hidden', 'true');
  return a;
}

/** The implement for an exercise item on the workout and history pages. */
const itemImplement = (it) => (it.implement ? it.implement : it.liftId ? implementOf(it.liftId) : it.optional ? null : freeImplement(it.name));

/**
 * Copy the plan's upper back and accessories into a workout. Runs when the
 * workout is opened, and again only if the plan changed since. Anything
 * already logged, or added just for this workout, stays as it is.
 */
function seedExtras(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  if (session.finishedAt) return;
  const plan = dayExtras()[dayIndex];
  if (!plan) return;
  const sig = JSON.stringify(plan);
  if (session.planSig === sig) return;
  const logged = (h) => !!h?.sets?.some((x) => x.done);
  const sized = (sets, n) => {
    const out = sets.slice();
    while (out.length < n) {
      const last = out[out.length - 1];
      out.push({ weight: null, reps: null, done: false, prevWeight: last?.prevWeight ?? null, prevReps: last?.prevReps ?? null });
    }
    while (out.length > n && !out[out.length - 1].done) out.pop();
    return out;
  };

  if (!logged(session.upperBack)) {
    const name = upperBackOn() ? plan.upperBack || '' : '';
    if ((session.upperBack?.name || '') !== name) {
      session.upperBack = { name, sets: name ? carryForward(week, dayIndex, 'upperBack', name, 3) : [] };
    }
  }

  const current = session.accessories || [];
  const keep = current.filter((a) => a.adhoc || logged(a));
  const next = [];
  for (const p of plan.accessories) {
    const n = Number(p.sets) || 3;
    const have = keep.find((k) => k.name === p.name);
    if (have) {
      keep.splice(keep.indexOf(have), 1);
      next.push({ ...have, target: p.reps, planned: true });
    } else {
      next.push({ name: p.name, target: p.reps, planned: true, sets: sized(carryForward(week, dayIndex, 'accessory', p.name, n), n) });
    }
  }
  session.accessories = next.concat(keep);
  session.planSig = sig;
  save();
}

/** Everything on a training day, in order: programmed lifts, upper back, accessories. */
function dayItems(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  if (!session.upperBack) session.upperBack = { name: '', sets: [] };
  const items = days()[dayIndex].lifts.map((liftId) => {
    const entry = ensureLiftEntry(week, dayIndex, liftId);
    const total = setCountFor(liftId, week);
    const done = entry.sets.slice(0, total).filter(handled).length;
    return { key: `lift:${liftId}`, kind: 'lift', liftId, name: entryName(liftId, entry), implement: otherImplement(liftId, entry), color: LIFT_COLOR[liftId] || 'blue', done, total };
  });
  const ub = session.upperBack;
  if (upperBackOn() || ub.name) items.push({
    key: 'ub', kind: 'ub', name: ub.name || 'Upper back', color: 'purple', holder: ub, optional: !ub.name,
    done: ub.sets.filter(handled).length, total: ub.name ? ub.sets.length : 0
  });
  session.accessories.forEach((acc, i) => {
    items.push({
      key: `acc:${i}`, kind: 'acc', index: i, name: acc.name || 'Accessory', color: 'teal', holder: acc,
      done: acc.sets.filter(handled).length, total: acc.sets.length
    });
  });
  // The two halves of a superset sit together, wherever the plan has them.
  for (const it of items.slice()) {
    const p = partnerOf(items, it);
    if (!p || items.indexOf(p) < items.indexOf(it)) continue;
    items.splice(items.indexOf(p), 1);
    items.splice(items.indexOf(it) + 1, 0, p);
  }
  return items;
}

/* Supersets: pairs of exercises done in turns, kept in the plan by lift or
   name. A set of one leads straight to the other; the rest comes after both. */
const pairId = (it) => (it.kind === 'lift' ? it.key : `name:${it.name}`);
function partnerOf(items, it) {
  const pair = it && (state.config.supersets || []).find((p) => p.includes(pairId(it)));
  return (pair && items.find((x) => x !== it && pair.includes(pairId(x)))) || null;
}
function setPartner(it, other) {
  const mine = pairId(it);
  const ids = [mine, other && pairId(other)];
  state.config.supersets = (state.config.supersets || []).filter((p) => !p.some((x) => ids.includes(x)));
  if (other) state.config.supersets.push(ids);
  save();
  render();
}
/**
 * After a set in a superset: true when the round is done and it is time to
 * rest. Otherwise the partner's turn has come, and its card is opened.
 */
function supersetTurn(week, dayIndex, key) {
  const items = dayItems(week, dayIndex);
  const it = items.find((x) => x.key === key);
  const p = partnerOf(items, it);
  if (!p) return true;
  const roundDone = p.done >= p.total || it.done <= p.done;
  // The one behind goes next; level again, the first of the pair starts the round.
  const go = !roundDone ? p : [it, p].sort((a, b) => a.done - b.done || items.indexOf(a) - items.indexOf(b)).find((x) => x.done < x.total);
  if (go && go.key !== activeItem) { activeItem = go.key; scrollToItem = go.key; turnGuard = Date.now() + COUNT_GUARD_MS; }
  return roundDone;
}

/** The exercise to go to next: the first one with sets left, skipping an unchosen upper back. */
function nextItem(items) {
  return items.find((it) => !it.optional && it.done < it.total) || null;
}

/** Open an exercise on the workout page: it expands and scrolls into view. */
function openItem(key) {
  activeItem = key;
  scrollToItem = key;
  view = 'today';
  render();
}

/** The full page for one exercise: the plan, warm-up, sets and history. */
function openDetails(key) {
  activeItem = key;
  view = 'exercise';
  render();
  window.scrollTo(0, 0);
}

let scrollToItem = null;
function scrollPendingItem() {
  if (!scrollToItem) return;
  const key = scrollToItem;
  scrollToItem = null;
  const node = document.querySelector(`[data-item="${CSS.escape(key)}"]`);
  if (node) node.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/**
 * After a set is logged: once every set of the open exercise is in, fold it
 * away and open the next one, so the page always shows what to do now.
 */
function advanceWorkout(week, dayIndex) {
  const items = dayItems(week, dayIndex);
  const open = items.find((it) => it.key === activeItem);
  if (open && (open.optional || open.done < open.total)) return;
  const pair = partnerOf(items, open);
  const next = pair && pair.done < pair.total ? pair : nextItem(items);
  if (next && next.key !== activeItem) {
    activeItem = next.key;
    scrollToItem = next.key;
  }
}

/** Centre button: straight to the next set of the workout that is due. */
function continueWorkout() {
  primeAudio();
  if (week0Active()) { openWeek0(); return; }
  // Already on a workout day: carry on with that one.
  let week = currentWeek();
  let dayIndex = activeDay;
  if (!['today', 'exercise'].includes(view) || isPast(week, dayIndex)) {
    const next = activeWorkout() || nextWorkout();
    if (!next) { view = 'home'; render(); return; }
    week = next.week;
    dayIndex = next.dayIndex;
    viewWeek = week;
    state.cycle.currentWeek = week;
    activeDay = dayIndex;
    save();
  }
  seedExtras(week, dayIndex);
  const item = nextItem(dayItems(week, dayIndex));
  if (item) openItem(item.key);
  else goToDay(week, dayIndex);
}

/* A past workout opens as a record: what was done, nothing to press but the
   way to correct it. Only while correcting does it look like a workout. */
let fixingPast = null;
const isFixing = (week, dayIndex) => fixingPast === sessionKey(week, dayIndex);

function correctPast(week, dayIndex) {
  goToDay(week, dayIndex);
  fixingPast = sessionKey(week, dayIndex);
  render();
  window.scrollTo(0, 0);
}

function renderPastRecord(root, week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const at = sessionTime(session);
  const stats = summariseSession(week, dayIndex);

  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'home'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back to home');
  bar.append(back, el('span', 'topbar-note past', 'Past workout'), el('span', 'spacer'), syncPillButton());
  root.appendChild(bar);

  const head = el('div', 'page-head');
  head.appendChild(el('h1', null, at ? fmtDate(new Date(at), { weekday: 'short', day: 'numeric', month: 'short' }) : 'Past workout'));
  head.appendChild(el('div', 'page-sub', `${days()[dayIndex].name}, week ${week}${session.finishedAt ? '' : ', not finished'}`));
  holdToReset(head, week, dayIndex);
  root.appendChild(head);

  const vol = stats.volume >= 1000 ? `${(stats.volume / 1000).toFixed(1)}<small> t</small>` : `${Math.round(stats.volume)}<small> ${esc(state.profile.units)}</small>`;
  const tiles = el('div', 'stat-tiles');
  tiles.innerHTML = `<div><b>${stats.duration}</b><span>Time</span></div><div><b>${stats.setsDone}</b><span>Sets</span></div><div><b>${vol}</b><span>Volume</span></div>`;
  root.appendChild(tiles);

  const list = el('section', 'card list record');
  for (const ex of sessionExercises(week, dayIndex)) {
    const done = ex.sets.filter((x) => x.done);
    const row = el('div', 'list-row static');
    row.appendChild(avatar(ex.name, ex.color, 0, 'small', itemImplement(ex)));
    const text = el('span', 'grow');
    text.innerHTML = `<b>${esc(ex.name)}</b><span>${esc(done.length ? setsText(done) : 'Not done')}</span>`;
    row.appendChild(text);
    list.appendChild(row);
  }
  root.appendChild(list);
  if (session.notes) root.appendChild(el('div', 'ex-note', session.notes));
  root.appendChild(btn('btn ghost block', 'Correct this workout', () => correctPast(week, dayIndex)));
  root.appendChild(el('p', 'muted small hold-hint', 'To reset this workout, hold the date at the top.'));
}

function renderToday(root) {
  const week = currentWeek();
  if (activeDay >= days().length) activeDay = 0;
  const day = days()[activeDay];
  watchPast(week, activeDay);
  const past = isPast(week, activeDay);
  if (past && !isFixing(week, activeDay)) { renderPastRecord(root, week, activeDay); return; }
  if (!past) seedExtras(week, activeDay);
  const items = dayItems(week, activeDay);
  const session = ensureSession(week, activeDay);
  const next = nextItem(items);
  // The open exercise: the one you chose, else whatever is next.
  if (activeItem == null || (activeItem !== '' && !items.some((it) => it.key === activeItem))) {
    activeItem = next ? next.key : '';
  }

  // One workout, one day: no day or week switching here. Back goes home.
  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'home'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back to home');
  bar.appendChild(back);
  const mins = session.startedAt && !session.finishedAt ? Math.floor((Date.now() - session.startedAt) / 60000) : null;
  const running = !past && sessionStarted(week, activeDay);
  bar.appendChild(el('span', `topbar-note ${past ? 'past' : running ? 'live' : 'idle'}`,
    past ? 'Correcting' : running ? `Active${mins != null && mins < 600 ? `, ${mins} min` : ''}` : 'Not started'));
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  bar.appendChild(hrButton());
  root.appendChild(bar);

  const head = el('div', 'page-head');
  head.appendChild(el('div', 'page-eyebrow', `${dayDateLabel(week, activeDay)} · ${weekLabel(week)}${rampNote(week)}`));
  const when = past && sessionTime(session);
  head.appendChild(el('h1', null, when ? `Correcting ${fmtDate(new Date(when), { day: 'numeric', month: 'short' })}` : `${day.name} · Week ${week}`));
  holdToReset(head, week, activeDay);
  root.appendChild(head);
  const note = pastNote(week, activeDay);
  if (note) root.appendChild(note);

  if (E.isDeloadWeek(week)) {
    const n = el('div', 'notice deload');
    n.innerHTML = '<b>Deload week.</b> Every set is a normal set at 60% of your training max, '
      + 'nothing to failure, and training maxes hold. Go easy on upper back and accessories too.';
    root.appendChild(n);
  }

  // The strap bar only earns its space when a strap can actually connect.
  if (hr.connected || H.bluetoothAvailability().usable) renderHrBar(root);

  root.appendChild(renderSessionCard(week, activeDay, items));

  const list = el('div', 'ex-stack');
  for (const it of items) {
    const card = exerciseCard(week, it, it.key === activeItem);
    list.appendChild(it.kind !== 'acc' || session.finishedAt ? card : swipeable(card, {
      handle: card.querySelector('.ex-card-head'),
      label: 'Delete',
      name: `${it.name} from today`,
      act: () => { session.accessories.splice(it.index, 1); activeItem = null; save(); render(); }
    }));
  }
  const add = btn('list-row add card', null, () => openAccessoryNameSheet('', (name) => {
    session.accessories.push({ name, adhoc: true, sets: carryForward(week, activeDay, 'accessory', name, 3) });
    save();
    openItem(`acc:${session.accessories.length - 1}`);
  }));
  add.innerHTML = `<span class="avatar ghost">${ICONS.plus}</span><span class="grow"><b>Add an exercise</b><span>Just for today</span></span>`;
  list.appendChild(add);
  root.appendChild(list);

  // Everything done: wrapping up is the one thing left.
  if (session.finishedAt) {
    root.appendChild(btn('btn cta done', 'Finished ✓ · See summary', () => openSummary(week, activeDay)));
  } else if (!next && items.some((it) => it.done > 0)) {
    const fin = btn('btn cta', null, () => toggleFinish(week, activeDay));
    fin.innerHTML = `${ICONS.check}<span>Finish workout</span>`;
    root.appendChild(fin);
  }

  const notesCard = el('section', 'card');
  notesCard.appendChild(el('h2', 'card-title', 'Notes'));
  const notes = el('textarea', 'text-input');
  notes.placeholder = 'How did it go?';
  notes.rows = 2;
  notes.value = session.notes || '';
  notes.onchange = () => { session.notes = notes.value; save(); };
  notesCard.appendChild(notes);
  if (next && !session.finishedAt && items.some((it) => it.done > 0)) {
    notesCard.appendChild(btn('btn ghost block', 'Finish workout early', () => toggleFinish(week, activeDay)));
  }
  root.appendChild(notesCard);
  // An emptied workout is in no list, so the way back to its old copy is here.
  if (session.resetAt && !running && !past && store.serverUrl && store.history) {
    const old = btn('link-btn', 'Earlier versions', () => openVersionsSheet(week, activeDay));
    old.style.cssText = 'display:block;margin:0 auto';
    root.appendChild(old);
  }
  setTimeout(scrollPendingItem, 30);
}

let openWarmup = null;      // a finished warm-up unfolded to look at or untick

/** One exercise on the workout page. Folded it is one line; open it is the work. */
function exerciseCard(week, it, open) {
  const complete = !it.optional && it.total > 0 && it.done >= it.total;
  const card = el('section', `card ex-card${open ? ' open' : ''}${complete ? ' is-done' : ''}`);
  card.dataset.item = it.key;
  const head = btn('ex-card-head', null, () => {
    activeItem = open ? '' : it.key;
    if (!open) scrollToItem = it.key;
    render();
  });
  head.setAttribute('aria-expanded', String(open));
  head.appendChild(avatar(it.optional ? 'Upper back' : it.name, it.color, it.total ? it.done / it.total : 0, null, itemImplement(it)));
  const text = el('span', 'grow');
  text.innerHTML = `<b>${esc(it.optional ? 'Upper back' : it.name)}</b><span>${esc(itemSub(week, it))}</span>`;
  head.appendChild(text);
  if (complete) {
    const ok = el('span', 'ex-ok');
    ok.innerHTML = ICONS.check;
    head.appendChild(ok);
  } else if (it.total) {
    head.appendChild(el('span', 'list-count', `${it.done}/${it.total}`));
  }
  const chev = el('span', `chev${open ? ' up' : ''}`);
  chev.innerHTML = ICONS.chevron;
  head.appendChild(chev);
  card.appendChild(head);
  if (!open) return card;

  const body = el('div', 'ex-card-body');
  if (it.kind === 'lift') liftCardBody(body, week, it);
  else freeCardBody(body, week, it);
  card.appendChild(body);
  return card;
}

function itemSub(week, it) {
  if (it.kind === 'lift') {
    const plan = liftPlan(it.liftId, week);
    return `${planLoad(plan)} · ${planLine(plan)}${pairNote(week, it)}`;
  }
  if (it.kind === 'ub' && it.optional) return 'Pick a row or pull-up';
  const target = it.holder?.target ? ` · ${it.holder.target} reps` : '';
  return `${it.total} sets${target} · beat last time${pairNote(week, it)}`;
}
function pairNote(week, it) {
  const p = partnerOf(dayItems(week, activeDay), it);
  return p ? ` · superset with ${p.name}` : '';
}

function liftCardBody(body, week, it) {
  const { liftId } = it;
  const plan = liftPlan(liftId, week);
  const entry = ensureLiftEntry(week, activeDay, liftId);
  body.appendChild(el('div', 'ex-meta', planMeta(liftId, week, plan)));

  const tools = el('div', 'chip-row');
  const setsBtn = btn('chip-btn', null, () => openSetCountPicker(week, activeDay, liftId));
  setsBtn.innerHTML = chevron(`${setCountFor(liftId, week)} sets`);
  // Novice sets come from its progression, and it has no max for a single to reset.
  if (!plan.novice && !plan.swapped) tools.appendChild(setsBtn);
  if (!plan.novice && !plan.swapped) tools.appendChild(btn(`chip-btn${entry.single8 ? ' on' : ''}`,
    entry.single8 ? `Single ${fmtWeight(entry.single8)}` : 'Single @8',
    () => openSingleSheet(week, activeDay, liftId)));
  tools.appendChild(btn(`chip-btn${entry.swap ? ' on' : ''}`, entry.swap ? 'Swapped' : 'Swap', () => openSwapSheet(week, activeDay, liftId)));
  commonTools(tools, week, it, entry, true);
  body.appendChild(tools);
  showNotes(body, it.name, entry);

  const started = entry.sets.some((x) => x.done);
  // Warm-up first on the main lifts: tick it off, then set 1 lights up.
  // Once done it stays as one line, also while the working sets go on.
  const ticks = entry.warmup || [];
  const ramp = !plan.swapped && warmupOn(liftId) ? warmupSets(plan.weight, liftId) : [];
  const warmDone = ramp.length > 0 && ramp.every((_, i) => ticks[i]);
  const warm = !started || warmDone ? ramp : [];
  const warmPending = !started && warm.length && !entry.warmupSkipped && warm.some((_, i) => !ticks[i]);

  const strip = liftLoadStrip(liftId, plan, entry, warmPending ? warm.find((_, i) => !ticks[i]).weight : null);
  if (strip) body.appendChild(strip);

  const list = el('section', `sets-list c-${it.color}`);
  if (warm.length && !entry.warmupSkipped) {
    const key = sessionKey(week, activeDay) + liftId;
    const open = !warmDone || openWarmup === key;
    const island = el('section', `warm-box c-${it.color}${warmDone ? ' is-done' : ''}`);
    const head = warmDone ? btn('warm-head', null, () => { openWarmup = open ? null : key; render(); }) : el('div', 'warm-head');
    head.innerHTML = `<span class="grow"><b>${warmDone ? 'Warm-up done' : 'Warm-up'}</b><span>${warm.length} sets, not counted</span></span>`
      + (warmDone ? `<span class="warm-ok">${ICONS.check}</span><span class="chev${open ? ' up' : ''}">${ICONS.chevron}</span>` : '');
    if (warmDone) head.setAttribute('aria-expanded', String(open));
    else head.appendChild(btn('link-btn', 'Skip warm-up', () => { entry.warmupSkipped = true; save(); render(); }));
    island.appendChild(head);
    body.appendChild(island);
    let claimedWarm = false;
    if (open) warm.forEach((x, i) => {
      const done = !!ticks[i];
      const st = done ? 'done' : (!claimedWarm ? (claimedWarm = true, 'next') : null);
      const per = loadingNote(x.weight, implementOf(liftId), false, plan.liftName);
      const toggle = () => {
        primeAudio();
        entry.warmup = warm.map((_, j) => (j === i ? !done : !!ticks[j]));
        // The first warm-up starts the workout; taking it back before any set undoes that.
        const session = ensureSession(week, activeDay);
        if (!done && !session.startedAt) session.startedAt = logTime();
        else if (done && !entry.warmup.some(Boolean) && !summariseSession(week, activeDay).setsDone) session.startedAt = null;
        save();
        render();
      };
      const row = setRow({
        label: `Warm-up ${i + 1}`,
        reps: { circle: done ? '✓' : String(x.reps), text: String(x.reps) },
        weight: fmtNum(x.weight),
        sub: per,
        state: st,
        id: `w${i}`,
        onTap: toggle,
        onOptions: toggle
      });
      row.classList.add('is-warmup');
      island.appendChild(row);
    });
  }
  let nextClaimed = !!warmPending;
  const claim = () => { if (nextClaimed) return false; nextClaimed = true; return true; };
  plan.sets.forEach((prescribed, i) => {
    list.appendChild(liftSetRow({ week, dayIndex: activeDay, liftId, entry, prescribed, index: i, plan }, claim));
  });
  entry.sets.slice(plan.sets.length).forEach((_, j) => {
    const i = plan.sets.length + j;
    list.appendChild(liftSetRow({
      week, dayIndex: activeDay, liftId, entry, index: i, plan,
      prescribed: { index: i + 1, kind: 'extra', weight: plan.weight, targetReps: plan.normalReps }
    }, claim));
  });
  body.appendChild(list);

  const row = el('div', 'ex-actions');
  const add = btn('add-pill', null, () => {
    entry.sets.push({ weight: null, reps: null, done: false, at: null });
    save();
    render();
  });
  add.innerHTML = `Add set ${ICONS.plus}`;
  row.appendChild(add);
  body.appendChild(row);
}

function freeCardBody(body, week, it) {
  const tools = el('div', 'chip-row');
  freeTools(tools, week, it);
  body.appendChild(tools);
  if (it.holder.name) showNotes(body, it.holder.name, it.holder);
  if (it.kind === 'ub' && !it.holder.name) {
    body.appendChild(el('div', 'card-note', 'Pick today\'s row or pull-up above, and last time\'s numbers carry forward.'));
    return;
  }
  body.append(...[freeLoadStrip(it.holder), freeSetList(week, it)].filter(Boolean));
  const row = el('div', 'ex-actions');
  row.appendChild(addFreeSetButton(it.holder));
  body.appendChild(row);
}

function toggleFinish(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const missing = session.finishedAt ? [] : liftsNeedingReason(week, dayIndex);
  if (missing.length) { openMissReasonSheet(week, dayIndex, missing, () => toggleFinish(week, dayIndex)); return; }
  const past = isPast(week, dayIndex);
  // Left open and finished days later: it ended with its last set, not now.
  const at = lastLogged(session);
  const stale = !past && at && Date.now() - at > RECENT_MS;
  session.finishedAt = session.finishedAt ? null : stale ? at : logTime(week, dayIndex);
  if (session.finishedAt) {
    if (!past) { captureSessionHr(week, dayIndex); stopRest(); }
    save();
    openSummary(week, dayIndex);
    return;
  }
  save();
  render();
}

/** Session at a glance: one bar per exercise, MacroFactor-style, plus totals. */
function renderSessionCard(week, dayIndex, items) {
  const stats = summariseSession(week, dayIndex);
  const counted = items.filter((it) => it.total);
  const total = Math.max(counted.reduce((a, it) => a + it.total, 0), stats.setsDone);

  const card = el('section', 'card session-card');
  const bars = el('div', 'bars');
  for (const it of counted) {
    const col = btn(`bar c-${it.color}`, null, () => openItem(it.key));
    col.style.setProperty('--p', String(it.total ? it.done / it.total : 0));
    col.innerHTML = `<span class="bar-track"><i></i></span><small>${esc(initials(it.name))}</small>`;
    col.setAttribute('aria-label', `${it.name}: ${it.done} of ${it.total} sets`);
    bars.appendChild(col);
  }
  card.appendChild(bars);

  const vol = stats.volume >= 10000 ? `${(stats.volume / 1000).toFixed(1)}<small> t</small>` : `${Math.round(stats.volume)}<small> ${esc(state.profile.units)}</small>`;
  const nums = el('div', 'session-nums');
  nums.innerHTML =
    `<div><b>${stats.setsDone}<small> / ${total}</small></b><span>Sets</span></div>`
    + `<div><b>${vol}</b><span>Volume</span></div>`
    + `<div><b>${stats.duration}</b><span>Time</span></div>`;
  card.appendChild(nums);
  return card;
}

function isDayComplete(week, dayIndex) {
  const day = days()[dayIndex];
  if (!day) return false;
  const session = state.sessions[sessionKey(week, dayIndex)];
  if (!session) return false;
  return day.lifts.every((liftId) => {
    const sets = session.lifts?.[liftId]?.sets || [];
    const want = setCountFor(liftId, week);
    return sets.length >= want && sets.slice(0, want).every(handled);
  });
}

/* ---------- Exercise page ------------------------------------------------ */

function renderExercisePage(root) {
  const week = currentWeek();
  const items = dayItems(week, activeDay);
  const idx = items.findIndex((it) => it.key === activeItem);
  if (idx < 0) { view = 'today'; renderToday(root); return; }
  watchPast(week, activeDay);
  if (isPast(week, activeDay) && !isFixing(week, activeDay)) { view = 'today'; renderToday(root); return; }
  const it = items[idx];

  // Top bar: back to the day, sync, strap
  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => openItem(it.key));
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back to the workout');
  bar.appendChild(back);
  const sess = state.sessions[sessionKey(week, activeDay)];
  const mins = sess?.startedAt && !sess.finishedAt ? Math.floor((Date.now() - sess.startedAt) / 60000) : null;
  bar.appendChild(el('span', 'topbar-note',
    `${days()[activeDay].name} · ${idx + 1} of ${items.length}${mins != null && mins < 600 ? ` · ${mins} min` : ''}`));
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  bar.appendChild(hrButton());
  root.appendChild(bar);

  const hero = el('div', 'ex-hero');
  hero.appendChild(avatar(it.name, it.color, it.total ? it.done / it.total : 0, 'big', itemImplement(it)));
  const title = el('div', 'ex-hero-text');
  title.appendChild(el('h1', null, it.optional ? 'Upper back' : it.name));
  root.appendChild(hero);
  hero.appendChild(title);

  const note = pastNote(week, activeDay);
  if (note) root.appendChild(note);
  if (it.kind === 'lift') renderLiftPage(root, title, week, it);
  else renderFreePage(root, title, week, it);

  root.appendChild(btn('btn ghost block', 'Back to the workout', () => openItem(it.key)));
}

function renderLiftPage(root, title, week, it) {
  const { liftId } = it;
  const plan = liftPlan(liftId, week);
  const entry = ensureLiftEntry(week, activeDay, liftId);
  title.appendChild(el('div', 'page-sub', planMeta(liftId, week, plan)));

  // Tools
  const tools = el('div', 'chip-row');
  const setsBtn = btn('chip-btn', null, () => openSetCountPicker(week, activeDay, liftId));
  setsBtn.innerHTML = chevron(`${setCountFor(liftId, week)} sets`);
  // Novice sets come from its progression, and it has no max for a single to reset.
  if (!plan.novice && !plan.swapped) tools.appendChild(setsBtn);
  if (!plan.novice && !plan.swapped) tools.appendChild(btn(`chip-btn${entry.single8 ? ' on' : ''}`,
    entry.single8 ? `Single ${fmtWeight(entry.single8)}` : 'Single @8',
    () => openSingleSheet(week, activeDay, liftId)));
  commonTools(tools, week, it, entry, false);
  root.appendChild(tools);

  // Before the first set, the plan and the warm-up lead. Once lifting, the
  // sets move to the top where the thumb is, and the plan drops below them.
  const started = entry.sets.some((x) => x.done);
  if (!started) {
    root.appendChild(sbsSaysCard(liftId, week, plan));
    const warm = !plan.swapped && warmupOn(liftId) ? warmupCard(liftId, plan.weight) : null;
    if (warm) root.appendChild(warm);
  }
  showNotes(root, it.name, entry);

  const strip = liftLoadStrip(liftId, plan, entry);
  if (strip) root.appendChild(strip);

  const list = el('section', `sets-list c-${it.color}`);
  let nextClaimed = false;
  const claim = () => { if (nextClaimed) return false; nextClaimed = true; return true; };
  plan.sets.forEach((prescribed, i) => {
    list.appendChild(liftSetRow({ week, dayIndex: activeDay, liftId, entry, prescribed, index: i, plan }, claim));
  });
  entry.sets.slice(plan.sets.length).forEach((_, j) => {
    const i = plan.sets.length + j;
    list.appendChild(liftSetRow({
      week, dayIndex: activeDay, liftId, entry, index: i, plan,
      prescribed: { index: i + 1, kind: 'extra', weight: plan.weight, targetReps: plan.normalReps }
    }, claim));
  });
  root.appendChild(list);

  const add = btn('add-pill', null, () => {
    entry.sets.push({ weight: null, reps: null, done: false, at: null });
    save();
    render();
  });
  add.innerHTML = `Add set ${ICONS.plus}`;
  root.appendChild(add);

  if (started) root.appendChild(sbsSaysCard(liftId, week, plan));
  renderLiftHistory(root, liftId, week);
}

/** What the program asks for today, and what the last set will do to the max. */
function sbsSaysCard(liftId, week, plan) {
  const card = el('section', 'card sbs-says');
  card.appendChild(el('span', 'eyebrow', 'SBS says'));
  card.appendChild(el('div', 'sbs-line', planLine(plan, true)));
  if (plan.swapped) {
    card.appendChild(el('div', 'card-note', `Same sets and reps as ${state.config.lifts[liftId].name}. That lift is left as if it wasn't trained this week.`));
    return card;
  }
  if (plan.novice) {
    card.appendChild(el('div', 'card-note', noviceAhead(liftId, week)));
    return card;
  }
  if (plan.deload) {
    card.appendChild(el('div', 'card-note', `Deload: ${Math.round(plan.intensity * 100)}% of your max, nothing near failure. Your max holds whatever you do.`));
    return card;
  }
  if (plan.rirCutoff != null) {
    const r = plan.setRange;
    card.appendChild(el('div', 'card-note', `Keep doing sets of ${plan.normalReps} until one is at ${plan.rirCutoff} reps in reserve or harder, then stop. `
      + `The number of sets, counting that one, moves next week's max:`));
    const tmS = trainingMax(liftId, week);
    const rowS = el('div', 'outcome-row');
    for (const n of [r.lower - 1, r.lower, r.upper, r.upper + 1]) {
      const f = E.setsToRirAdjustment(n).factor;
      const c = el('span', `outcome ${f > 0 ? 'up' : f < 0 ? 'down' : 'flat'}`);
      c.innerHTML = `<b>${n}${n === r.upper + 1 ? '+' : ''} sets</b><span>${f === 0 ? 'holds' : `${f > 0 ? '+' : ''}${(f * 100).toFixed(1)}%`}</span>`
        + `<small>${esc(fmtWeight(E.mround(tmS * (1 + f), 0.5)))}</small>`;
      rowS.appendChild(c);
    }
    card.appendChild(rowS);
    return card;
  }
  if (plan.rirTarget != null) {
    card.appendChild(el('div', 'card-note', `Do every set. On the last, rate how many more reps you had in you. ${plan.rirTarget} left is on target; more raises next week's max:`));
    const tmR = trainingMax(liftId, week);
    const rowR = el('div', 'outcome-row');
    const goal = plan.sets.length;
    for (const rir of [plan.rirTarget - 1, plan.rirTarget, plan.rirTarget + 2, plan.rirTarget + 5]) {
      if (rir < 0) continue;
      const f = E.lastSetRirAdjustment({ setsCompleted: goal, setGoal: goal, rir, rirTarget: plan.rirTarget }).factor;
      const c = el('span', `outcome ${f > 0 ? 'up' : f < 0 ? 'down' : 'flat'}`);
      c.innerHTML = `<b>${rir}${rir === plan.rirTarget + 5 ? '+' : ''} RIR</b><span>${f === 0 ? 'holds' : `${f > 0 ? '+' : ''}${(f * 100).toFixed(1)}%`}</span>`
        + `<small>${esc(fmtWeight(E.mround(tmR * (1 + f), 0.5)))}</small>`;
      rowR.appendChild(c);
    }
    card.appendChild(rowR);
    card.appendChild(el('div', 'card-note', 'Missing a set lowers the max 2%, two or more 5%, whatever the last set felt like.'));
    return card;
  }
  card.appendChild(el('div', 'card-note', plan.cap
    ? `Last set: stop ${plan.cap} short of failure. Reps decide next week's max:`
    : 'Last set: as many as you can. Reps decide next week\'s max:'));
  const t = plan.effectiveRepOut;
  const tm = trainingMax(liftId, week);
  const chips = el('div', 'outcome-row');
  for (const reps of [t - 1, t, t + 2, t + 4]) {
    if (reps < 1) continue;
    const f = E.trainingMaxAdjustment(reps, t).factor;
    const c = el('span', `outcome ${f > 0 ? 'up' : f < 0 ? 'down' : 'flat'}`);
    c.innerHTML = `<b>${reps}${reps === t + 4 ? '+' : ''}</b><span>${f === 0 ? 'holds' : `${f > 0 ? '+' : ''}${(f * 100).toFixed(1)}%`}</span>`
      + `<small>${esc(fmtWeight(E.mround(tm * (1 + f), 0.5)))}</small>`;
    chips.appendChild(c);
  }
  card.appendChild(chips);
  const prev = previousPerformance(liftId, week);
  if (prev) {
    card.appendChild(el('div', 'sbs-prev',
      `Week ${prev.week}: ${prev.reps} reps at ${fmtWeight(prev.weight)} against a target of ${prev.target}.`));
  }
  return card;
}

/**
 * Whether a lift shows warm-up sets. Main lifts do. Novice has none, so there
 * the first big lift of each day does. Any lift can be switched under More.
 */
function warmupOn(liftId) {
  const lift = state.config.lifts[liftId];
  if (isBodyweight(liftId)) return false;
  if (typeof lift?.warmup === 'boolean') return lift.warmup;
  if (!isNovice()) return E.isMainLift(liftId);
  return days().some((d) => d.lifts.find((id) => SLOT_PATTERN[id] && !isBodyweight(id)) === liftId);
}

const warmupOpen = new Set();

/**
 * Warm-up ramp to the working weight. Not part of SBS, which leaves warm-ups
 * to you; this is the usual bar, then roughly 50 / 70 / 85% with falling reps.
 */
function warmupSets(weight, liftId) {
  const bar = !liftId || (implementOf(liftId) === 'barbell' && !G.isTbar(state.config.lifts[liftId]?.name)) ? Number(state.profile.barWeight) || 0 : 0;
  const step = liftId ? stepFor(liftId) : Number(state.profile.rounding) || 2.5;
  const out = [];
  if (bar && weight - bar >= 10) out.push({ weight: bar, reps: 10 });
  for (const [pct, reps] of [[0.5, 5], [0.7, 3], [0.85, 2]]) {
    const w = liftId ? onStack(liftId, weight * pct, E.mround(weight * pct, step)) : E.mround(weight * pct, step);
    if (w > bar && w < weight && !out.some((x) => x.weight === w)) out.push({ weight: w, reps });
  }
  return out;
}

function warmupCard(liftId, weight) {
  const sets = warmupSets(weight, liftId);
  if (!sets.length) return null;
  const open = warmupOpen.has(liftId);
  const card = el('section', 'card warmup');
  const head = btn('warmup-head', null, () => {
    if (open) warmupOpen.delete(liftId); else warmupOpen.add(liftId);
    render();
  });
  head.setAttribute('aria-expanded', String(open));
  head.innerHTML = `<span class="grow"><b>Warm-up</b><span>${sets.map((x) => fmtNum(x.weight)).join(' → ')} ${esc(state.profile.units)}</span></span>`
    + `<span class="chev${open ? ' up' : ''}">${ICONS.chevron}</span>`;
  card.appendChild(head);
  if (open) {
    const list = el('div', 'warmup-list');
    for (const x of sets) {
      const per = loadingNote(x.weight, implementOf(liftId), true, state.config.lifts[liftId]?.name);
      const row = el('div', 'warmup-row');
      row.innerHTML = `<b>${x.reps} × ${fmtNum(x.weight)} <small>${esc(state.profile.units)}</small></b><span>${esc(per)}</span>`;
      list.appendChild(row);
    }
    card.appendChild(list);
    card.appendChild(el('div', 'card-note', 'A suggestion, not part of SBS, and not logged.'));
  }
  return card;
}

const historyOpen = new Set();

/** Every earlier week of this lift, with the best estimated 1RM charted. */
function renderLiftHistory(root, liftId, week) {
  const hist = liftHistory(liftId, week, entryName(liftId, liftEntryIn(week, liftId)));
  if (!hist.length) return;
  root.appendChild(el('h2', 'section-title', 'History'));
  const card = el('section', 'card hist');
  if (hist.length >= 2 && !isBodyweight(liftId)) {
    const chrono = hist.slice().reverse();
    const top = el('div', 'hist-chart-head');
    const first = chrono[0].best;
    const last = chrono[chrono.length - 1].best;
    top.innerHTML = `<span class="eyebrow">Best estimated 1RM</span><b>${esc(fmtWeight(Math.round(last * 10) / 10))}</b>`
      + `<span class="delta ${last > first ? 'up' : last < first ? 'down' : 'flat'}">${last >= first ? '+' : '−'}${fmtNum(Math.round(Math.abs(last - first) * 10) / 10)} since week ${chrono[0].week}</span>`;
    card.appendChild(top);
    card.appendChild(lineChart(chrono.map((h) => h.best), { wide: true }));
  }
  const all = historyOpen.has(liftId);
  for (const h of all ? hist : hist.slice(0, 4)) {
    card.appendChild(historyRow({
      title: `Week ${h.week}`,
      when: h.at ? fmtDate(new Date(h.at)) : '',
      detail: setsText(h.sets),
      factor: h.factor
    }));
  }
  if (hist.length > 4) {
    card.appendChild(btn('link-btn block', all ? 'Show less' : `Show all ${hist.length} weeks`, () => {
      if (all) historyOpen.delete(liftId); else historyOpen.add(liftId);
      render();
    }));
  }
  root.appendChild(card);
}

function previousPerformance(liftId, week) {
  for (let w = week - 1; w >= 1; w--) {
    const result = repOutResult(liftId, w);
    if (result?.kind === 'repout') {
      const plan = E.prescribe({
        trainingMax: trainingMax(liftId, w),
        week: w,
        isAux: !E.isMainLift(liftId),
        liftId,
        sets: setCountFor(liftId, w),
        rounding: stepFor(liftId)
      });
      return { week: w, weight: plan.weight, reps: result.reps, target: result.effectiveTarget };
    }
  }
  return null;
}

/** The same set of the same lift in the most recent earlier week it was done. */
function previousSet(liftId, week, index) {
  const entry = liftEntryIn(week, liftId);
  const name = entryName(liftId, entry);
  if (entry?.swap) {
    const s = lastDone(name, week, liftDayIn(week, liftId))?.sets[index];
    return s ? { weight: Number(s.weight) || 0, reps: Number(s.reps) } : null;
  }
  for (let w = week - 1; w >= 1; w--) {
    const e = liftEntryIn(w, liftId);
    const s = e && entryName(liftId, e) === name && e.sets?.[index];
    if (s?.done && s.reps != null) return { weight: Number(s.weight) || 0, reps: Number(s.reps), week: w };
  }
  return null;
}

/** Workouts before a given one, latest first, earlier cycles included. */
function sessionsBefore(week, dayIndex) {
  const order = (c, w, d) => c * 10000 + w * 10 + d;
  const here = order(cycleNo(), week, dayIndex);
  return Object.entries(state.sessions).map(([key, session]) => {
    const k = parseSessionKey(key);
    return k && { session, at: order(k.cycle, k.week, k.dayIndex) };
  }).filter((x) => x && x.at < here).sort((a, b) => b.at - a.at).map((x) => x.session);
}
/** The last time an exercise was done, in any slot: { sets } with the ticked ones, or null. */
function lastDone(name, week, dayIndex) {
  for (const s of sessionsBefore(week, dayIndex)) {
    const holders = Object.entries(s.lifts || {}).map(([id, e]) => (entryName(id, e) === name ? e : null))
      .concat([s.upperBack, ...(s.accessories || [])].filter((h) => h?.name === name));
    for (const h of holders) {
      const sets = (h?.sets || []).filter((x) => x.done && x.reps != null);
      if (sets.length) return { sets };
    }
  }
  return null;
}

/**
 * One set. The circle is the reps: tap it to log the set at its target, tap a
 * logged set to take a rep off. − and + do both ways; 0 is skipped. Holding
 * the row, or tapping its text, opens the options; swiping it left uncovers
 * Delete. Everything a gesture does is in the options too, for the keyboard.
 */
function setRow({ id, label, reps, weight, sub, state: st, repOut, onTap, onOptions, onDelete, deleteLabel, onStep, stepFrom }) {
  const row = el('div', 'set');
  if (st) row.classList.add(`is-${st}`);
  if (repOut) row.classList.add('is-repout');
  row.dataset.set = id;
  const logged = st === 'done' || st === 'skipped';

  const circle = btn('set-circle', null, onTap);
  circle.textContent = st === 'skipped' ? '0' : reps.circle;
  circle.setAttribute('aria-label', st === 'done' ? `${label}: ${reps.circle} reps done. Take one off`
    : st === 'skipped' ? `${label}: 0 reps, skipped` : `Log ${label.toLowerCase()}`);
  row.appendChild(circle);

  const body = btn('set-body', null, (ev) => (ev.target.closest('.set-reps') ? onTap() : onOptions()));
  body.innerHTML = `<span class="set-label">${esc(label)}</span>`
    + `<span class="set-main"><b class="set-reps">${esc(st === 'skipped' ? '0' : reps.text)}</b><i>×</i><b>${esc(weight)}</b>${weight === 'BW' ? '' : `<small>${esc(state.profile.units)}</small>`}</span>`
    + (sub ? `<span class="set-sub">${esc(sub)}</span>` : '');
  body.setAttribute('aria-label', `${label}: ${logged ? reps.circle : reps.text} reps at ${weight} ${state.profile.units}. Options`);
  row.appendChild(body);

  if (onStep) {
    const step = el('div', 'rep-step');
    const less = btn('rep-less', '−', () => onStep(-1));
    less.setAttribute('aria-label', `${label}: one rep fewer`);
    less.disabled = stepFrom <= (logged ? 0 : 1);
    const more = btn('rep-more', '+', () => onStep(1));
    more.setAttribute('aria-label', `${label}: one rep more`);
    step.append(less, more, el('small', null, 'reps'));
    row.appendChild(step);
  }
  onHold(row, onOptions);
  return onDelete ? swipeable(row, { label: deleteLabel || 'Delete', act: onDelete }) : row;
}

/* ---------- Correcting a set by tapping its reps ------------------------- */

const COUNT_GUARD_MS = 450;
let turnGuard = 0;          // nor one of the superset partner that took its place
let countGuard = 0;         // a double tap must not log a set and lower it
let advanceTimer = null;

/** The reps a row's − and + count from. */
const repsNow = (s, planned) => (s.skipped ? 0 : Number(s.reps ?? planned) || 0);

/**
 * − and + on a set. Before it is logged they set the reps the tick will log;
 * after that they correct it, and 0 means skipped.
 */
function stepReps(id, s, planned, by, label) {
  const from = repsNow(s, planned);
  const to = from + by;
  if (!handled(s)) {
    s.reps = Math.max(1, to);
    say(`${label}: ${s.reps} reps`);
    save();
    render();
    return;
  }
  if (to < 0) return;
  document.querySelector('.toast.undo')?.remove();
  if (s.skipped && s.weight == null) {
    // Skipped before it was ever lifted: back on the list, not one rep of nothing.
    delete s.skipped;
    Object.assign(s, { done: false, reps: null });
    say(`${label}: back to do`);
    countChanged();
    return;
  }
  Object.assign(s, { done: to > 0, reps: to > 0 ? to : null });
  if (to > 0) { delete s.skipped; if (!s.at) s.at = logTime(); } else s.skipped = true;
  say(to > 0 ? `${label}: ${to} reps` : `${label}: 0 reps, skipped`);
  countChanged();
}

/**
 * The equipment for one exercise, once above its sets, loaded for the set
 * that is next. Tap it for the breakdown. Nothing for bodyweight.
 */
function loadStrip(name, implement, weight) {
  const pic = weight != null ? G.small(implement, weight, state.profile, name) : '';
  if (!pic) return null;
  const b = btn('load-strip', null, () => openLoadSheet(weight, implement, name));
  const note = loadingNote(weight, implement, false, name);
  b.innerHTML = `${pic}<span class="grow"><b>${esc(fmtWeight(weight))}</b><span>${esc(note)}</span></span><span class="chev">${ICONS.chevron || ''}</span>`;
  b.setAttribute('aria-label', `${name}: ${E.IMPLEMENT_LABELS[implement]}, ${fmtWeight(weight)}, ${note}. Show how to load it`);
  return b;
}
function liftLoadStrip(liftId, plan, entry, warmWeight) {
  const i = plan.sets.findIndex((_, n) => !handled(entry.sets[n]));
  const weight = warmWeight ?? (i < 0 ? plan.weight : setWeight(entry, i, plan.sets[i].weight));
  return loadStrip(plan.liftName, plan.implement, weight);
}

/**
 * The weight a set will be done at: its own, else the one you changed to
 * earlier in this workout, else the plan's. Changing it once is enough.
 */
function setWeight(entry, index, planned) {
  const own = entry.sets[index]?.weight;
  if (own != null) return own;
  for (let i = index - 1; i >= 0; i--) {
    const s = entry.sets[i];
    if (s?.done && s.weight != null) return s.weight;
  }
  return planned;
}
/** The same for an exercise without a plan: this workout first, then last time. */
function freeNext(holder, index) {
  const s = holder.sets[index] || {};
  const before = holder.sets.slice(0, Math.max(0, index)).filter((x) => x.done).pop();
  const changed = before && (before.prevWeight == null || Number(before.weight) !== Number(before.prevWeight));
  return {
    weight: s.weight ?? (changed ? before.weight : s.prevWeight) ?? before?.weight ?? null,
    reps: s.reps ?? s.prevReps ?? before?.reps ?? null
  };
}
function freeLoadStrip(holder) {
  const at = holder.sets.findIndex((x) => !handled(x));
  const w = Number(freeNext(holder, at < 0 ? holder.sets.length - 1 : at).weight);
  return holder.name && w > 0 ? loadStrip(holder.name, freeImplement(holder.name), w) : null;
}

/** Tap on a set that is already logged: one rep off. At 0 it is skipped, and + brings it back. */
function countReps(id, logged, label) {
  if (Date.now() < countGuard) return;
  if (logged.skipped) { toast('Already 0. Use + to add reps.', 2000); return; }
  stepReps(id, logged, null, -1, label);
}
function countChanged() {
  save();
  invalidateTm();
  advanceSoon();
  render();
}

/**
 * A tap that finishes an exercise leaves it open for a moment, so the reps can
 * still be corrected with the next tap. Then it folds and the next one opens.
 */
function advanceSoon() {
  clearTimeout(advanceTimer);
  const at = `${currentWeek()}-${activeDay}:${activeItem}`;
  advanceTimer = setTimeout(() => {
    if (view !== 'today' || at !== `${currentWeek()}-${activeDay}:${activeItem}` || $('#sheet').classList.contains('open')) return;
    const was = activeItem;
    advanceWorkout(currentWeek(), activeDay);
    if (activeItem !== was) render();
  }, 2500);
}

function liftSetRow(o, claim) {
  const { entry, prescribed, index, plan, liftId, week } = o;
  const logged = entry.sets[index] || (entry.sets[index] = { weight: null, reps: null, done: false, at: null });
  const isRepOut = prescribed.kind === 'repout';
  const isRir = prescribed.kind === 'rir';
  const weight = setWeight(entry, index, prescribed.weight);
  const target = isRepOut ? `${prescribed.targetReps}+` : String(prescribed.targetReps ?? '—');
  const repsText = logged.reps != null ? String(logged.reps) : target;
  const st = logged.done ? 'done' : logged.skipped ? 'skipped' : (claim() ? 'next' : null);

  const prev = previousSet(liftId, week, index);
  const subParts = [];
  if (prev) subParts.push(`last ${prev.reps} × ${loadText(prev.weight)}`);

  const id = `${week}-${o.dayIndex}:${liftId}:${index}`;
  const label = `${isRepOut || isRir ? 'Last set' : prescribed.kind === 'extra' ? 'Extra set' : `Set ${prescribed.index}`}`;
  return setRow({
    id,
    label: `${label}${logged.skipped ? ' · skipped' : ''}`,
    reps: { circle: logged.done ? String(logged.reps ?? '✓') : repsText, text: repsText },
    weight: weight == null && plan.ask ? '—' : !Number(weight) && plan.implement === 'bodyweight' ? 'BW' : plan.implement === 'bodyweight' ? `+${fmtNum(weight)}` : fmtNum(weight),
    sub: isRir ? [`@ ${prescribed.targetRir} RIR${logged.rir != null ? ` · you rated ${logged.rir}` : ''}`, ...subParts].join(' · ') : subParts.join(' · '),
    state: st,
    repOut: isRepOut || isRir,
    stepFrom: repsNow(logged, prescribed.targetReps),
    onStep: (by) => stepReps(id, logged, prescribed.targetReps, by, label),
    onOptions: () => openLiftSetSheet(o),
    onDelete: () => (canDeleteLiftSet(o) ? deleteLiftSet(o) : clearLiftSet(o)),
    deleteLabel: canDeleteLiftSet(o) ? 'Delete' : 'Clear',
    onTap: () => {
      if (handled(logged)) { countReps(id, logged, label); return; }
      if (Date.now() < turnGuard) return;
      primeAudio();
      if (weight == null && plan.ask) { openLiftSetSheet(o); return; }
      // The last set's reps move the training max, so they are never guessed:
      // ticking it asks for the count instead of assuming the target.
      if ((isRepOut && logged.reps == null) || (isRir && logged.rir == null)) { openLiftSetSheet(o); return; }
      countGuard = Date.now() + COUNT_GUARD_MS;
      completeLiftSet({ ...o, tapped: true }, weight, logged.reps ?? prescribed.targetReps ?? null);
      if (plan.rirCutoff != null && !(Number(entry.cutoffAt) > 0)) openCutoffSheet(o);
    }
  });
}

/** One line of how a weight is made up, for a set row's subtitle. */
function loadingNote(weight, implement, lower = false, name = '') {
  const w = Number(weight) || 0;
  if (implement === 'dumbbell') return `${fmtNum(w)} ${state.profile.units} per hand`;
  if (implement === 'machine' || implement === 'cable') {
    if (stackOf(name, implement)) return `pin at ${fmtWeight(E.stackNearest(w, stackOf(name, implement)) ?? w)}`;
    const plan = E.stackPlan(w, state.profile.stackStep);
    return `pin at plate ${plan.pin}`;
  }
  if (implement === 'bodyweight') return lower ? 'bodyweight' : 'Bodyweight';
  if (G.isTbar(name)) return `${fmtNum(w)} ${state.profile.units} on the end`;
  const bar = Number(state.profile.barWeight) || 0;
  if (w <= bar) return lower ? 'empty bar' : 'Empty bar';
  return `${fmtNum((w - bar) / 2)} ${state.profile.units} / side`;
}

/* How to make the weight being typed into the set editor, in one line. */
function loadingDetail(weight, implement, name) {
  const w = Number(weight) || 0;
  if (implement === 'dumbbell') {
    const step = E.incrementFor('dumbbell', state.profile.increments, state.profile.rounding);
    const plan = E.dumbbellPlan(w, step);
    return `${fmtNum(w)} per hand · ${fmtNum(w * 2)} ${state.profile.units} in total`
      + (plan.ok ? '' : ` (rack has no ${fmtNum(w)}: nearest ${fmtNum(plan.nearest)})`);
  }
  if (implement === 'machine' || implement === 'cable') {
    const own = stackOf(name, implement);
    if (own) {
      const near = E.stackNearest(w, own);
      return own.includes(w) ? `Pin at ${fmtWeight(w)}` : near == null ? 'Outside the weights you chose' : `Not on this machine: nearest ${fmtWeight(near)}`;
    }
    const plan = E.stackPlan(w, state.profile.stackStep);
    return plan.pin === 0 ? 'Nothing on the stack'
      : `Pin at plate ${plan.pin}${plan.ok ? '' : ` (between plates: nearest ${fmtNum(plan.nearest)})`}`;
  }
  const bar = Number(state.profile.barWeight) || 0;
  if (w <= bar && !G.isTbar(name)) return 'Bar only';
  const p = G.platesOn(name, w, state.profile);
  return `${G.isTbar(name) ? 'On the end' : 'Per side'}: ${p.plates.join(' + ') || '—'}${p.ok ? '' : ` (+${p.leftover} unloadable)`}`;
}

function completeLiftSet(o, weight, reps, rir) {
  const { entry, index, prescribed, plan, liftId } = o;
  const logged = entry.sets[index];
  const past = isPast(o.week, o.dayIndex);
  const at = logTime(o.week, o.dayIndex);
  logged.weight = weight;
  logged.reps = reps;
  if (rir != null) logged.rir = rir;
  logged.done = true;
  delete logged.skipped;
  logged.at = at;
  if (!entry.swap && !entry.name) entry.name = state.config.lifts[liftId]?.name;
  const session = ensureSession(o.week, o.dayIndex);
  if (!session.startedAt) session.startedAt = at;
  invalidateTm();
  if (!past && supersetTurn(o.week, o.dayIndex, `lift:${liftId}`)) startRest({
    exerciseKind: restKind(liftId),
    setKind: prescribed.kind === 'repout' || prescribed.kind === 'rir' ? 'repout' : 'normal',
    liftName: plan.liftName,
    setNo: prescribed.index
  });
  save();
  invalidateTm();
  if (o.tapped) advanceSoon(); else advanceWorkout(o.week, o.dayIndex);
  render();
}

/**
 * Deleting a planned set makes today one set shorter. The program's last set
 * stays: its reps move the training max, and without it an ordinary set would
 * be judged as the last one. The same goes for programs that fix or count the
 * sets themselves. Those sets can be cleared instead.
 */
function canDeleteLiftSet(o) {
  if (o.prescribed.kind === 'extra') return true;
  const count = setCountFor(o.liftId, o.week);
  if (o.entry?.swap) return false;
  return ['repout', 'lastSetRir'].includes(E.PROGRAMS[programId()].style) && o.index < count - 1 && count > 2;
}
function deleteLiftSet(o) {
  const count = setCountFor(o.liftId, o.week);
  o.entry.sets.splice(o.index, 1);
  if (o.prescribed.kind !== 'extra') o.entry.setCount = count - 1;
  save();
  invalidateTm();
  render();
}
function clearLiftSet({ entry, index }) {
  const logged = entry.sets[index];
  Object.assign(logged, { weight: null, reps: null, done: false, at: null });
  delete logged.rir;
  delete logged.skipped;
  if (Number(entry.cutoffAt) >= index + 1) delete entry.cutoffAt;
  save();
  invalidateTm();
  render();
}

/**
 * Skip the set that is due. Skipping a set of a program lift leaves it
 * incomplete, so the app asks why, once per lift and workout: too hard counts
 * as the workbook's missed-set result, out of time leaves the max where it was
 * (the workbook's blank-cell case). Deload weeks move nothing, so no question.
 */
function skipLiftSet(o) {
  const { entry, index, week, dayIndex, liftId } = o;
  const logged = entry.sets[index] || (entry.sets[index] = { weight: null, reps: null, done: false, at: null });
  logged.skipped = true;
  save();
  invalidateTm();
  // Ask once the lift has nothing left to do, so skipping one set and lifting the rest asks nothing.
  const want = setCountFor(liftId, week);
  const rest = entry.sets.slice(0, want);
  const over = rest.length >= want && rest.every(handled);
  if (over && liftsNeedingReason(week, dayIndex).includes(liftId)) { openMissReasonSheet(week, dayIndex, [liftId]); return; }
  advanceWorkout(week, dayIndex);
  render();
}

/** What a reason does to a lift, in its program's words, for the sheet. */
function missReasonEffect(reason) {
  if (reason === 'time') return 'Your max stays where it was, as if this lift wasn\'t done this week.';
  const style = E.PROGRAMS[programId()].style;
  if (style === 'novice') return 'The program repeats this week\'s sets, reps and weight next time.';
  if (style === 'setsToRir') return 'The sets you did count as your total, so fewer than planned lowers your max.';
  if (style === 'lastSetRir') return 'Counted as sets missed: 1 short lowers your max 2%, 2 or more 5%.';
  return 'Counted as a missed last set: your max drops 5%, as for falling 2+ reps short.';
}

/** Ask why each listed lift is incomplete. Then carry on with the workout, or `after`. */
function openMissReasonSheet(week, dayIndex, liftIds, after) {
  const session = ensureSession(week, dayIndex);
  const queue = liftIds.slice();
  const ask = () => {
    const liftId = queue.shift();
    if (!liftId) { closeSheet(); if (after) after(); else { advanceWorkout(week, dayIndex); render(); } return; }
    const entry = session.lifts?.[liftId];
    const name = state.config.lifts[liftId]?.name || liftId;
    openSheet(`${name} not finished`, (panel) => {
      panel.appendChild(el('div', 'sheet-lead', 'Why didn\'t you finish it? This decides what the program does with this week.'));
      const pick = (reason) => { entry.missReason = reason; save(); invalidateTm(); ask(); };
      const hard = btn('btn block big', null, () => pick('hard'));
      hard.innerHTML = `<b>It was too hard</b><small>${esc(missReasonEffect('hard'))}</small>`;
      hard.classList.add('reason-btn');
      panel.appendChild(hard);
      const time = btn('btn ghost block big', null, () => pick('time'));
      time.innerHTML = `<b>I ran out of time</b><small>${esc(missReasonEffect('time'))}</small>`;
      time.classList.add('reason-btn');
      panel.appendChild(time);
      panel.appendChild(el('small', 'advice-src', 'Source: each SBS workbook\'s own rule for missed sets and for a lift left blank'));
    });
  };
  ask();
}

/** Program lifts left incomplete in a workout with no reason given yet. */
function liftsNeedingReason(week, dayIndex) {
  if (E.isDeloadWeek(week)) return [];
  const session = state.sessions[sessionKey(week, dayIndex)];
  return (days()[dayIndex]?.lifts || []).filter((liftId) => {
    const entry = session?.lifts?.[liftId];
    if (!entry?.sets?.some((x) => x.done || x.skipped) || entry.missReason || entry.swap) return false;
    if (Number(entry.cutoffAt) > 0) return false;
    const want = setCountFor(liftId, week);
    const style = E.PROGRAMS[programId()].style;
    // Novice repeats the week either way, and a rep-out program reads only the last set.
    if (style === 'novice') return false;
    if (style === 'repout') return !entry.sets[want - 1]?.done;
    return entry.sets.slice(0, want).filter((x) => x.done).length < want;
  });
}

/**
 * Sets-to-RIR: after each set, was it at the cutoff? Yes ends the lift and
 * fixes the set count that moves the max; no puts up another set.
 */
function openCutoffSheet(o) {
  const { entry, index, plan, liftId, week, dayIndex } = o;
  const n = index + 1;
  const tm = trainingMax(liftId, week);
  const stop = E.setsToRirAdjustment(n);
  openSheet(`Set ${n} done`, (panel) => {
    panel.appendChild(el('div', 'sheet-lead', `Was that set at ${plan.rirCutoff} reps in reserve or harder?`));
    const yes = btn('btn repout block big', `Yes, stop at ${n} set${n === 1 ? '' : 's'}`, () => {
      entry.cutoffAt = n;
      entry.setCount = n;
      while (entry.sets.length > n && !entry.sets[entry.sets.length - 1].done) entry.sets.pop();
      closeSheet(); save(); invalidateTm(); advanceWorkout(week, dayIndex); render();
    });
    panel.appendChild(yes);
    panel.appendChild(el('div', 'card-note', `${stop.label}: training max ${fmtWeight(tm)} → ${fmtWeight(tm * (1 + stop.factor))}.`));
    const more = btn('btn ghost block big', 'No, another set', () => {
      if (setCountFor(liftId, week) <= n) entry.setCount = n + 1;
      ensureLiftEntry(week, dayIndex, liftId);
      closeSheet(); save(); invalidateTm(); openItem(`lift:${liftId}`);
    });
    more.style.marginTop = '10px';
    panel.appendChild(more);
  });
}

/** Weight and reps for a programmed lift's set. */
function openLiftSetSheet(o) {
  const { entry, index, prescribed, plan, liftId, week } = o;
  const logged = entry.sets[index];
  const isRepOut = prescribed.kind === 'repout';
  const prev = previousSet(liftId, week, index);
  const count = setCountFor(liftId, week);
  const step = plan.step;
  const bodyweight = plan.implement === 'bodyweight';

  openSetEditor({
    eyebrow: isRepOut || prescribed.kind === 'rir' ? 'Last set' : (prescribed.kind === 'extra' ? 'Extra set' : `Set ${prescribed.index} of ${count}`),
    title: plan.liftName,
    lead: prescribed.kind === 'rir'
      ? `${prescribed.targetReps} reps, then rate the reps left: target ${prescribed.targetRir} RIR`
      : isRepOut
      ? (plan.cap
        ? `Stop ${plan.cap} short of failure, target ${prescribed.targetReps}+`
        : `To failure, target ${prescribed.targetReps}+`)
      : `Plan ${prescribed.targetReps ?? '—'} × ${prescribed.weight == null ? (bodyweight ? 'bodyweight' : 'a weight you choose') : fmtWeight(prescribed.weight)}`,
    weight: setWeight(entry, index, prescribed.weight),
    bodyweight,
    needWeight: plan.ask,
    step,
    chips: [
      { label: `−${fmtNum(step * 2)}`, delta: -step * 2 },
      bodyweight ? { label: 'None', value: 0, accent: true } : prescribed.weight == null ? null : { label: 'Plan', value: prescribed.weight, accent: true },
      prev && prev.weight ? { label: `Last ${fmtNum(prev.weight)}`, value: prev.weight } : null,
      { label: `+${fmtNum(step * 2)}`, delta: step * 2 }
    ].filter(Boolean),
    stack: plan.stack,
    loading: plan.implement,
    loadingName: plan.liftName,
    reps: logged.reps ?? (isRepOut ? null : prescribed.targetReps ?? null),
    targetReps: prescribed.targetReps,
    repOut: isRepOut ? { liftId, week, target: plan.effectiveRepOut } : null,
    rir: prescribed.kind === 'rir' ? { liftId, week, target: prescribed.targetRir, goal: count, value: logged.rir ?? null } : null,
    done: logged.done,
    review: o.review,
    removable: canDeleteLiftSet(o),
    onLog: (w, r, rir) => {
      if (o.review && !logged.done) {
        // Fixing a past workout: mark it done without starting a rest timer.
        Object.assign(logged, { weight: w, reps: r, done: true, at: logged.at || o.at || logTime(week, o.dayIndex) });
        delete logged.skipped;
        if (rir != null) logged.rir = rir;
        save();
        invalidateTm();
        render();
      } else if (logged.done) {
        logged.weight = w;
        logged.reps = r;
        if (rir != null) logged.rir = rir;
        save();
        invalidateTm();
        render();
      } else {
        completeLiftSet(o, w, r, rir);
      }
    },
    onSkip: () => skipLiftSet(o),
    onClear: () => clearLiftSet(o),
    onRemove: () => deleteLiftSet(o)
  });
}

function openSetCountPicker(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const current = setCountFor(liftId, week);
  const base = setsFor(liftId);
  const items = [];
  for (let n = 2; n <= 8; n++) {
    // Set n becomes the last set. One already lifted as an ordinary set can't
    // be: its few reps would be read as a failed last set and lower the max.
    const taken = n < current && handled(entry.sets[n - 1]);
    items.push({ value: n, label: `${n} sets`, disabled: taken,
      sub: taken ? `Set ${n} is already logged as a normal set` : n === base ? 'Program default' : `${n - 1} normal + last set` });
  }
  pickerSheet(`${state.config.lifts[liftId].name} sets`, items, current, (n) => {
    entry.setCount = n === base && !entry.sets.some(handled) ? null : n;
    // Drop empty, unticked rows past the new count; logged ones stay as extras.
    while (entry.sets.length > n) {
      const last = entry.sets[entry.sets.length - 1];
      if (last.done || last.weight != null || last.reps != null) break;
      entry.sets.pop();
    }
    ensureLiftEntry(week, dayIndex, liftId);
    save();
    invalidateTm();
    render();
  }, 'This session only. The last set is always the rep-out.');
}

/* ---------- Upper back + accessories ------------------------------------ */

function renderFreePage(root, title, week, it) {
  const holder = it.holder;
  title.appendChild(el('div', 'page-sub', it.kind === 'ub'
    ? 'Upper back · no set progression, beat last time'
    : `Accessory${holder.target ? ` · ${holder.target} reps` : ''} · beat last time`));

  const tools = el('div', 'chip-row');
  freeTools(tools, week, it);
  root.appendChild(tools);

  if (it.kind === 'ub' && !holder.name) {
    root.appendChild(el('div', 'notice', 'Two or three upper back sessions a week. Pick today\'s exercise above, '
      + 'and last time\'s numbers carry forward.'));
    return;
  }

  root.append(...[freeLoadStrip(holder), freeSetList(week, it)].filter(Boolean));
  root.appendChild(addFreeSetButton(holder));

  const hist = namedHistory(holder.name, sessionKey(week, activeDay));
  if (hist.length) {
    root.appendChild(el('h2', 'section-title', 'History'));
    const card = el('section', 'card hist');
    for (const h of hist.slice(0, 5)) {
      card.appendChild(historyRow({
        title: `Week ${h.week} · ${days()[h.dayIndex]?.name || ''}`,
        when: h.at ? fmtDate(new Date(h.at)) : '',
        detail: setsText(h.sets)
      }));
    }
    root.appendChild(card);
  }
}

/** Choose, rename or drop an upper back or accessory exercise. */
function freeTools(tools, week, it) {
  const session = ensureSession(week, activeDay);
  const holder = it.holder;
  if (it.kind === 'ub') {
    const pick = btn(`chip-btn${holder.name ? '' : ' on'}`, null, () => {
      if (holder.name && holder.sets.some((x) => x.done)) { startedAlert(holder.name); return; }
      const items = [{ value: '', label: 'None this session' }]
        .concat(E.UPPER_BACK_OPTIONS.map((n) => ({ value: n, label: n })));
      pickerSheet('Upper back', items, holder.name, (name) => {
        holder.name = name;
        // Another exercise brings its own numbers, not the ones from the one before it.
        if (holder.name && !holder.sets.some(handled)) holder.sets = carryForward(week, activeDay, 'upperBack', holder.name, 3);
        if (!holder.name) holder.sets = holder.sets.filter((s) => s.done);
        save();
        render();
      });
    });
    pick.innerHTML = chevron(holder.name || 'Choose exercise');
    tools.appendChild(pick);
  } else {
    const lifted = holder.sets.some((x) => x.done);
    tools.appendChild(btn('chip-btn', lifted ? 'Rename' : 'Swap', () => openAccessoryNameSheet(holder.name, (name) => {
      if (name === holder.name) return;
      holder.name = name;
      if (!holder.sets.some(handled)) holder.sets = carryForward(week, activeDay, 'accessory', name, holder.sets.length || 3);
      save(); render();
    })));
    tools.appendChild(btn('chip-btn danger', 'Remove', () => openConfirmSheet(
      `Remove ${holder.name || 'this exercise'} from today?`,
      'Its sets for this workout go too. Your program is not changed.',
      () => { session.accessories.splice(it.index, 1); activeItem = null; save(); view = 'today'; render(); },
      'Remove'
    )));
  }
  if (holder.name) commonTools(tools, week, it, holder, view === 'today');
  if (holder.name) {
    const current = freeImplement(holder.name);
    const gear = btn('chip-btn', null, () => pickerSheet(`${holder.name} · equipment`,
      E.IMPLEMENTS.map((i) => ({ value: i, label: E.IMPLEMENT_LABELS[i] })), current, (v) => {
        state.config.equipment = { ...(state.config.equipment || {}), [holder.name]: v };
        save();
        render();
      }, 'Decides the drawing and the loading help. Remembered for this exercise.'));
    gear.innerHTML = chevron(E.IMPLEMENT_LABELS[current]);
    tools.appendChild(gear);
  }
}

function freeSetList(week, it) {
  const holder = it.holder;
  const label = holder.name || 'Accessory';
  const list = el('section', `sets-list c-${it.color}`);
  let nextClaimed = false;
  holder.sets.forEach((s, i) => {
    const { weight: w, reps: r } = freeNext(holder, i);
    const st = s.done ? 'done' : s.skipped ? 'skipped' : (!nextClaimed ? (nextClaimed = true, 'next') : null);
    const open = () => openFreeSetSheet(holder, i, label);
    const id = `${week}-${activeDay}:${it.key}:${i}`;
    list.appendChild(setRow({
      id,
      onDelete: holder.sets.length > 1 ? () => deleteFreeSet(holder, i) : () => clearFreeSet(holder, i),
      deleteLabel: holder.sets.length > 1 ? 'Delete' : 'Clear',
      label: `Set ${i + 1}${s.skipped ? ' · skipped' : ''}`,
      reps: { circle: s.done ? String(s.reps) : (r != null ? String(r) : '—'), text: r != null ? String(r) : '—' },
      weight: w != null ? loadText(w) : '—',
      sub: s.prevWeight != null || s.prevReps != null
        ? `last ${s.prevReps ?? '—'} × ${s.prevWeight != null ? loadText(s.prevWeight) : '—'}`
        : (holder.target ? `Aim for ${holder.target} reps` : 'No previous numbers'),
      state: st,
      stepFrom: repsNow(s, r),
      onStep: (by) => stepReps(id, s, r, by, `Set ${i + 1}`),
      onOptions: open,
      onTap: () => {
        if (handled(s)) { countReps(id, s, `Set ${i + 1}`); return; }
        if (Date.now() < turnGuard) return;
        primeAudio();
        // Nothing to go on yet: ask rather than log an empty set.
        if (w == null || r == null) { open(); return; }
        countGuard = Date.now() + COUNT_GUARD_MS;
        completeFreeSet(holder, i, w, r, label, true);
      }
    }));
  });
  return list;
}

function addFreeSetButton(holder) {
  const add = btn('add-pill', null, () => {
    const last = holder.sets[holder.sets.length - 1];
    holder.sets.push({
      weight: null, reps: null, done: false,
      prevWeight: last?.weight ?? last?.prevWeight ?? null,
      prevReps: last?.reps ?? last?.prevReps ?? null
    });
    save();
    render();
  });
  add.innerHTML = `Add set ${ICONS.plus}`;
  return add;
}

function accessoryNames() {
  const names = new Set();
  for (const s of Object.values(state.sessions)) for (const a of s.accessories || []) if (a.name) names.add(a.name);
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Choose a previously used accessory with one tap, or type a new one. */
/** Say what is missing under the field, and put the cursor there. */
function needName(input) {
  if (input.getAttribute('aria-invalid') !== 'true') {
    input.setAttribute('aria-invalid', 'true');
    const msg = el('div', 'field-error', 'Type a name first.');
    msg.setAttribute('role', 'alert');
    input.after(msg);
    input.addEventListener('input', () => { msg.remove(); input.removeAttribute('aria-invalid'); }, { once: true });
  }
  input.focus();
}
function openAccessoryNameSheet(current, onPick) {
  openSheet(current ? 'Another exercise' : 'Add accessory', (panel) => {
    const input = el('input', 'text-input');
    input.placeholder = 'Exercise name';
    input.value = current || '';
    input.autocapitalize = 'words';
    const go = btn('btn primary block', current ? 'Save' : 'Add', () => {
      const name = input.value.trim();
      if (!name) { needName(input); return; }
      closeSheet();
      onPick(name);
    });
    input.onkeydown = (ev) => { if (ev.key === 'Enter') go.click(); };
    const used = accessoryNames().filter((n) => n !== current);
    if (used.length) {
      panel.appendChild(el('div', 'eyebrow', 'Recent'));
      const list = el('div', 'chip-row wrap');
      for (const n of used) list.appendChild(btn('chip-btn', n, () => { closeSheet(); onPick(n); }));
      panel.appendChild(list);
      panel.appendChild(el('div', 'eyebrow', 'Or type a new one'));
    }
    panel.appendChild(input);
    go.style.marginTop = '12px';
    panel.appendChild(go);
    if (!used.length) setTimeout(() => input.focus(), 250);
  });
}

function deleteFreeSet(holder, i) {
  holder.sets.splice(i, 1);
  save();
  render();
}
function clearFreeSet(holder, i) {
  Object.assign(holder.sets[i], { weight: null, reps: null, done: false });
  delete holder.sets[i].skipped;
  save();
  render();
}

function completeFreeSet(holder, i, weight, reps, label, tapped) {
  const s = holder.sets[i];
  const past = isPast(currentWeek(), activeDay);
  const at = logTime();
  s.weight = weight;
  s.reps = reps;
  s.done = true;
  delete s.skipped;
  s.at = at;
  const session = ensureSession(currentWeek(), activeDay);
  if (!session.startedAt) session.startedAt = at;
  const items = dayItems(currentWeek(), activeDay);
  const key = items.find((x) => x.holder === holder)?.key;
  if (!past && supersetTurn(currentWeek(), activeDay, key)) startRest({ exerciseKind: 'accessory', setKind: 'normal', liftName: label, setNo: i + 1 });
  save();
  if (tapped) advanceSoon(); else advanceWorkout(currentWeek(), activeDay);
  render();
}

function openFreeSetSheet(holder, i, label, review) {
  const s = holder.sets[i];
  const unitStep = state.profile.units === 'kg' ? 1 : 2.5;
  const next = freeNext(holder, i);
  const implement = freeImplement(holder.name);
  openSetEditor({
    eyebrow: `Set ${i + 1}`,
    title: label,
    lead: s.prevWeight != null || s.prevReps != null
      ? `Last time ${s.prevReps ?? '—'} × ${s.prevWeight == null ? '—' : Number(s.prevWeight) === 0 ? 'bodyweight' : fmtWeight(s.prevWeight)}`
      : 'No previous numbers yet.',
    weight: next.weight ?? 0,
    bodyweight: implement === 'bodyweight',
    step: unitStep,
    stack: stackOf(holder.name, implement),
    loading: implement,
    loadingName: holder.name,
    chips: [
      { label: '−5', delta: -5 },
      s.prevWeight != null ? { label: `Last ${fmtNum(s.prevWeight)}`, value: s.prevWeight, accent: true } : null,
      { label: '+5', delta: 5 }
    ].filter(Boolean),
    reps: next.reps,
    targetReps: s.prevReps ?? null,
    done: s.done,
    review,
    removable: holder.sets.length > 1,
    onLog: (w, r) => {
      if (s.done || review) { Object.assign(s, { weight: w, reps: r, done: true }); delete s.skipped; save(); render(); }
      else completeFreeSet(holder, i, w, r, label);
    },
    onSkip: () => { s.skipped = true; save(); advanceWorkout(currentWeek(), activeDay); render(); },
    onClear: () => clearFreeSet(holder, i),
    onRemove: () => deleteFreeSet(holder, i)
  });
}

/** Pull the same exercise's numbers forward from the most recent session. */
function carryForward(week, dayIndex, slot, name, fallbackSets) {
  for (const session of sessionsBefore(week, dayIndex)) {
    const source = [slot === 'upperBack' ? session.upperBack : null, ...(session.accessories || []), session.upperBack].find((a) => a?.name === name);
    if (source?.sets?.length) {
      return source.sets.map((s) => ({
        weight: null, reps: null, done: false,
        prevWeight: s.weight ?? s.prevWeight ?? null,
        prevReps: (s.done ? s.reps : null) ?? s.prevReps ?? null
      }));
    }
  }
  return Array.from({ length: fallbackSets }, () => ({ weight: null, reps: null, done: false }));
}

/** Turn a big number into a field, for a weight that is many taps away. Takes a comma or a point. */
function typeNumber(out, value, onValue, onDone) {
  if (out.querySelector('input')) return;
  const input = el('input');
  input.type = 'text';
  input.inputMode = 'decimal';
  input.enterKeyHint = 'done';
  input.autocomplete = 'off';
  input.value = value ? fmtNum(value) : '';
  input.setAttribute('aria-label', 'Weight');
  out.innerHTML = '';
  out.appendChild(input);
  const read = () => Number(input.value.trim().replace(',', '.'));
  // Kept as you type: on iOS a tap on Log does not always leave the field first.
  input.oninput = () => { const v = read(); if (input.value.trim() && v >= 0 && v < 2000) onValue(v); };
  input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); } };
  input.onblur = () => { input.onblur = null; input.remove(); onDone(); };
  input.focus();
  input.select();
}

/* ---------- What every exercise can do: rest, notes, superset, skip -------- */

const REST_CHOICES = [30, 45, 60, 75, 90, 105, 120, 150, 180, 210, 240, 300];

/** The chips lifts and accessories share. */
function commonTools(tools, week, it, holder, history) {
  const own = ownRest(it.name);
  tools.appendChild(btn(`chip-btn${own != null ? ' on' : ''}`,
    own == null ? 'Rest' : own ? `Rest ${H.formatSec(own)}` : 'No timer', () => openRestSheet(it)));
  tools.appendChild(btn(`chip-btn${holder.notes || lastingNote(it.name) ? ' on' : ''}`, 'Note', () => openNoteSheet(it, holder)));
  if (history) tools.appendChild(btn('chip-btn', 'History', () => openDetails(it.key)));
  tools.appendChild(btn('chip-btn', 'More', () => openMoreSheet(week, it, holder)));
}

function openRestSheet(it) {
  const usual = usualRest({ exerciseKind: it.liftId ? restKind(it.liftId) : 'accessory', setKind: 'normal' });
  const own = ownRest(it.name);
  pickerSheet('Rest time', [
    { value: 'usual', label: 'Usual', sub: `${H.formatSec(usual)}, sooner with a heart-rate strap` },
    { value: 0, label: 'No timer' },
    ...REST_CHOICES.map((s) => ({ value: s, label: H.formatSec(s) }))
  ], own == null ? 'usual' : own, (v) => {
    const by = { ...(state.config.restBy || {}) };
    if (v === 'usual') delete by[it.name]; else by[it.name] = v;
    state.config.restBy = by;
    save();
    render();
  }, `Kept for ${it.name}, from the next set on.`);
}

const lastingNote = (name) => state.config.exNotes?.[name] || '';
function showNotes(root, name, holder) {
  for (const text of [lastingNote(name), holder.notes]) if (text) root.appendChild(el('div', 'ex-note', text));
}
function openNoteSheet(it, holder) {
  openSheet(it.name, (panel) => {
    const field = (label, value, placeholder) => {
      const wrap = el('label', 'note-field');
      wrap.appendChild(el('span', 'eyebrow', label));
      const ta = el('textarea', 'text-input');
      ta.rows = 3;
      ta.value = value || '';
      ta.placeholder = placeholder;
      wrap.appendChild(ta);
      panel.appendChild(wrap);
      return ta;
    };
    const always = field('Every time', lastingNote(it.name), 'Seat height, grip, pin position');
    const today = field('This workout', holder.notes, 'How it went today');
    panel.appendChild(btn('btn primary block', 'Save', () => {
      const all = { ...(state.config.exNotes || {}) };
      if (always.value.trim()) all[it.name] = always.value.trim(); else delete all[it.name];
      state.config.exNotes = all;
      holder.notes = today.value.trim();
      save(); closeSheet(); render();
    }));
  });
}

function openMoreSheet(week, it, holder) {
  const items = dayItems(week, activeDay);
  const partner = partnerOf(items, it);
  const others = items.filter((x) => x !== it && x.name && !x.optional && x.key !== it.key);
  const lift = it.liftId && state.config.lifts[it.liftId];
  const list = [];
  if (partner) list.push({ value: 'single', label: `End the superset with ${partner.name}` });
  else if (others.length) list.push({ value: 'pair', label: 'Superset with…', sub: 'Do the two in turns and rest after both' });
  if (lift && !holder.swap && !isBodyweight(it.liftId)) {
    list.push({ value: 'warm', label: warmupOn(it.liftId) ? 'Hide warm-up sets' : 'Show warm-up sets', sub: 'Remembered for this exercise' });
  }
  if (it.done < it.total) list.push({ value: 'skip', label: it.done ? 'Skip the sets that are left' : 'Skip this exercise', sub: 'Only today. + on a set brings it back' });
  if (!list.length) { toast('Nothing left to change for this exercise.'); return; }
  pickerSheet(it.name, list, null, (v) => {
    if (v === 'skip') skipRest(week, it, holder);
    else if (v === 'warm') { lift.warmup = !warmupOn(it.liftId); save(); render(); }
    else if (v === 'single') setPartner(it, null);
    else pickerSheet(`Superset ${it.name} with`, others.map((x) => ({ value: x.key, label: x.name })), null,
      (key) => setPartner(it, others.find((x) => x.key === key)), 'Remembered in your plan until you end it.');
  });
}

/** Mark every set not done yet as skipped, with a way back. */
function skipRest(week, it, holder) {
  if (it.liftId) ensureLiftEntry(week, activeDay, it.liftId);
  const open = holder.sets.filter((s) => !handled(s));
  const reps = open.map((s) => s.reps);
  for (const s of open) Object.assign(s, { skipped: true, done: false, reps: null });
  countChanged();
  undoToast(`${it.name} skipped`, () => {
    open.forEach((s, i) => { delete s.skipped; s.reps = reps[i]; });
    activeItem = it.key;
    save(); invalidateTm(); render();
  });
}

/* ---------- Swap a lift: today, or from now on ----------------------------- */

const startedAlert = (name) => alertSheet('Already started', `You logged sets of ${name} in this workout. Swipe those sets away first, or finish them and swap next time.`);
function openSwapSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const lift = state.config.lifts[liftId];
  const now = entryName(liftId, entry);
  if (entry.sets.some((x) => x.done)) {
    startedAlert(now);
    return;
  }
  const today = dayItems(week, dayIndex).map((x) => x.name);
  const items = E.alternativesFor(liftId).filter((n) => n !== now).map((n) => ({
    value: n, label: n,
    sub: n === lift.name ? 'Your planned exercise' : today.includes(n) ? 'Already in this workout' : null,
    disabled: n !== lift.name && today.includes(n)
  }));
  if (entry.swap) items.sort((a, b) => (b.value === lift.name) - (a.value === lift.name));
  pickerSheet(`Instead of ${now}`, items, null, (name) => {
    if (name === lift.name) { delete entry.swap; invalidateTm(); save(); render(); return; }
    const once = () => { entry.swap = name; delete entry.warmup; invalidateTm(); save(); render(); };
    if (isPast(week, dayIndex)) { once(); return; }
    openSheet(name, (panel) => {
      panel.appendChild(el('div', 'sheet-lead', `Just today keeps ${lift.name} in your plan, exactly where it was.`));
      panel.appendChild(btn('btn primary block big', 'Just today', () => { closeSheet(); once(); }));
      const taken = E.PROGRAMS[programId()].uniqueNames !== false && E.allSlots().find((s) => s.id !== liftId && state.config.lifts[s.id]?.name === name && hasTm(s.id));
      if (taken) panel.appendChild(el('div', 'card-note', `${name} is already in your plan, so it can only stand in for today.`));
      else {
        const b = btn('btn ghost block big', 'From now on', () => { closeSheet(); delete entry.swap; replaceLift(liftId, name); });
        b.style.marginTop = '10px';
        panel.appendChild(b);
      }
    });
  }, 'The exercises the SBS sheet lists for this spot.');
}

/**
 * Put another exercise in a slot. It asks where the new one starts first, and
 * changes nothing until that is saved. What was logged keeps its own name.
 */
function replaceLift(liftId, name) {
  const lift = state.config.lifts[liftId];
  const bw = isNovice() && E.implementFromName(name) === 'bodyweight';
  const apply = () => {
    for (const s of Object.values(state.sessions)) {
      const e = s.lifts?.[liftId];
      if (e && !e.name && !e.swap && e.sets?.some((x) => x.done)) e.name = lift.name;
    }
    lift.name = name;
    if (isNovice()) lift.bodyweight = bw;
    // A different exercise is loaded differently; the guess starts over.
    lift.implement = E.implementFromName(name, bw);
    delete lift.warmup;
    invalidateTm();
  };
  if (!hasTm(liftId)) { apply(); save(); render(); return; }
  askLiftValue(liftId, {
    name, bw, step: E.incrementFor(E.implementFromName(name, bw), state.profile.increments, state.profile.rounding),
    value: bw === isBodyweight(liftId) ? liftValue(liftId) : null,
    onSave: (v) => { if (v > 0) { apply(); setLiftValue(liftId, v); } }
  });
}

/** A lift's working weight, reps or max, to change. It counts from its next workout on. */
function openValueSheet(liftId) {
  askLiftValue(liftId, {
    name: state.config.lifts[liftId].name, bw: isBodyweight(liftId), step: stepFor(liftId), value: liftValue(liftId),
    onSave: (v) => setLiftValue(liftId, v),
    onClear: hasTm(liftId) ? () => setLiftValue(liftId, null) : null
  });
}
function askLiftValue(liftId, { name, bw, step, value, onSave, onClear }) {
  const week = openWeek(liftId);
  const note = [
    bw ? 'Reps you can do for 3 sets: somewhat hard, still comfortable.'
      : isNovice() ? 'A weight you can lift for 3 sets of 8 that still feels fairly comfortable.'
        : `${week > 1 ? 'Training' : 'Starting'} max. Start low: the program corrects it within a couple of weeks.`,
    isNovice() && week > 1 ? 'It starts again at 3 sets.' : '',
    week > 1 ? `Counts from week ${week}; what you logged stays as it is.` : ''
  ].filter(Boolean).join(' ');
  openNumberSheet({
    title: name,
    note,
    value: value || (bw ? 5 : isNovice() ? 20 : E.isMainLift(liftId) ? 60 : 40),
    step: bw ? 1 : step,
    jumps: bw ? [-2, -1, 1, 2] : [-10, -5, 5, 10],
    unit: bw ? 'reps' : state.profile.units,
    clearLabel: onClear ? 'Leave this exercise out' : null,
    onSave,
    onClear
  });
}

/** Novice: what finishing every set today leads to. */
function noviceAhead(liftId, week) {
  const next = noviceStep(liftId, noviceState(liftId, week), true);
  return `Finish every set and next time is ${noviceText(next)}. Miss reps and this one repeats.`;
}
const noviceText = (st) => `${st.sets} × ${st.reps}${st.weight == null ? '' : ` at ${fmtWeight(st.weight)}`}`;

/* ---------- Set editor sheet -------------------------------------------- */

/**
 * The one place numbers get entered while training. Weight moves with big
 * − / + buttons and jump chips; reps are a grid of buttons. A last set has no
 * reps preselected, so its count is always a deliberate tap, and it previews
 * what that count does to next week's training max.
 */
function openSetEditor(cfg) {
  let weight = Number(cfg.weight) || 0;
  let reps = cfg.reps == null ? null : Number(cfg.reps);
  let rir = cfg.rir ? cfg.rir.value : null;

  openSheet(cfg.title, (panel) => {
    const lead = el('div', 'sheet-lead');
    lead.innerHTML = `<span class="tag ${cfg.repOut ? 'repout' : 'main'}">${esc(cfg.eyebrow.toUpperCase())}</span> ${esc(cfg.lead)}`;
    panel.appendChild(lead);

    // Weight. On a last set the weight is almost always the plan and the reps
    // are what matter, so it shrinks to one row to keep everything on screen.
    const wBox = el('div', `editor-box${cfg.repOut || cfg.rir ? ' compact' : ''}`);
    wBox.appendChild(el('div', 'eyebrow', 'Weight'));
    const wRow = el('div', 'big-stepper');
    const wOut = btn('big-value typed', null, () => typeNumber(wOut, weight, (v) => setW(v), () => paint()));
    // A machine with its own weights steps through those, not by a fixed amount.
    const move = (dir) => setW(cfg.stack ? E.stackMove(weight, cfg.stack, dir, cfg.step) : weight + dir * cfg.step);
    const minus = btn('step-btn', '−', () => move(-1));
    const plus = btn('step-btn', '+', () => move(1));
    minus.setAttribute('aria-label', cfg.stack ? 'Next lighter weight' : `Weight down ${fmtNum(cfg.step)}`);
    plus.setAttribute('aria-label', cfg.stack ? 'Next heavier weight' : `Weight up ${fmtNum(cfg.step)}`);
    wRow.append(minus, wOut, plus);
    wBox.appendChild(wRow);
    const chips = el('div', 'jump-row');
    for (const c of (cfg.chips || []).filter((x) => !cfg.stack || x.delta == null)) {
      chips.appendChild(btn(`jump${c.accent ? ' accent' : ''}`, c.label,
        () => setW(c.value != null ? Number(c.value) : weight + c.delta)));
    }
    if (!cfg.repOut && !cfg.rir) wBox.appendChild(chips);
    const platesLine = el('div', 'editor-foot');
    if (cfg.loading && E.IMPLEMENT_GRAPHIC[cfg.loading] && !cfg.repOut && !cfg.rir) wBox.appendChild(platesLine);
    panel.appendChild(wBox);

    // Reps
    const rBox = el('div', 'editor-box');
    const rHead = el('div', 'eyebrow split');
    rHead.innerHTML = `<span>Reps</span>${cfg.targetReps != null ? `<span>Target ${esc(cfg.targetReps)}${cfg.repOut ? '+' : ''}</span>` : ''}`;
    rBox.appendChild(rHead);
    const grid = el('div', 'rep-grid');
    const target = cfg.targetReps != null ? Number(cfg.targetReps) : 8;
    // Fifteen buttons around the target keep the grid to three rows.
    let first = Math.max(1, target - 6);
    if (reps != null && reps < first) first = Math.max(1, reps - 2);
    if (reps != null && reps > first + 14) first = Math.max(1, reps + 2 - 14);
    let repBtns = [];
    // A last set can run well past the grid; the arrows slide it ten reps.
    const shift = el('div', 'rep-shift');
    const fewer = btn('chip-btn', '‹ Fewer', () => { first = Math.max(1, first - 10); drawGrid(); paint(); });
    const more = btn('chip-btn', 'More ›', () => { first += 10; drawGrid(); paint(); });
    shift.append(fewer, more);
    function drawGrid() {
      grid.innerHTML = '';
      repBtns = [];
      for (let n = first; n <= first + 14; n++) {
        const b = btn('rep', String(n), () => { reps = n; paint(); });
        if (n === target) b.classList.add('target');
        repBtns.push(b);
        grid.appendChild(b);
      }
      fewer.disabled = first <= 1;
    }
    drawGrid();
    rBox.appendChild(grid);
    rBox.appendChild(shift);
    const preview = el('div', 'tm-preview');
    if (cfg.repOut) rBox.appendChild(preview);
    panel.appendChild(rBox);

    // Last-set RIR programs: how many more reps were left in the set.
    let rirBtns = [];
    if (cfg.rir) {
      const xBox = el('div', 'editor-box');
      const xHead = el('div', 'eyebrow split');
      xHead.innerHTML = `<span>Reps left in the tank</span><span>Target ${esc(cfg.rir.target)}</span>`;
      xBox.appendChild(xHead);
      const xRow = el('div', 'rep-grid rir-grid');
      for (let n = 0; n <= 8; n++) {
        const b = btn('rep', n === 8 ? '8+' : String(n), () => { rir = n; paint(); });
        if (n === cfg.rir.target) b.classList.add('target');
        rirBtns.push(b);
        xRow.appendChild(b);
      }
      xBox.appendChild(xRow);
      xBox.appendChild(preview);
      panel.appendChild(xBox);
    }

    // Actions
    const logBtn = btn(`btn ${cfg.repOut || cfg.rir ? 'repout' : 'primary'} block big sticky`, '', () => {
      if (reps == null || (cfg.rir && rir == null)) return;
      closeSheet();
      cfg.onLog(weight, reps, cfg.rir ? rir : undefined);
    });
    panel.appendChild(logBtn);

    const canSkip = !cfg.done && !cfg.review;
    if (cfg.done || canSkip || cfg.removable) {
      const row = el('div', 'btn-row');
      if (canSkip) row.appendChild(btn('btn ghost', 'Skip set', () => { closeSheet(); cfg.onSkip(); }));
      if (cfg.done) row.appendChild(holdBtn('btn ghost', 'Clear set', () => { closeSheet(); cfg.onClear(); }));
      if (cfg.removable) row.appendChild(holdBtn('btn ghost danger', 'Delete set', () => { closeSheet(); cfg.onRemove(); }));
      panel.appendChild(row);
    }

    function setW(v) {
      weight = Math.max(0, Math.round(v * 100) / 100);
      paint();
    }

    function paint() {
      if (!wOut.querySelector('input')) {
        wOut.innerHTML = cfg.bodyweight && !weight ? '<span class="bw">Bodyweight</span>' : `${cfg.bodyweight ? '+' : ''}${fmtNum(weight)}<small> ${esc(state.profile.units)}</small>`;
        wOut.setAttribute('aria-label', `${fmtNum(weight)} ${state.profile.units}. Type a weight`);
      }
      if (cfg.loading) platesLine.textContent = loadingDetail(weight, cfg.loading, cfg.loadingName);
      repBtns.forEach((b, i) => b.setAttribute('aria-pressed', reps === first + i ? 'true' : 'false'));
      if (cfg.repOut) {
        if (reps == null) {
          preview.innerHTML = '<span class="delta flat">?</span><div><b>Pick the reps you got</b><span>It sets next week\'s training max.</span></div>';
        } else {
          const tm = trainingMax(cfg.repOut.liftId, cfg.repOut.week);
          const next = E.nextTrainingMax({
            trainingMax: tm, week: cfg.repOut.week, repsAchieved: reps,
            repOutTarget: cfg.repOut.target, rounding: stepFor(cfg.repOut.liftId)
          });
          const d = reps - cfg.repOut.target;
          const verdict = d > 0 ? `Beat target by ${d}` : d === 0 ? 'Hit target' : `Missed target by ${-d}`;
          const cls = next.factor > 0 ? 'up' : next.factor < 0 ? 'down' : 'flat';
          preview.innerHTML = `<span class="delta ${cls}">${next.factor > 0 ? '+' : ''}${(next.factor * 100).toFixed(1)}%</span>`
            + `<div><b>${verdict}</b><span>Training max ${fmtWeight(tm)} → ${fmtWeight(next.trainingMax)}</span></div>`;
        }
      }
      if (cfg.rir) {
        rirBtns.forEach((b, i) => b.setAttribute('aria-pressed', rir === i ? 'true' : 'false'));
        if (cfg.rir.preview) {
          preview.innerHTML = cfg.rir.preview(rir);
        } else if (rir == null) {
          preview.innerHTML = '<span class="delta flat">?</span><div><b>How many more could you have done?</b><span>It sets next week\'s training max.</span></div>';
        } else {
          const tm = trainingMax(cfg.rir.liftId, cfg.rir.week);
          const adj = E.lastSetRirAdjustment({ setsCompleted: cfg.rir.goal, setGoal: cfg.rir.goal, rir, rirTarget: cfg.rir.target });
          const cls = adj.factor > 0 ? 'up' : adj.factor < 0 ? 'down' : 'flat';
          preview.innerHTML = `<span class="delta ${cls}">${adj.factor > 0 ? '+' : ''}${(adj.factor * 100).toFixed(1)}%</span>`
            + `<div><b>${esc(adj.label)}</b><span>Training max ${fmtWeight(tm)} → ${fmtWeight(tm * (1 + adj.factor))}</span></div>`;
        }
      }
      const action = cfg.done ? 'Save' : 'Log';
      const needRir = cfg.rir && rir == null;
      logBtn.textContent = cfg.needWeight && !weight ? 'Set a weight' : reps == null ? 'Pick reps' : needRir ? 'Rate the reps left' : `${action} ${cfg.bodyweight ? (weight ? `BW +${fmtNum(weight)}` : 'BW') : fmtNum(weight)} × ${reps}${cfg.rir ? `${cfg.rir.unit ? `, ${rir} ${cfg.rir.unit}` : ` @ ${rir} RIR`}` : ''}`;
      logBtn.disabled = reps == null || needRir || !!(cfg.needWeight && !weight);
    }
    paint();
  });
}

function summariseSession(week, dayIndex) {
  return summariseSessionOf(state.sessions[sessionKey(week, dayIndex)]);
}

function summariseSessionOf(session) {
  let setsDone = 0;
  let volume = 0;
  const times = [];
  const walk = (sets) => {
    for (const s of sets || []) {
      if (!s.done) continue;
      setsDone++;
      volume += (Number(s.weight) || 0) * (Number(s.reps) || 0);
      if (s.at) times.push(s.at);
    }
  };
  if (session) {
    for (const entry of Object.values(session.lifts || {})) walk(entry.sets);
    walk(session.upperBack?.sets);
    for (const acc of session.accessories || []) walk(acc.sets);
    if (session.startedAt) times.push(session.startedAt);
    if (session.finishedAt) times.push(session.finishedAt);
  }
  // Time in the gym: a gap of over two hours is a workout left open, not a long rest.
  times.sort((a, b) => a - b);
  const minutes = Math.round(times.reduce((sum, t, i) => { const gap = i ? t - times[i - 1] : 0; return sum + (gap < 2 * 3600000 ? gap : 0); }, 0) / 60000);
  return {
    setsDone,
    volume,
    duration: minutes ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}` : '—'
  };
}

function captureSessionHr(week, dayIndex) {
  if (!hr.sessionSamples.length) return;
  const samples = hr.sessionSamples;
  state.hrSessions[sessionKey(week, dayIndex)] = {
    avg: Math.round(samples.reduce((a, b) => a + b, 0) / samples.length),
    peak: Math.max(...samples),
    samples: samples.length,
    readiness: hr.readiness?.rmssd ?? null
  };
  hr.sessionSamples = [];
  save();
}

/* ---------- Program overview -------------------------------------------- */

function renderProgram(root) {
  const week = currentWeek();
  header(root, { eyebrow: E.PROGRAMS[programId()].deloads === false ? PROGRAM_INFO[programId()].name : '21 weeks · 3 blocks', title: 'Program', weekPicker: true });

  days().forEach((day, i) => {
    const head = el('div', 'section-row');
    head.appendChild(el('h2', 'section-title', `${day.name} · ${dayDateLabel(week, i)}`));
    if (isDayComplete(week, i)) head.appendChild(el('span', 'tag done', 'DONE'));
    root.appendChild(head);

    const card = el('section', 'card list');
    for (const liftId of day.lifts) {
      const plan = liftPlan(liftId, week);
      const row = btn('list-row', null, () => {
        activeDay = i;
        openItem(`lift:${liftId}`);
      });
      row.appendChild(avatar(plan.liftName, LIFT_COLOR[liftId] || 'blue', 0, null, implementOf(liftId)));
      const text = el('span', 'grow');
      text.innerHTML = `<b>${esc(plan.liftName)}</b><span>${esc(planLine(plan, !!plan.novice))}${plan.novice ? '' : ` · ${Math.round(plan.intensity * 1000) / 10}%`}</span>`;
      row.appendChild(text);
      row.appendChild(el('span', 'list-end', plan.weight == null ? '' : fmtWeight(plan.weight)));
      card.appendChild(row);
    }
    root.appendChild(card);
  });

  const info = el('div', 'notice');
  const pct = (w, aux, id) => `${Math.round(E.intensityForWeek(w, aux, undefined, id) * 1000) / 10}%`;
  if (isNovice()) {
    info.innerHTML = '<b>How this progresses.</b> Novice Hypertrophy has no percentages and no training max. Each exercise starts at 3 sets of 8. '
      + 'Finish every set and the next week adds a set, up to 5; then it drops back to 3 sets with 2 more reps, up to 12. '
      + 'After 5 sets of 12 the weight goes up 10% and it starts again at 3 × 8. Miss a set and the week repeats. Bodyweight exercises add sets, then reps.';
    root.appendChild(info);
    return;
  }
  if (E.PROGRAMS[programId()].deloads === false) {
    info.innerHTML = `<b>How this progresses.</b> ${esc(PROGRAM_INFO[programId()].name)} keeps every lift at one weight-to-max ratio: `
      + `main lifts at ${pct(1, false)}, the first squat and bench auxiliaries at ${pct(1, true, 'squatAux1')}, the rest at ${pct(1, true)}. `
      + 'There are no deload weeks. The weight climbs because your training max does, by how many reps you had left on the last set.';
  } else {
    info.innerHTML = `<b>How this progresses.</b> ${esc(PROGRAM_INFO[programId()].name)} runs three 7-week blocks. `
      + `Main lifts start at ${pct(1, false)} and reach ${pct(20, false)} in week 20, in three-week waves. `
      + `Weeks 7, 14 and 21 are deloads at ${pct(7, false)}. Your training max moves only on the last set of each lift.`;
  }
  root.appendChild(info);

  root.appendChild(el('h2', 'section-title', 'Training max response'));
  const ref = el('section', 'card list');
  for (const row of E.tmResponseTable()) {
    const r = el('div', 'list-row static');
    r.appendChild(el('span', 'grow', row.label));
    const pct = el('span', `delta ${row.factor > 0 ? 'up' : row.factor < 0 ? 'down' : 'flat'}`);
    pct.textContent = `${row.factor > 0 ? '+' : ''}${(row.factor * 100).toFixed(1)}%`;
    r.appendChild(pct);
    ref.appendChild(r);
  }
  root.appendChild(ref);
}

/* ---------- People -------------------------------------------------------- */

// Who else trains from this server. The server holds the list; this device
// keeps the last answer so switching person still works with no signal.
const PEOPLE_KEY = 'sbs.people';
let people = (() => {
  try { return JSON.parse(localStorage.getItem(PEOPLE_KEY)) || null; } catch { return null; }
})();

async function loadPeople() {
  if (!store.serverUrl || !store.listProfiles) return null;
  try {
    people = await store.listProfiles();
    try { localStorage.setItem(PEOPLE_KEY, JSON.stringify(people)); } catch { /* private mode */ }
  } catch (err) {
    // Offline or signed out: keep whatever we had.
  }
  return people;
}

function personName() {
  if (!people) return store.profile === 'default' ? null : store.profile;
  const me = people.profiles.find((p) => p.id === (people.mode === 'header' ? store.user : store.profile));
  return me?.name || (people.mode === 'header' ? people.profiles[0]?.name : null) || null;
}

/** A small chip in the top bar once there is more than one person to be. */
function personChip() {
  if (!people || people.mode !== 'profile' || people.profiles.length < 2) return null;
  const name = personName() || 'Me';
  const b = btn('person-chip', initials(name), openPeopleSheet);
  b.setAttribute('aria-label', `${name}, switch person`);
  return b;
}

function slugFor(name) {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'person';
  return `${/^[a-z0-9]/.test(base) ? base : `p${base}`}-${Math.random().toString(36).slice(2, 6)}`;
}

function openPeopleSheet() {
  if (!store.serverUrl) {
    alertSheet('People need the server', 'Each person\'s log lives on your sync server. Set its address under Sync first.');
    return;
  }
  openSheet('People', (panel) => {
    const list = el('div', 'pick-list');
    panel.appendChild(list);
    const fill = () => {
      list.innerHTML = '';
      if (!people) { list.appendChild(el('div', 'card-note', 'Can\'t reach the server right now.')); return; }
      if (people.mode === 'header') {
        list.appendChild(el('div', 'card-note', `Signed in as ${personName() || 'you'}. People come from your server's login, `
          + 'so to switch, sign in as someone else.'));
        return;
      }
      for (const p of people.profiles) {
        const here = p.id === store.profile;
        const row = btn(`pick${here ? ' on' : ''}`, null, () => {
          if (here) { closeSheet(); return; }
          closeSheet();
          store.switchProfile(p.id);
        });
        row.innerHTML = `<span class="avatar small c-${here ? 'blue' : 'purple'}"><span>${esc(initials(p.name))}</span></span>`
          + `<span class="grow">${esc(p.name)}</span><i class="radio"></i>`;
        row.setAttribute('aria-pressed', String(here));
        list.appendChild(row);
      }
    };
    fill();
    loadPeople().then(fill);

    panel.appendChild(el('div', 'card-note', 'Each person gets their own maxes, program and log. Switching keeps everything; '
      + 'it just opens the other person\'s log on this device. This is a convenience, not a lock: '
      + 'anyone who can open the app can switch.'));
    const add = btn('btn primary block', 'Add a person', () => nameSheet('Add a person', '', async (name) => {
      try {
        const saved = await store.saveProfile(slugFor(name), name);
        store.switchProfile(saved.id);
      } catch (err) {
        alertSheet('Could not add that person', err.message || String(err));
      }
    }));
    const rename = btn('btn ghost block', 'Rename me', () => nameSheet('Your name', personName() || '', async (name) => {
      try {
        await store.saveProfile(store.profile, name);
        await loadPeople();
        render();
      } catch (err) {
        alertSheet('Could not rename', err.message || String(err));
      }
    }));
    if (people?.mode !== 'header') panel.append(add, rename);
  });
}

function nameSheet(title, current, onSave) {
  openSheet(title, (panel) => {
    const input = el('input', 'text-input');
    input.placeholder = 'Name';
    input.value = current;
    input.maxLength = 40;
    input.autocapitalize = 'words';
    const go = btn('btn primary block', 'Save', () => {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      closeSheet();
      onSave(name);
    });
    input.onkeydown = (ev) => { if (ev.key === 'Enter') go.click(); };
    panel.append(input, go);
    setTimeout(() => input.focus(), 250);
  });
}

function renderPeopleCard() {
  const card = settingsCard('People');
  const name = personName();
  if (!store.serverUrl) {
    card.appendChild(el('div', 'card-note', 'Set up sync below and several people can keep their own log on the same server.'));
    return card;
  }
  if (people?.mode === 'header') {
    card.appendChild(el('div', 'card-note', `Signed in as ${name || 'you'}. Your server's login decides whose log this is.`));
    return card;
  }
  const row = btn('list-row', null, openPeopleSheet);
  row.innerHTML = `<span class="avatar small c-blue"><span>${esc(initials(name || 'Me'))}</span></span>`
    + `<span class="grow"><b>${esc(name || 'Me')}</b><span>${people ? `${people.profiles.length} ${people.profiles.length === 1 ? 'person' : 'people'} on this server` : 'This device\'s person'}</span></span>`
    + `<span class="list-chev">${ICONS.next}</span>`;
  card.appendChild(row);
  return card;
}

/* ---------- Calendar ----------------------------------------------------- */

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_MS = 86400000;

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** The day week 1 began. */
function cycleStart() {
  const s = state.cycle.startedOn;
  if (!s) return null;
  const d = new Date(`${s}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The date a training day is planned for. Week 1, day 1 falls on the day the
 * cycle started; the other days keep their spacing from the weekday schedule,
 * so starting on a Thursday moves the whole week rather than marking Monday
 * and Wednesday as missed.
 */
function plannedDate(week, dayIndex) {
  const start = cycleStart();
  if (!start) return null;
  const wd = (i) => {
    const x = WEEKDAYS.indexOf(state.config.schedule[i]);
    return x < 0 ? Math.min(6, i * 2) : x;
  };
  let offset = wd(dayIndex) - wd(0);
  if (offset < 0) offset += 7;
  const d = new Date(start);
  d.setDate(d.getDate() + (week - 1) * 7 + offset);
  return d;
}

/** Days between one training day and the next, from the weekday spacing. */
function dayGap(fromDay, toDay) {
  const wd = (i) => {
    const x = WEEKDAYS.indexOf(state.config.schedule[i]);
    return x < 0 ? Math.min(6, i * 2) : x;
  };
  return ((wd(toDay) - wd(fromDay) + 7) % 7) || 7;
}

const slotIndex = (week, dayIndex) => (week - 1) * days().length + dayIndex;

/**
 * When a workout happens: the day it was done if it was, otherwise a date
 * projected forward from the most recent workout with the usual spacing, and
 * never earlier than today. Following real life rather than the calendar
 * means a missed week or a fast week does not leave every later date wrong.
 * Null for a workout that was skipped over.
 */
function scheduleDate(week, dayIndex) {
  const s = state.sessions[sessionKey(week, dayIndex)];
  if (sessionStarted(week, dayIndex) || sessionDone(week, dayIndex)) {
    const t = sessionTime(s);
    if (t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d; }
  }
  const next = nextWorkout();
  if (!next) return plannedDate(week, dayIndex);
  const n = days().length;
  const target = slotIndex(week, dayIndex);
  const from = slotIndex(next.week, next.dayIndex);
  if (target < from) return null;

  // Anchor: the next workout's date.
  let anchor = null;
  let last = -1;
  for (let i = from - 1; i >= 0; i--) {
    const w = Math.floor(i / n) + 1;
    const d = i % n;
    const t = sessionTime(state.sessions[sessionKey(w, d)]);
    if (t && (sessionDone(w, d) || sessionStarted(w, d))) { anchor = new Date(t); last = i; break; }
  }
  if (anchor) {
    anchor.setHours(0, 0, 0, 0);
    for (let i = last; i < from; i++) anchor.setDate(anchor.getDate() + dayGap(i % n, (i + 1) % n));
  } else {
    anchor = plannedDate(next.week, next.dayIndex) || startOfToday();
  }
  if (next.inProgress || anchor < startOfToday()) anchor = startOfToday();

  const d = new Date(anchor);
  for (let i = from; i < target; i++) d.setDate(d.getDate() + dayGap(i % n, (i + 1) % n));
  return d;
}

/** "Sat 12 Dec" for a training day, from the plan; the weekday alone if undated. */
function dayDateLabel(week, dayIndex) {
  const d = scheduleDate(week, dayIndex);
  if (d) return fmtDate(d);
  return nextWorkout() ? 'skipped' : (state.config.schedule[dayIndex] || '');
}

function fmtDate(d, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  return d ? d.toLocaleDateString(undefined, opts) : '';
}

/** "Today", "Tomorrow", "In 3 days", or "Today (planned Mon 7 Dec)" when behind. */
function whenLabel(date) {
  if (!date) return { tag: 'NEXT', text: '' };
  const diff = Math.round((date - startOfToday()) / DAY_MS);
  if (diff === 0) return { tag: 'TODAY', text: fmtDate(date, { weekday: 'long' }) };
  if (diff === 1) return { tag: 'TOMORROW', text: fmtDate(date, { weekday: 'long' }) };
  if (diff > 1) return { tag: `IN ${diff} DAYS`, text: fmtDate(date) };
  return { tag: 'TODAY', text: `planned ${fmtDate(date)}` };
}

function sessionDone(week, dayIndex) {
  return !!state.sessions[sessionKey(week, dayIndex)]?.finishedAt || isDayComplete(week, dayIndex);
}

function sessionStarted(week, dayIndex) {
  const s = state.sessions[sessionKey(week, dayIndex)];
  if (!s) return false;
  if (s.startedAt) return true;
  return Object.values(s.lifts || {}).some((e) => e.sets?.some((x) => x.done));
}

/**
 * The workout to do next: one already under way, else the one after the
 * latest finished workout. A skipped day does not hold everything back.
 */
function nextWorkout() {
  const all = days();
  const n = all.length;
  if (!all.some((d) => d.lifts.length)) return null;
  let lastDone = -1;
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
    for (let i = 0; i < n; i++) {
      const idx = (w - 1) * n + i;
      if (!all[i].lifts.length) continue;  // nothing programmed that day yet
      if (sessionStarted(w, i) && !sessionDone(w, i)) return { week: w, dayIndex: i, inProgress: true };
      if (sessionDone(w, i)) lastDone = idx;
    }
  }
  for (let idx = lastDone + 1; idx < E.TOTAL_WEEKS * n; idx++) {
    if (all[idx % n].lifts.length) return { week: Math.floor(idx / n) + 1, dayIndex: idx % n, inProgress: false };
  }
  return null;
}

/* ---------- The workout under way, and past ones ------------------------- */

const RECENT_MS = 12 * 3600000;

function lastLogged(session) {
  let t = session.startedAt || 0;
  for (const h of [...Object.values(session.lifts || {}), session.upperBack, ...(session.accessories || [])]) {
    for (const x of h?.sets || []) if (x.at > t) t = x.at;
  }
  return t;
}

/**
 * The workout you are in: started, not finished, and the latest one touched in
 * the last twelve hours. Failing that, an older one that was never completed.
 */
function activeWorkout() {
  let best = null;
  days().forEach((_, i) => {
    for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
      const s = state.sessions[sessionKey(w, i)];
      if (!s || s.finishedAt || !sessionStarted(w, i)) continue;
      const at = lastLogged(s);
      if (Date.now() - at < RECENT_MS && at > (best?.at || 0)) best = { week: w, dayIndex: i, at, recent: true };
    }
  });
  if (best) return best;
  const next = nextWorkout();
  if (!next?.inProgress) return null;
  return { week: next.week, dayIndex: next.dayIndex, at: lastLogged(state.sessions[sessionKey(next.week, next.dayIndex)]), recent: false };
}

/** Logged, and not the one under way: editing it is correcting the log. */
function isPast(week, dayIndex) {
  const s = state.sessions[sessionKey(week, dayIndex)];
  if (!s || !(s.finishedAt || sessionStarted(week, dayIndex))) return false;
  if (s.finishedAt) return true;
  const a = activeWorkout();
  return !(a && a.week === week && a.dayIndex === dayIndex);
}

/** When a set logged now was lifted: a correction belongs to that workout's own day. */
function logTime(week = currentWeek(), dayIndex = activeDay) {
  return (isPast(week, dayIndex) && sessionTime(state.sessions[sessionKey(week, dayIndex)])) || Date.now();
}

/* Past workouts being corrected. Every edit is stored at once, as always, so
   nothing is lost if the phone dies; the copy from before is kept here until
   you choose to save or reset. */
const pastEdits = new Map();

/** What a reset would change: everything logged, without sync stamps or empty rows. */
function loggedContent(s) {
  const sets = (list) => (list || []).filter((x) => handled(x) || x.reps != null || x.weight != null)
    .map((x) => [x.weight ?? null, x.reps ?? null, x.rir ?? null, !!x.done, !!x.skipped]);
  const free = (h) => [h.name, sets(h.sets)];
  const kept = (h) => h && (h.adhoc || sets(h.sets).length);
  return JSON.stringify([s?.notes || '',
    Object.entries(s?.lifts || {}).map(([id, e]) => [id, sets(e.sets), e.setCount ?? null, e.single8 ?? null, e.notes || '', e.missReason || null, e.cutoffAt ?? null])
      .filter((x) => JSON.stringify(x.slice(1)) !== '[[],null,null,"",null,null]').sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    kept(s?.upperBack) ? free(s.upperBack) : null, (s?.accessories || []).filter(kept).map(free)]);
}
const pastChanged = (p) => !!state.sessions[p.key] && loggedContent(state.sessions[p.key]) !== loggedContent(JSON.parse(p.before));

/** Remember a past workout as it is when its page opens. */
function watchPast(week, dayIndex) {
  const key = sessionKey(week, dayIndex);
  if (!isPast(week, dayIndex)) { pastEdits.delete(key); return; }
  const where = view === 'home' || view === 'history' ? view : 'page';
  const have = pastEdits.get(key);
  if (have && (have.where === where || pastChanged(have))) return;
  pastEdits.set(key, { key, week, dayIndex, where, before: JSON.stringify(state.sessions[key]) });
}

/** Changed past workouts that the page about to be shown no longer covers. */
function pastLeaving() {
  const here = ['today', 'exercise'].includes(view) ? sessionKey(currentWeek(), activeDay)
    : view === 'summary' && summaryKey ? sessionKey(summaryKey.week, summaryKey.dayIndex) : null;
  return [...pastEdits.values()].filter((p) => (p.where === 'page' ? p.key !== here : p.where !== view) && pastChanged(p));
}

function savePast(list) {
  for (const p of list) pastEdits.delete(p.key);
  toast('Changes saved', 2000);
}
function resetPast(list) {
  const undo = list.map((p) => [p.key, JSON.stringify(state.sessions[p.key])]);
  const put = (key, json) => { state.sessions[key] = JSON.parse(json); };
  for (const p of list) { put(p.key, p.before); pastEdits.delete(p.key); }
  save();
  invalidateTm();
  undoToast('Changes reset', () => { for (const [key, json] of undo) put(key, json); save(); invalidateTm(); render(); });
}

const pastName = (p) => {
  const at = sessionTime(state.sessions[p.key]);
  return `${days()[p.dayIndex]?.name || 'Workout'}, week ${p.week}${at ? ` (${fmtDate(new Date(at), { weekday: 'short', day: 'numeric', month: 'short' })})` : ''}`;
};

/* ---------- Starting a workout over --------------------------------------- */

/** Holding a workout, wherever it shows, offers to reset it once something is logged. */
function holdToReset(node, week, dayIndex) {
  if (!sessionStarted(week, dayIndex)) return;
  node.classList.add('can-hold');
  onHold(node, () => openResetSheet(week, dayIndex));
}

function openResetSheet(week, dayIndex) {
  const session = state.sessions[sessionKey(week, dayIndex)];
  const sets = summariseSession(week, dayIndex).setsDone;
  const doc = store.docs?.get(`session:${sessionKey(week, dayIndex)}`);
  const kept = store.serverUrl && doc && !doc.dirty ? ' Your server keeps a copy.' : '';
  openConfirmSheet('Reset this workout?',
    `${pastName({ key: sessionKey(week, dayIndex), week, dayIndex })}. ${sets ? `This clears ${sets === 1 ? 'the 1 logged set' : `all ${sets} logged sets`}` : 'This clears what was logged'}`
    + `${session.finishedAt ? ' and marks the workout as not done' : ''}. Notes and heart rate go too, and later weights are worked out again without it.${kept}`,
    () => resetWorkout(week, dayIndex), 'Reset');
}

/**
 * Empty a workout, as if it was never opened. The document stays, carrying
 * `resetAt`: a deleted one would come back from the next device that still
 * had it, while this tells the server's merge what the reset covers.
 */
function resetWorkout(week, dayIndex) {
  const key = sessionKey(week, dayIndex);
  const before = JSON.stringify(state.sessions[key]);
  const beforeHr = state.hrSessions[key];
  const a = activeWorkout();
  if (a && a.week === week && a.dayIndex === dayIndex) { stopRest(); hr.sessionSamples = []; }
  const resetAt = Date.now();
  delete state.sessions[key];
  delete state.hrSessions[key];
  ensureSession(week, dayIndex).resetAt = resetAt;
  pastEdits.delete(key);
  if (fixingPast === key) fixingPast = null;
  openWorkouts.delete(`${cycleNo()}:${week}-${dayIndex}`);
  activeItem = null;
  if (['today', 'exercise', 'summary'].includes(view)) view = 'home';
  const settle = () => { refreshCarried(week, dayIndex); save(); invalidateTm(); render(); };
  settle();
  undoToast('Workout reset', () => {
    // Keeps the mark, so what comes back counts as newer than the reset.
    state.sessions[key] = { ...JSON.parse(before), resetAt };
    if (beforeHr) state.hrSessions[key] = beforeHr;
    settle();
  });
}

/** Later workouts opened but not started may show weights carried over from this one. */
function refreshCarried(week, dayIndex) {
  for (const { session, week: w, dayIndex: d } of cycleSessions()) {
    if (w < week || (w === week && d <= dayIndex) || !days()[d] || sessionStarted(w, d)) continue;
    const refresh = (h, slot) => {
      if (!h?.name || h.sets.some((x) => handled(x) || x.weight != null)) return;
      const from = carryForward(w, d, slot, h.name, h.sets.length);
      h.sets.forEach((x, i) => {
        const s = from[i] || from[from.length - 1];
        x.prevWeight = s?.prevWeight ?? null;
        x.prevReps = s?.prevReps ?? null;
      });
    };
    refresh(session.upperBack, 'upperBack');
    for (const x of session.accessories || []) refresh(x, 'accessory');
  }
}

/** Leaving with changes: save, reset, or stay. Closing the sheet stays. */
function openPastSheet(list, leave) {
  openSheet('You changed a past workout', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', `${list.map(pastName).join(' and ')}. It is not your active workout, and later weights are worked out from it.`));
    panel.appendChild(btn('btn primary block big', 'Save changes', () => { closeSheet(); savePast(list); leave(); }));
    const reset = btn('btn ghost block big', 'Reset to how it was', () => { closeSheet(); resetPast(list); leave(); });
    reset.style.marginTop = '10px';
    panel.appendChild(reset);
    const stay = btn('link-btn', 'Keep editing', closeSheet);
    stay.style.cssText = 'display:block;margin:14px auto 0';
    panel.appendChild(stay);
  });
}

/** The notice on a past workout, with Save and Reset once something changed. */
function pastNote(week, dayIndex) {
  const p = pastEdits.get(sessionKey(week, dayIndex));
  if (!p) return null;
  const changed = pastChanged(p);
  const at = sessionTime(state.sessions[p.key]);
  const n = el('div', `past-note${changed ? ' changed' : ''}`);
  n.innerHTML = `<b>${changed ? 'You changed this past workout' : `Correcting a past workout${at ? `, ${esc(fmtDate(new Date(at), { weekday: 'long', day: 'numeric', month: 'long' }))}` : ''}`}</b>`
    + `<span>${changed ? 'Later weights follow from it.' : 'This is not your active workout. Later weights follow what you change.'}</span>`;
  if (!changed && isFixing(week, dayIndex)) {
    const row = el('div', 'past-note-row');
    row.appendChild(btn('chip-btn', 'Stop correcting', () => { fixingPast = null; render(); window.scrollTo(0, 0); }));
    n.appendChild(row);
  }
  if (changed) {
    const row = el('div', 'past-note-row');
    row.appendChild(btn('chip-btn', 'Reset', () => { fixingPast = null; resetPast([p]); render(); }));
    row.appendChild(btn('chip-btn on', 'Save', () => { fixingPast = null; savePast([p]); render(); }));
    n.appendChild(row);
  }
  return n;
}

function goToDay(week, dayIndex) {
  if (dayIndex !== activeDay || week !== currentWeek()) activeItem = null;
  viewWeek = week;
  state.cycle.currentWeek = week;
  activeDay = dayIndex;
  save();
  view = 'today';
  render();
  window.scrollTo(0, 0);
}

/* ---------- History helpers --------------------------------------------- */

function sessionTime(s) {
  if (!s) return null;
  if (s.finishedAt) return s.finishedAt;
  if (s.startedAt) return s.startedAt;
  let t = null;
  for (const e of Object.values(s.lifts || {})) for (const x of e.sets || []) if (x.at && (!t || x.at > t)) t = x.at;
  return t;
}

/** Every earlier week this lift was trained, newest first. */
function liftHistory(liftId, beforeWeek = E.TOTAL_WEEKS + 1, name = state.config.lifts[liftId]?.name) {
  const out = [];
  const bw = isBodyweight(liftId);
  for (let w = beforeWeek - 1; w >= 1; w--) {
    const s = state.sessions[sessionKey(w, liftDayIn(w, liftId))];
    const entry = s?.lifts?.[liftId];
    if (!entry || entryName(liftId, entry) !== name) continue;
    const sets = (entry.sets || []).filter((x) => x.done && x.reps != null && (bw || x.weight != null));
    if (!sets.length) continue;
    // Bodyweight has no load to estimate from, so its best is the most reps in a set.
    const best = bw ? Math.max(...sets.map((x) => Number(x.reps))) : Math.max(...sets.map((x) => E.estimateOneRepMax(Number(x.weight), Number(x.reps))));
    const r = repOutResult(liftId, w);
    out.push({ week: w, sets, best, at: sessionTime(s), result: r,
      factor: r ? r.factor : null });
  }
  return out;
}

/** Same-named upper back or accessory work in earlier sessions, newest first. */
function namedHistory(name, exclude) {
  const out = [];
  for (const { key, session: s, week: w, dayIndex: d } of cycleSessions()) {
    if (key === exclude) continue;
    const holders = [s.upperBack, ...(s.accessories || [])].filter((h) => h?.name === name);
    for (const h of holders) {
      const sets = (h.sets || []).filter((x) => x.done && x.reps != null);
      if (!sets.length) continue;
      out.push({ week: w, dayIndex: d, sets, at: sessionTime(s) });
    }
  }
  return out.sort((a, b) => (b.week - a.week) || (b.dayIndex - a.dayIndex));
}

/** A load for display: 0 on a pull-up or dip is bodyweight, not "0 kg". */
function loadText(w) {
  return Number(w) === 0 ? 'BW' : fmtNum(w);
}

function setsText(sets) {
  const weights = [...new Set(sets.map((x) => loadText(x.weight)))];
  const unit = (w) => (w === 'BW' ? '' : ` ${state.profile.units}`);
  if (weights.length === 1) return `${weights[0]}${unit(weights[0])} × ${sets.map((x) => x.reps).join(', ')}`;
  return sets.map((x) => `${loadText(x.weight)}×${x.reps}`).join(', ');
}

function historyRow({ title, when, detail, factor }) {
  const row = el('div', 'hist-row');
  const top = el('div', 'hist-top');
  top.appendChild(el('b', null, title));
  top.appendChild(el('span', 'hist-when', when || ''));
  if (factor != null) {
    const d = el('span', `delta ${factor > 0 ? 'up' : factor < 0 ? 'down' : 'flat'}`);
    d.textContent = factor === 0 ? 'TM held' : `${factor > 0 ? '+' : ''}${(factor * 100).toFixed(1)}% TM`;
    top.appendChild(d);
  }
  row.appendChild(top);
  row.appendChild(el('div', 'hist-detail', detail));
  return row;
}

/* ---------- Projections -------------------------------------------------- */

/**
 * Training max week by week: what has happened, and two ways forward.
 * "hold" is SBS with every target hit exactly (the max stays put);
 * "pace" applies your average change per logged week to the weeks left,
 * skipping deloads, which never move the max.
 */
function liftProjection(liftId) {
  const s = liftSeries(liftId);
  const factors = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
    const r = repOutResult(liftId, w);
    if (r) factors.push(r.factor);
  }
  const pace = factors.length ? factors.reduce((a, b) => a + b, 0) / factors.length : 0;
  const projected = s.series.slice();
  for (let w = s.nowWeek + 1; w <= E.TOTAL_WEEKS; w++) {
    const prev = projected[w - 2];
    projected[w - 1] = E.isDeloadWeek(w - 1) ? prev : prev * (1 + pace);
  }
  const reps = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
    const r = repOutResult(liftId, w);
    if (r?.kind === 'repout') reps.push({ week: w, reps: r.reps, target: r.effectiveTarget });
  }
  return { ...s, pace, projected, factors, reps };
}

/* ---------- Home --------------------------------------------------------- */

function renderHome(root) {
  const next = nextWorkout();
  const w = next ? next.week : E.TOTAL_WEEKS;
  header(root, {
    eyebrow: `${fmtDate(new Date(), { weekday: 'long' })} · ${cycleNo() > 1 ? `Cycle ${cycleNo()} · ` : ''}Week ${w} of ${E.TOTAL_WEEKS}`,
    title: 'Home'
  });
  const unsent = unsentWarning();
  if (unsent) root.appendChild(el('div', 'notice warn', unsent));
  const noBackup = backupWarning();
  if (noBackup) root.appendChild(el('div', 'notice warn', noBackup));

  const week0 = week0Card();
  if (week0) root.appendChild(week0);

  // What's next, and when
  const card = el('section', 'card next-card');
  if (!next) {
    card.appendChild(el('span', 'tag done', 'CYCLE COMPLETE'));
    card.appendChild(el('h2', 'next-title', `Cycle ${cycleNo()} done`));
    card.appendChild(el('div', 'card-note', `All ${E.TOTAL_WEEKS} weeks${E.isDeloadWeek(E.TOTAL_WEEKS) ? ', deload included' : ''}. Cycle ${cycleNo() + 1} picks up from the ${loadWord()} you finished on.`));
    card.appendChild(btn('btn cta', `See your cycle review`, () => openReview(null)));
    root.appendChild(card);
  } else {
    if (cyclePhase() === 'deload' && !next.inProgress) root.appendChild(reviewTeaser());
    const day = days()[next.dayIndex];
    const when = whenLabel(scheduleDate(next.week, next.dayIndex));
    const top = el('div', 'next-top');
    top.appendChild(el('span', `tag ${next.inProgress ? 'main' : 'done'}`, next.inProgress ? 'IN PROGRESS' : when.tag));
    let planned = 0;
    for (const id of day.lifts) planned += setCountFor(id, next.week);
    const minutes = Math.round((planned * 2.6 + 12) / 5) * 5;
    top.appendChild(el('span', 'muted small', [when.text, `about ${minutes} min`].filter(Boolean).join(' · ')));
    card.appendChild(top);
    card.appendChild(el('h2', 'next-title', `${day.name} · Week ${next.week}`));
    if (E.isDeloadWeek(next.week)) card.appendChild(el('div', 'card-note', 'Deload week: 60%, nothing to failure.'));

    for (const liftId of day.lifts) {
      const plan = liftPlan(liftId, next.week);
      const row = el('div', 'next-row');
      row.appendChild(avatar(plan.liftName, LIFT_COLOR[liftId] || 'blue', 0, 'small', plan.implement));
      const text = el('span', 'grow');
      text.innerHTML = `<b>${esc(plan.liftName)}</b><span>${esc(planLoad(plan))} · ${esc(planLine(plan))}</span>`;
      row.appendChild(text);
      if (next.week > 1) {
        const before = plan.swapped || liftReset(liftId, next.week) ? plan.weight : liftPlan(liftId, next.week - 1).weight;
        const diff = plan.weight - before;
        if (diff) row.appendChild(el('span', `next-delta ${diff > 0 ? 'up' : 'down'}`, `${diff > 0 ? '+' : '−'}${fmtNum(Math.abs(diff))} ${state.profile.units}`));
      }
      card.appendChild(row);
    }
    const ex = dayExtras()[next.dayIndex];
    const extraNames = ex ? [upperBackOn() ? ex.upperBack : '', ...ex.accessories.map((x) => x.name)].filter(Boolean) : [];
    card.appendChild(el('div', 'next-extra', extraNames.length ? `+ ${extraNames.join(', ')}` : (upperBackOn() ? '+ plan upper back and accessories under Settings → Program' : '+ plan accessories under Settings → Program')));
    const go = btn('btn cta', null, () => {
      primeAudio();
      viewWeek = next.week;
      state.cycle.currentWeek = next.week;
      activeDay = next.dayIndex;
      save();
      activeItem = null;
      goToDay(next.week, next.dayIndex);
    });
    go.innerHTML = `${ICONS.play}<span>${next.inProgress ? 'Continue workout' : 'Start workout'}</span>`;
    card.appendChild(go);
    // Left open on an earlier day. Going back in is not the only way out.
    const open = activeWorkout();
    if (next.inProgress && open && !open.recent) {
      card.appendChild(el('div', 'card-note', `Left open${open.at ? ` on ${fmtDate(new Date(open.at), { weekday: 'long', day: 'numeric', month: 'short' })}` : ''}. Finishing it keeps what you logged and moves on.`));
      card.appendChild(btn('btn ghost block', 'Finish it as it is', () => toggleFinish(open.week, open.dayIndex)));
    }
    root.appendChild(card);
  }

  // This week
  root.appendChild(el('h2', 'section-title', 'This week'));
  const tiles = el('div', 'week-tiles');
  const active = activeWorkout();
  days().forEach((d, i) => {
    const live = active && active.week === w && active.dayIndex === i;
    const done = !live && sessionDone(w, i);
    const isNext = next && next.week === w && next.dayIndex === i;
    const t = btn(`week-tile${isNext ? ' is-next' : ''}${done ? ' is-done' : ''}${live && active.recent ? ' is-live' : ''}`, null, () => goToDay(w, i));
    holdToReset(t, w, i);
    const date = scheduleDate(w, i);
    const stats = summariseSession(w, i);
    t.innerHTML = `<span class="muted">${esc(date ? fmtDate(date, { weekday: 'short' }) : (state.config.schedule[i] || ''))}</span>`
      + `<b>${esc(d.name)}</b>`
      + `<small>${!d.lifts.length ? 'No lifts set' : live ? (active.recent ? 'Active now' : 'Not finished') : done ? `✓ ${stats.setsDone} sets` : isNext ? 'Up next' : stats.setsDone ? `${stats.setsDone} sets so far` : 'Planned'}</small>`;
    tiles.appendChild(t);
  });
  root.appendChild(tiles);

  // Cycle
  const cyc = el('section', 'card');
  const nextDeload = [7, 14, 21].find((x) => x >= w && E.isDeloadWeek(x));
  const head = el('div', 'cycle-head');
  head.innerHTML = `<span>Cycle ${cycleNo()}</span><span>Week ${w} of ${E.TOTAL_WEEKS}${nextDeload && nextDeload !== w ? ` · deload in week ${nextDeload}` : E.isDeloadWeek(w) ? ' · deload' : ''}</span>`;
  cyc.appendChild(head);
  const bar = el('div', 'cycle-bar');
  for (let x = 1; x <= E.TOTAL_WEEKS; x++) {
    const allDone = days().every((d, i) => !d.lifts.length || sessionDone(x, i));
    const seg = el('span', `${allDone ? 'done' : x === w ? 'now' : ''}${E.isDeloadWeek(x) ? ' deload' : ''}`);
    seg.title = `Week ${x}`;
    bar.appendChild(seg);
  }
  cyc.appendChild(bar);
  root.appendChild(cyc);

  // Training maxes
  const lifts = trackedLifts();
  if (lifts.length) {
    const row = el('div', 'section-row');
    row.appendChild(el('h2', 'section-title', isNovice() ? 'Strength' : 'Training maxes'));
    if (lifts.length > 1) row.appendChild(btn('link-btn', 'Reorder', openLiftOrderSheet));
    row.appendChild(btn('link-btn', lifts.length > HOME_GRAPHS ? `All ${lifts.length}` : 'See all', () => { view = 'progress'; render(); window.scrollTo(0, 0); }));
    root.appendChild(row);
    root.appendChild(insightGrid(lifts.slice(0, HOME_GRAPHS)));
  }

  // Recent workouts
  const recent = loggedWorkouts();
  if (recent.length) {
    const head = el('div', 'section-row');
    head.appendChild(el('h2', 'section-title', 'Past workouts'));
    if (recent.length > 5) head.appendChild(btn('link-btn', `All ${recent.length}`, () => { view = 'history'; render(); window.scrollTo(0, 0); }));
    root.appendChild(head);
    root.appendChild(workoutList(recent.slice(0, 5)));
  }
  // Week 0 is outside the program's weeks, so it has its own way back.
  if (!week0 && week0Started()) {
    const row = btn('list-row card', null, openWeek0);
    row.innerHTML = `<span class="grow"><b>Getting started</b><span>Week 0</span></span><span class="list-chev">${ICONS.next}</span>`;
    root.appendChild(row);
  }
}

/** Every past workout with something logged, newest first. The active one is not history yet. */
function loggedWorkouts() {
  const out = [];
  const a = activeWorkout();
  for (const { session: s, week: wk, dayIndex: d } of cycleSessions()) {
    if (wk < 1 || !days()[d] || !sessionStarted(wk, d) || (a && a.week === wk && a.dayIndex === d)) continue;
    out.push({ week: wk, dayIndex: d, at: sessionTime(s) || 0 });
  }
  return out.sort((a, b) => (b.week - a.week) || (b.dayIndex - a.dayIndex));
}

function renderHistory(root) {
  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'home'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back home');
  bar.appendChild(back);
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  root.appendChild(bar);
  const head = el('div', 'page-head');
  head.appendChild(el('div', 'page-eyebrow', 'Every finished session'));
  head.appendChild(el('h1', null, 'Past workouts'));
  root.appendChild(head);
  const all = loggedWorkouts();
  if (!all.length) { root.appendChild(el('div', 'empty', 'Nothing logged yet.')); return; }
  let week = null;
  let chunk = [];
  const flush = () => {
    if (!chunk.length) return;
    root.appendChild(el('h2', 'section-title', `Week ${week}${E.isDeloadWeek(week) ? ' · deload' : ''}`));
    root.appendChild(workoutList(chunk));
    chunk = [];
  };
  for (const r of all) {
    if (r.week !== week) { flush(); week = r.week; }
    chunk.push(r);
  }
  flush();
}

/* Logged workouts as an accordion: a workout opens to its exercises, an
   exercise to its sets, and Edit makes each set tappable to fix it. What is
   open survives the re-render that follows an edit. */
const openWorkouts = new Set();
const openExercises = new Set();
const editingExercises = new Set();
const toggleIn = (set, key) => (set.has(key) ? set.delete(key) : set.add(key));

function workoutList(rows) {
  const list = el('section', 'card list wk-list');
  for (const r of rows) {
    const key = `${cycleNo()}:${r.week}-${r.dayIndex}`;
    const open = openWorkouts.has(key);
    const st = summariseSession(r.week, r.dayIndex);
    const wrap = el('div', `wk${open ? ' open' : ''}`);
    const row = btn('list-row', null, () => { toggleIn(openWorkouts, key); render(); });
    row.setAttribute('aria-expanded', String(open));
    holdToReset(row, r.week, r.dayIndex);
    const text = el('span', 'grow');
    const vol = st.volume >= 1000 ? `${(st.volume / 1000).toFixed(1)} t` : `${Math.round(st.volume)} ${state.profile.units}`;
    text.innerHTML = `<b>${esc(r.at ? fmtDate(new Date(r.at), { weekday: 'short', day: 'numeric', month: 'short' }) : days()[r.dayIndex].name)}</b>`
      + `<span>${esc(days()[r.dayIndex].name)}, week ${r.week} · ${st.setsDone} sets · ${vol}</span>`;
    row.appendChild(text);
    const chev = el('span', 'list-chev wk-chev');
    chev.innerHTML = ICONS.next;
    row.appendChild(chev);
    wrap.appendChild(row);
    if (open) wrap.appendChild(workoutDetail(r.week, r.dayIndex, key));
    list.appendChild(wrap);
  }
  return list;
}

/**
 * The server keeps every copy of a workout that a later save replaced. This
 * lists them and puts one back; the copy it replaces is kept too, so a
 * restore can itself be undone from the same list.
 */
function openVersionsSheet(week, dayIndex) {
  const id = `session:${sessionKey(week, dayIndex)}`;
  const title = `${days()[dayIndex]?.name || 'Workout'} · Week ${week}`;
  openSheet('Earlier versions', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', `${title}. Every copy of this workout that a later save replaced, newest first.`));
    const list = el('div', 'card list');
    list.appendChild(el('div', 'muted small', 'Loading from the server…'));
    panel.appendChild(list);
    const when = (t) => fmtDate(new Date(t), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const who = (d) => (d && d === store.device ? 'this device' : d ? 'another device' : 'an older app');
    store.history(id).then((h) => {
      list.innerHTML = '';
      if (h.current) {
        const r = el('div', 'list-row static');
        r.innerHTML = `<span class="grow"><b>Now · ${h.current.sets ?? 0} sets</b><span>Saved ${esc(when(h.current.updatedAt))} by ${esc(who(h.current.device))}</span></span>`;
        list.appendChild(r);
      }
      if (!h.versions.length) list.appendChild(el('div', 'muted small', 'No earlier versions: this workout was only ever saved from one place, in one go.'));
      for (const v of h.versions) {
        const r = el('div', 'list-row static');
        const t = el('span', 'grow');
        t.innerHTML = `<b>${v.sets ?? 0} sets${v.finished ? ' · finished' : ''}</b><span>Saved ${esc(when(v.updatedAt))} by ${esc(who(v.device))}, replaced ${esc(when(v.replacedAt))}</span>`;
        r.appendChild(t);
        r.appendChild(btn('chip-btn', 'Restore', () => {
          openConfirmSheet('Restore this version?',
            `This workout goes back to the ${v.sets ?? 0}-set copy from ${when(v.updatedAt)}. The copy you have now is kept in this list, so you can switch back.`,
            async () => {
              try {
                await store.restore(id, v.rev);
                pastEdits.delete(sessionKey(week, dayIndex));
                state = seedLifts(store.toState(defaultState()));
                invalidateTm();
                render();
                toast('Version restored', 2000);
              } catch (err) { toast(err.message || 'Could not restore', 3000); }
            }, 'Restore');
        }));
        list.appendChild(r);
      }
    }).catch((err) => {
      list.innerHTML = '';
      list.appendChild(el('div', 'muted small', `Couldn't load the versions: ${err.message || err}`));
    });
  });
}

/** Every exercise logged in a session, in the day's order: lifts, upper back, accessories. */
function sessionExercises(week, dayIndex) {
  const session = state.sessions[sessionKey(week, dayIndex)];
  if (!session) return [];
  const out = [];
  const order = days()[dayIndex]?.lifts || [];
  const liftIds = Object.keys(session.lifts || {}).sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const liftId of liftIds) {
    const entry = session.lifts[liftId];
    if (!entry?.sets?.length) continue;
    out.push({ key: `lift:${liftId}`, kind: 'lift', liftId, entry, name: entryName(liftId, entry), implement: otherImplement(liftId, entry), color: LIFT_COLOR[liftId] || 'blue', sets: entry.sets });
  }
  if (session.upperBack?.name && session.upperBack.sets?.length) {
    out.push({ key: 'ub', kind: 'free', holder: session.upperBack, name: session.upperBack.name, color: 'purple', sets: session.upperBack.sets });
  }
  (session.accessories || []).forEach((a, i) => {
    if (a?.name && a.sets?.length) out.push({ key: `acc:${i}`, kind: 'free', holder: a, name: a.name, color: 'teal', sets: a.sets });
  });
  return out;
}

function workoutDetail(week, dayIndex, wkKey) {
  const box = el('div', 'wk-body');
  const exercises = sessionExercises(week, dayIndex);
  watchPast(week, dayIndex);
  const p = pastEdits.get(sessionKey(week, dayIndex));
  if (p && (pastChanged(p) || exercises.some((ex) => editingExercises.has(`${wkKey}:${ex.key}`)))) box.appendChild(pastNote(week, dayIndex));
  if (!exercises.length) box.appendChild(el('div', 'muted small', 'Nothing logged in this workout.'));
  for (const ex of exercises) {
    const key = `${wkKey}:${ex.key}`;
    const open = openExercises.has(key);
    const editing = editingExercises.has(key);
    const done = ex.sets.filter((x) => x.done);
    const item = el('div', `wk-ex${open ? ' open' : ''}${editing ? ' editing' : ''}`);
    const head = btn('wk-ex-head', null, () => { toggleIn(openExercises, key); if (!openExercises.has(key)) editingExercises.delete(key); render(); });
    head.setAttribute('aria-expanded', String(open));
    head.appendChild(avatar(ex.name, ex.color, 1, 'small', itemImplement(ex)));
    const t = el('span', 'grow');
    const weights = [...new Set(done.map((x) => (Number(x.weight) === 0 ? 'BW' : fmtNum(x.weight))))];
    const summary = done.length
      ? `${done.length} set${done.length === 1 ? '' : 's'} · ${weights.join(' / ')} × ${done.map((x) => x.reps ?? '—').join(', ')}`
      : 'No sets ticked';
    const why = ex.entry?.missReason ? ` · not finished: ${ex.entry.missReason === 'time' ? 'out of time' : 'too hard'}` : '';
    t.innerHTML = `<b>${esc(ex.name)}</b><span>${esc(summary + why)}</span>`;
    head.appendChild(t);
    const chev = el('span', 'list-chev wk-chev');
    chev.innerHTML = ICONS.next;
    head.appendChild(chev);
    item.appendChild(head);

    if (open) {
      const sets = el('div', 'wk-sets');
      const plan = ex.kind === 'lift' ? liftPlan(ex.liftId, week) : null;
      ex.sets.forEach((x, i) => {
        const last = plan && plan.sets[i] && (plan.sets[i].kind === 'repout' || plan.sets[i].kind === 'rir');
        const label = last ? 'Last set' : `Set ${i + 1}`;
        const w = Number(x.weight) === 0 && itemImplement(ex) === 'bodyweight' ? 'bodyweight' : x.weight == null ? '—' : Number(x.weight) === 0 && ex.kind === 'free' ? 'bodyweight' : fmtWeight(x.weight);
        const extra = x.rir != null ? ` · ${x.rir} RIR` : '';
        const inner = `<span class="wk-set-n">${label}</span><span class="grow">${x.done ? `${esc(w)} × ${x.reps ?? '—'}${extra}` : x.skipped ? '<i>skipped</i>' : '<i>not done</i>'}</span>`
          + `<span class="wk-set-mark">${editing ? ICONS.next : x.done ? '✓' : ''}</span>`;
        if (editing) {
          const b = btn(`wk-set${x.done ? '' : ' undone'}`, null, () => {
            if (ex.kind === 'lift') {
              const prescribed = plan.sets[i] || { kind: 'extra', index: i + 1, weight: plan.weight, targetReps: plan.normalReps };
              openLiftSetSheet({ entry: ex.entry, index: i, prescribed, plan, liftId: ex.liftId, week, dayIndex, review: true });
            } else {
              openFreeSetSheet(ex.holder, i, ex.name, true);
            }
          });
          b.innerHTML = inner;
          b.setAttribute('aria-label', `Edit ${ex.name} ${label.toLowerCase()}`);
          const o = plan && { entry: ex.entry, index: i, prescribed: plan.sets[i] || { kind: 'extra' }, liftId: ex.liftId, week };
          const gone = o ? canDeleteLiftSet(o) : ex.sets.length > 1;
          sets.appendChild(swipeable(b, {
            label: gone ? 'Delete' : 'Clear',
            act: () => (o ? (gone ? deleteLiftSet(o) : clearLiftSet(o)) : (gone ? deleteFreeSet(ex.holder, i) : clearFreeSet(ex.holder, i)))
          }));
        } else {
          const r = el('div', `wk-set${x.done ? '' : ' undone'}`);
          r.innerHTML = inner;
          sets.appendChild(r);
        }
      });
      item.appendChild(sets);
      const tools = el('div', 'wk-ex-tools');
      if (editing) tools.appendChild(el('span', 'muted small grow', 'Tap a set to change it. Later weights update to match.'));
      if (editing && ex.entry?.missReason) {
        tools.appendChild(btn('chip-btn', 'Change reason', () => { delete ex.entry.missReason; openMissReasonSheet(week, dayIndex, [ex.liftId], () => render()); }));
      }
      const edit = btn(`chip-btn${editing ? ' on' : ''}`, editing ? 'Done' : 'Edit', () => { toggleIn(editingExercises, key); render(); });
      edit.setAttribute('aria-label', `${editing ? 'Stop editing' : 'Edit'} ${ex.name}`);
      tools.appendChild(edit);
      item.appendChild(tools);
    }
    box.appendChild(item);
  }
  const links = el('div', 'wk-links');
  links.appendChild(btn('link-btn', 'Open workout summary', () => openSummary(week, dayIndex)));
  if (store.serverUrl && store.history) links.appendChild(btn('link-btn', 'Earlier versions', () => openVersionsSheet(week, dayIndex)));
  box.appendChild(links);
  return box;
}

/* ---------- After the workout ------------------------------------------- */

let summaryKey = null;
let summaryReturn = 'home';

function openSummary(week, dayIndex) {
  summaryKey = { week, dayIndex };
  summaryReturn = view === 'history' ? 'history' : 'home';
  view = 'summary';
  render();
  window.scrollTo(0, 0);
}

/** One exercise on the summary when no training max is at stake: Novice, or a stand-in. */
function plainChange(liftId, week, name, entry) {
  const row = el('div', 'change-item');
  const head = el('div', 'change-item-head');
  head.appendChild(avatar(name, LIFT_COLOR[liftId] || 'blue', 1, 'small', otherImplement(liftId, entry) || implementOf(liftId)));
  const done = (entry?.sets || []).filter((x) => x.done);
  const goal = setCountFor(liftId, week);
  let sub, mark = null;
  if (entry?.swap) sub = `Instead of ${state.config.lifts[liftId].name}, which carries on where it was`;
  else if (!done.length) sub = 'Not done, so next week repeats this one';
  else {
    const st = noviceState(liftId, week);
    const shown = st.weight == null ? null : onStack(liftId, st.weight, st.weight);
    const did = E.noviceWeek(st, shown, entry.sets);
    const hit = done.slice(0, goal).filter((x) => Number(x.reps) >= st.reps).length;
    sub = did.success ? 'All sets done' : hit >= goal ? 'Some sets were lighter, so this one repeats' : `${hit} of ${goal} sets at ${st.reps} reps, so this one repeats`;
    if (shown != null && did.weight !== st.weight) sub += `. You lifted ${fmtWeight(did.weight)}, so it goes on from there`;
    mark = did.success ? ['up', 'done'] : ['flat', 'repeats'];
  }
  const text = el('span', 'grow');
  text.innerHTML = `<b>${esc(name)}</b><span>${esc(sub)}</span>`;
  head.appendChild(text);
  if (mark) head.appendChild(el('span', `delta ${mark[0]}`, mark[1]));
  row.appendChild(head);
  if (week < E.TOTAL_WEEKS) {
    const np = liftPlan(liftId, week + 1);
    const foot = el('div', 'change-item-foot');
    foot.innerHTML = `Next week <b>${esc(`${entry?.swap ? `${np.liftName} · ` : ''}${planLoad(np)} · ${planLine(np)}`)}</b>`;
    row.appendChild(foot);
  }
  return row;
}

function renderSummary(root) {
  if (!summaryKey) { view = 'home'; renderHome(root); return; }
  const { week, dayIndex } = summaryKey;
  const day = days()[dayIndex];
  const session = ensureSession(week, dayIndex);
  const stats = summariseSession(week, dayIndex);
  // Notes on a workout you just finished are part of finishing it.
  const old = isPast(week, dayIndex) && Date.now() - (sessionTime(session) || 0) > RECENT_MS;
  if (old) watchPast(week, dayIndex);

  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = summaryReturn; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back');
  bar.appendChild(back);
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  root.appendChild(bar);

  const hero = el('div', 'summary-hero');
  const check = el('span', `summary-check${session.finishedAt ? '' : ' open'}`);
  check.innerHTML = ICONS.check;
  hero.appendChild(check);
  hero.appendChild(el('div', 'page-eyebrow', `Week ${week} · ${day.name}${session.finishedAt ? ` · ${fmtDate(new Date(session.finishedAt))}` : ''}`));
  hero.appendChild(el('h1', null, old ? 'Past workout' : session.finishedAt ? 'Workout complete' : 'Workout so far'));
  holdToReset(hero, week, dayIndex);
  root.appendChild(hero);
  const note = old && pastNote(week, dayIndex);
  if (note) root.appendChild(note);

  const vol = stats.volume >= 1000 ? `${(stats.volume / 1000).toFixed(1)}<small> t</small>` : `${Math.round(stats.volume)}<small> ${esc(state.profile.units)}</small>`;
  const tiles = el('div', 'stat-tiles');
  tiles.innerHTML = `<div><b>${stats.duration}</b><span>Time</span></div>`
    + `<div><b>${stats.setsDone}</b><span>Sets</span></div>`
    + `<div><b>${vol}</b><span>Volume</span></div>`;
  root.appendChild(tiles);

  // What the program does with today's last sets
  root.appendChild(el('h2', 'section-title', E.isDeloadWeek(week) ? 'Deload: maxes hold' : isNovice() ? 'What comes next week' : 'What SBS changes next week'));
  const list = el('section', 'card list');
  for (const liftId of day.lifts) {
    const entry = session.lifts?.[liftId];
    const name = entryName(liftId, entry);
    if (isNovice() || entry?.swap) { list.appendChild(plainChange(liftId, week, name, entry)); continue; }
    const row = el('div', 'change-item');
    const head = el('div', 'change-item-head');
    head.appendChild(avatar(name, LIFT_COLOR[liftId] || 'blue', 1, 'small', implementOf(liftId)));
    const text = el('span', 'grow');
    const r = repOutResult(liftId, week);
    const tmNow = trainingMax(liftId, week);
    const tmNext = week < E.TOTAL_WEEKS ? trainingMax(liftId, week + 1) : tmNow;
    let sub;
    if (E.isDeloadWeek(week)) sub = 'Deload week, no last set';
    else if (r) sub = r.text;
    else sub = 'Last set not logged yet';
    text.innerHTML = `<b>${esc(name)}</b><span>${esc(sub)}</span>`;
    head.appendChild(text);
    if (r) {
      const adj = { factor: r.factor };
      const d = el('span', `delta ${adj.factor > 0 ? 'up' : adj.factor < 0 ? 'down' : 'flat'}`);
      d.textContent = adj.factor === 0 ? 'held' : `${adj.factor > 0 ? '+' : ''}${(adj.factor * 100).toFixed(1)}%`;
      head.appendChild(d);
    }
    row.appendChild(head);
    if (week < E.TOTAL_WEEKS) {
      const np = liftPlan(liftId, week + 1);
      const tmText = Math.abs(tmNext - tmNow) > 0.01 ? `${fmtNum(Math.round(tmNow * 10) / 10)} → ${fmtWeight(tmNext)}` : fmtWeight(tmNow);
      const nextText = np.deload ? `${fmtWeight(np.weight)} deload` : `${fmtWeight(np.weight)} · ${planLine(np)}`;
      const foot = el('div', 'change-item-foot');
      foot.innerHTML = `TM ${esc(tmText)} · next week <b>${esc(nextText)}</b>`;
      row.appendChild(foot);
    }
    list.appendChild(row);
  }
  root.appendChild(list);

  // Records: best estimated 1RM this session against every earlier week
  const prs = [];
  for (const liftId of day.lifts) {
    const hist = liftHistory(liftId, week + 1);
    const today = hist.find((h) => h.week === week);
    if (!today) continue;
    const before = hist.filter((h) => h.week < week);
    const prevBest = before.length ? Math.max(...before.map((h) => h.best)) : 0;
    if (prevBest && today.best > prevBest + 0.01) {
      const top = today.sets.reduce((a, b) => (E.estimateOneRepMax(+b.weight, +b.reps) > E.estimateOneRepMax(+a.weight, +a.reps) ? b : a));
      prs.push({ liftId, best: today.best, prevBest, top });
    }
  }
  for (const pr of prs) {
    const c = el('section', 'card pr-card');
    if (isBodyweight(pr.liftId)) {
      c.innerHTML = `<span class="pr-badge">PR</span><span class="grow"><b>${esc(state.config.lifts[pr.liftId].name)} · most reps in a set</b><span>${pr.best}, up from ${pr.prevBest}</span></span>`;
      root.appendChild(c);
      continue;
    }
    c.innerHTML = '<span class="pr-badge">PR</span>'
      + `<span class="grow"><b>${esc(state.config.lifts[pr.liftId].name)} · best estimated 1RM</b>`
      + `<span>${fmtNum(pr.top.weight)} × ${pr.top.reps} → ${esc(fmtWeight(pr.best))}, up from ${esc(fmtWeight(pr.prevBest))}</span></span>`;
    root.appendChild(c);
  }

  const next = nextWorkout();
  if (next && !(next.week === week && next.dayIndex === dayIndex)) {
    root.appendChild(el('h2', 'section-title', 'Next workout'));
    const when = whenLabel(scheduleDate(next.week, next.dayIndex));
    const c = btn('card next-mini', null, () => goToDay(next.week, next.dayIndex));
    const names = days()[next.dayIndex].lifts.map((id) => state.config.lifts[id]?.name).join(', ');
    c.innerHTML = `<span class="muted small">${esc(when.tag === 'TODAY' ? 'Today' : when.tag.charAt(0) + when.tag.slice(1).toLowerCase())}${when.text ? ` · ${esc(when.text)}` : ''}</span>`
      + `<b>${esc(days()[next.dayIndex].name)} · Week ${next.week}</b><span class="muted small">${esc(names)}</span>`;
    root.appendChild(c);
  }

  const notes = el('textarea', 'text-input');
  notes.placeholder = 'How did it go?';
  notes.rows = 2;
  notes.value = session.notes || '';
  notes.setAttribute('aria-label', 'Session notes');
  notes.onchange = () => { session.notes = notes.value; save(); };
  root.appendChild(notes);

  root.appendChild(btn('btn cta', 'Done', () => { view = summaryReturn; render(); window.scrollTo(0, 0); }));
  if (old) {
    root.appendChild(btn('btn ghost', 'Correct this workout', () => correctPast(week, dayIndex)));
  } else if (session.finishedAt) {
    root.appendChild(btn('btn ghost', 'Reopen this workout', () => {
      session.finishedAt = null;
      save();
      goToDay(week, dayIndex);
    }));
  } else {
    root.appendChild(btn('btn ghost', 'Back to the workout', () => goToDay(week, dayIndex)));
  }
}

/* ---------- Lift detail: actual vs projected ----------------------------- */

let activeLift = null;

function openLift(liftId) {
  activeLift = liftId;
  view = 'lift';
  render();
  window.scrollTo(0, 0);
}

function renderLiftDetail(root) {
  const liftId = activeLift;
  const lift = state.config.lifts[liftId];
  if (!lift) { view = 'progress'; renderProgress(root); return; }
  const color = LIFT_COLOR[liftId] || 'blue';
  const p = liftProjection(liftId);
  root.classList.add(`c-${color}`);

  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'progress'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back to progress');
  bar.appendChild(back);
  bar.appendChild(el('span', 'topbar-note', 'Progress'));
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  root.appendChild(bar);

  const head = el('div', 'page-head');
  head.appendChild(el('div', 'page-eyebrow', slotKind(liftId)));
  head.appendChild(el('h1', null, lift.name));
  root.appendChild(head);

  if (isNovice()) { noviceDetail(root, liftId); detailHistory(root, liftId); return; }

  const end = p.projected[E.TOTAL_WEEKS - 1];
  const hero = el('div', 'hero-stat');
  hero.innerHTML = `<div><span class="eyebrow">TM · week ${p.nowWeek}</span><b>${fmtNum(Math.round(p.now * 10) / 10)}<small> ${esc(state.profile.units)}</small></b></div>`
    + `<div><span class="eyebrow">Week 21 at this pace</span><b class="tint">${fmtNum(Math.round(end * 10) / 10)}<small> ${esc(state.profile.units)}</small></b></div>`;
  root.appendChild(hero);

  const chartCard = el('section', 'card');
  chartCard.appendChild(projectionChart(p));
  const legend = el('div', 'legend');
  legend.innerHTML = '<span><i class="solid"></i>Actual</span><span><i class="dash"></i>Your pace</span>'
    + '<span><i class="dot"></i>Hit targets only</span><span><i class="band"></i>Deload</span>';
  chartCard.appendChild(legend);
  root.appendChild(chartCard);

  // Last set vs target
  root.appendChild(el('h2', 'section-title', 'Last set vs target'));
  const rc = el('section', 'card');
  if (!p.reps.length) {
    rc.appendChild(el('div', 'empty', 'Log a last set and it shows here against its target.'));
  } else {
    rc.appendChild(repsChart(p.reps.slice(-8)));
    const over = p.reps.reduce((a, r) => a + (r.reps - r.target), 0) / p.reps.length;
    const misses = p.reps.filter((r) => r.reps < r.target).length;
    const nums = el('div', 'stat-row');
    nums.innerHTML = `<div><b>${over >= 0 ? '+' : ''}${over.toFixed(1)}</b><span>avg reps over</span></div>`
      + `<div><b>${p.pace >= 0 ? '+' : ''}${(p.pace * 100).toFixed(1)}%</b><span>avg TM / week</span></div>`
      + `<div><b>${misses}</b><span>misses</span></div>`;
    rc.appendChild(nums);
  }
  root.appendChild(rc);

  // What SBS has coming
  root.appendChild(el('h2', 'section-title', 'Coming up'));
  const list = el('section', 'card list');
  const startW = Math.min(E.TOTAL_WEEKS, p.nowWeek);
  for (let w = startW; w <= Math.min(E.TOTAL_WEEKS, startW + 4); w++) {
    const plan = liftPlan(liftId, w);
    const row = el('div', 'list-row static');
    const text = el('span', 'grow');
    text.innerHTML = `<b>Week ${w}</b><span class="${plan.deload ? 'deload-text' : ''}">${plan.novice ? esc(planLine(plan, true)) : plan.deload ? `Deload · ${Math.round(plan.intensity * 1000) / 10}%` : `${weekLabel(w)} · ${Math.round(plan.intensity * 1000) / 10}%`}</span>`;
    row.appendChild(text);
    row.appendChild(el('span', 'list-mid', planLine(plan)));
    row.appendChild(el('span', 'list-end', fmtWeight(plan.weight)));
    list.appendChild(row);
  }
  root.appendChild(list);

  detailHistory(root, liftId);
}

/** Novice has no max to project: where it is now, the best so far and the road ahead. */
function noviceDetail(root, liftId) {
  const bw = isBodyweight(liftId);
  const now = noviceState(liftId, Math.min(E.TOTAL_WEEKS, openWeek(liftId)));
  const hist = liftHistory(liftId);
  const best = hist.length ? Math.max(...hist.map((h) => h.best)) : null;
  const unit = bw ? 'reps' : state.profile.units;
  const hero = el('div', 'hero-stat');
  hero.innerHTML = `<div><span class="eyebrow">${now.sets} sets of ${now.reps} at</span><b>${bw ? 'BW' : `${fmtNum(now.weight)}<small> ${esc(unit)}</small>`}</b></div>`
    + `<div><span class="eyebrow">${bw ? 'Most reps in a set' : 'Best estimated 1RM'}</span><b class="tint">${best == null ? '—' : `${fmtNum(Math.round(best * 10) / 10)}<small> ${esc(unit)}</small>`}</b></div>`;
  root.appendChild(hero);
  const card = el('section', 'card');
  if (hist.length < 2) card.appendChild(el('div', 'empty', 'Two logged weeks make a line here.'));
  else {
    card.appendChild(el('div', 'eyebrow', bw ? 'Most reps in a set, by week' : 'Estimated 1RM, by week'));
    card.appendChild(lineChart(hist.map((h) => h.best).reverse(), { axis: true }));
  }
  root.appendChild(card);

  root.appendChild(el('h2', 'section-title', 'If you finish every set'));
  const list = el('section', 'card list');
  let st = now;
  const start = Math.min(E.TOTAL_WEEKS, openWeek(liftId));
  for (let w = start; w <= Math.min(E.TOTAL_WEEKS, start + 5); w++) {
    const row = el('div', 'list-row static');
    row.appendChild(el('b', 'grow', `Week ${w}`));
    row.appendChild(el('span', 'list-mid', `${st.sets} × ${st.reps}`));
    if (!bw) row.appendChild(el('span', 'list-end', fmtWeight(st.weight)));
    list.appendChild(row);
    st = noviceStep(liftId, st, true);
  }
  root.appendChild(list);
}

function detailHistory(root, liftId) {
  const hist = liftHistory(liftId);
  if (hist.length) {
    root.appendChild(el('h2', 'section-title', 'History'));
    const hl = el('section', 'card list hist');
    const key = `detail:${liftId}`;
    const all = historyOpen.has(key);
    for (const h of all ? hist : hist.slice(0, 6)) {
      hl.appendChild(historyRow({
        title: `Week ${h.week}`,
        when: h.at ? fmtDate(new Date(h.at)) : '',
        detail: setsText(h.sets),
        factor: h.factor
      }));
    }
    if (hist.length > 6) {
      hl.appendChild(btn('link-btn block', all ? 'Show less' : `Show all ${hist.length} weeks`, () => {
        if (all) historyOpen.delete(key); else historyOpen.add(key);
        render();
      }));
    }
    root.appendChild(hl);
  }
}

function projectionChart(p) {
  const w = 340;
  const h = 190;
  const padR = 40;
  const padY = 14;
  const all = p.series.concat(p.projected);
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (max - min < 2) { min -= 1; max += 1; }
  const span = max - min;
  const xAt = (wk) => 6 + ((wk - 1) / (E.TOTAL_WEEKS - 1)) * (w - padR - 12);
  const yAt = (v) => h - padY - ((v - min) / span) * (h - padY * 2);
  const pts = (arr, from, to) => {
    const out = [];
    for (let wk = from; wk <= to; wk++) out.push(`${xAt(wk).toFixed(1)},${yAt(arr[wk - 1]).toFixed(1)}`);
    return out.join(' ');
  };
  let svg = '';
  for (const d of [7, 14, 21].filter((x) => E.isDeloadWeek(x))) svg += `<rect class="deload-band" x="${(xAt(d) - 6).toFixed(1)}" y="0" width="12" height="${h}"/>`;
  for (let i = 0; i <= 3; i++) {
    const v = min + (span * i) / 3;
    const y = yAt(v);
    svg += `<line class="grid" x1="0" x2="${w - padR + 4}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`
      + `<text x="${w}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmtNum(Math.round(v))}</text>`;
  }
  const hold = Array(E.TOTAL_WEEKS).fill(p.now);
  svg += `<polyline class="line hold" points="${pts(hold, p.nowWeek, E.TOTAL_WEEKS)}"/>`;
  svg += `<polyline class="line pace" points="${pts(p.projected, p.nowWeek, E.TOTAL_WEEKS)}"/>`;
  svg += `<polyline class="line" points="${pts(p.series, 1, p.nowWeek)}"/>`;
  svg += `<circle class="dot" cx="${xAt(p.nowWeek).toFixed(1)}" cy="${yAt(p.now).toFixed(1)}" r="4.5"/>`;
  for (const wk of [1, 7, 14, 21]) svg += `<text x="${xAt(wk).toFixed(1)}" y="${h + 14}" text-anchor="middle">${wk}</text>`;
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('class', 'chart proj');
  node.setAttribute('viewBox', `0 0 ${w} ${h + 18}`);
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', `Training max from ${fmtNum(Math.round(p.start))} to ${fmtNum(Math.round(p.now))} so far, projected ${fmtNum(Math.round(p.projected[E.TOTAL_WEEKS - 1]))} by week 21`);
  node.innerHTML = svg;
  return node;
}

/** Bars of reps done on the last set, with a dotted marker at each target. */
function repsChart(rows) {
  const wrap = el('div', 'reps-chart');
  const top = Math.max(...rows.map((r) => Math.max(r.reps, r.target))) + 1;
  for (const r of rows) {
    const col = el('div', `reps-col${r.reps < r.target ? ' miss' : ''}`);
    col.style.setProperty('--h', `${(r.reps / top) * 100}%`);
    col.style.setProperty('--t', `${(r.target / top) * 100}%`);
    col.innerHTML = `<span class="reps-val">${r.reps}</span><span class="reps-area"><i class="reps-bar"></i><i class="reps-target"></i></span><span class="reps-wk">Wk ${r.week}</span>`;
    col.setAttribute('aria-label', `Week ${r.week}: ${r.reps} reps, target ${r.target}`);
    wrap.appendChild(col);
  }
  return wrap;
}

/* ---------- Progress ---------------------------------------------------- */

function liftSeries(liftId) {
  if (isNovice()) {
    // The weight waits for weeks while sets and reps climb, so the line is
    // what those sets add up to: the best estimated max (or most reps) a week.
    const hist = liftHistory(liftId);
    const values = hist.map((h) => h.best).reverse();
    const series = values.length > 1 ? values : [values[0] || 1, values[0] || 1];
    const start = series[0], now = series[series.length - 1];
    return { series, nowWeek: (hist[0]?.week || 0) + 1, start, now, changePct: ((now - start) / start) * 100 };
  }
  const series = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) series.push(trainingMax(liftId, w));
  const latestWeek = lastLoggedWeek(liftId);
  // The number that matters is the training max you will lift with next,
  // which is the week after the last one you logged a rep-out set in.
  const nowWeek = Math.min(E.TOTAL_WEEKS, (latestWeek || 0) + 1);
  const start = series[0];
  const now = series[nowWeek - 1];
  return { series, nowWeek, start, now, changePct: start ? ((now - start) / start) * 100 : 0 };
}

/** The lifts you picked in setup, in your own order. Newly added ones go last. */
const HOME_GRAPHS = 4;
function trackedLifts() {
  const order = state.config.liftOrder || [];
  const at = (id) => (order.includes(id) ? order.indexOf(id) : order.length);
  return E.allSlots().filter((s) => Number(state.config.lifts[s.id]?.startTm) > 0)
    .sort((a, b) => at(a.id) - at(b.id));
}

/** Drag by the handle, or use the arrows. The first few are the ones Home shows. */
function openLiftOrderSheet() {
  openSheet('Order of the graphs', (panel) => {
    let ids = trackedLifts().map((s) => s.id);
    if (ids.length > HOME_GRAPHS) panel.appendChild(el('div', 'sheet-lead', `The first ${HOME_GRAPHS} show on Home. All of them are under Progress.`));
    const list = el('div', 'order-list');
    panel.appendChild(list);
    const keep = () => { state.config.liftOrder = ids; save(); render(); };
    const read = () => [...list.children].map((n) => n.dataset.lift);

    function draw(focus) {
      list.innerHTML = '';
      ids.forEach((id, i) => {
        const name = state.config.lifts[id].name;
        const row = el('div', 'order-row');
        row.dataset.lift = id;
        const grip = el('span', 'order-grip');
        grip.innerHTML = ICONS.grip;
        grip.setAttribute('aria-hidden', 'true');
        row.append(grip, avatar(name, LIFT_COLOR[id] || 'blue', 0, 'small', implementOf(id)), el('b', 'grow', name));
        for (const [by, label] of [[-1, 'up'], [1, 'down']]) {
          const b = btn(`round-btn order-${label}`, null, () => {
            ids.splice(i + by, 0, ids.splice(i, 1)[0]);
            keep();
            draw([id, label]);
            say(`${name}, place ${i + by + 1} of ${ids.length}`);
          });
          b.innerHTML = ICONS.chevron;
          b.disabled = !ids[i + by];
          b.setAttribute('aria-label', `Move ${name} ${label}`);
          row.appendChild(b);
        }
        list.appendChild(row);
      });
      if (focus) {
        const row = list.querySelector(`[data-lift="${focus[0]}"]`);
        (row.querySelector(`.order-${focus[1]}:not(:disabled)`) || row.querySelector('button:not(:disabled)')).focus({ preventScroll: true });
      }
    }

    list.addEventListener('pointerdown', (ev) => {
      const row = ev.target.closest('.order-grip')?.parentNode;
      if (!row || ev.button) return;
      ev.preventDefault();
      let y = ev.clientY;
      row.classList.add('lifting');
      const move = (e) => {
        const prev = row.previousElementSibling, next = row.nextElementSibling;
        const mid = (n) => { const r = n.getBoundingClientRect(); return r.top + r.height / 2; };
        const swap = prev && e.clientY < mid(prev) ? () => prev.before(row) : next && e.clientY > mid(next) ? () => next.after(row) : null;
        if (swap) {
          const before = row.offsetTop;
          swap();
          y += row.offsetTop - before;
        }
        row.style.transform = `translateY(${e.clientY - y}px)`;
      };
      const end = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', end);
        document.removeEventListener('pointercancel', end);
        ids = read();
        keep();
        draw();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', end);
      document.addEventListener('pointercancel', end);
    });
    draw();
  });
}

function renderProgress(root) {
  header(root, { eyebrow: isNovice() ? 'Estimated max by week' : 'Training max by week', title: 'Progress' });

  const lifts = trackedLifts();
  const anyData = lifts.some((slot) => lastLoggedWeek(slot.id));
  if (!anyData) {
    const card = el('section', 'card');
    card.appendChild(el('div', 'empty', isNovice() ? 'Log a workout and your progress starts tracking here.' : 'Log a last set and your training maxes start tracking here.'));
    root.appendChild(card);
  }

  // Change since week 1, one bar per lift, the way MacroFactor shows targets.
  const summary = el('section', 'card change-card');
  summary.appendChild(el('div', 'eyebrow', isNovice() ? 'Change since your first workout' : 'Change since week 1'));
  // Novice adds sets and reps for weeks before weight, so it shows those steps
  // rather than a percentage that stays at zero.
  const compared = isNovice() ? lifts.filter((s) => lastLoggedWeek(s.id)) : lifts;
  const maxAbs = Math.max(3, ...compared.map((s) => Math.abs(liftSeries(s.id).changePct)));
  for (const slot of compared) {
    const s = liftSeries(slot.id);
    const row = btn(`change-row c-${LIFT_COLOR[slot.id]}`, null, () => openLift(slot.id));
    if (isNovice()) {
      row.classList.add('steps');
      const at = noviceState(slot.id, Math.min(E.TOTAL_WEEKS, openWeek(slot.id)));
      row.innerHTML = `<span class="change-name">${esc(state.config.lifts[slot.id].name)}</span><span class="change-val">${esc(noviceText(noviceState(slot.id, 1)))} → <b>${esc(noviceText(at))}</b></span>`;
      summary.appendChild(row);
      continue;
    }
    row.style.setProperty('--w', `${Math.max(2, (Math.abs(s.changePct) / maxAbs) * 100)}%`);
    row.innerHTML = `<span class="change-name">${esc(state.config.lifts[slot.id].name)}</span>`
      + `<span class="change-track"><i class="${s.changePct < 0 ? 'neg' : ''}"></i></span>`
      + `<span class="change-val">${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(1)}%</span>`;
    summary.appendChild(row);
  }
  if (compared.length) root.appendChild(summary);

  const head = el('div', 'section-row');
  head.appendChild(el('h2', 'section-title', isNovice() ? 'Your exercises' : 'Training maxes'));
  if (lifts.length > 1) head.appendChild(btn('link-btn', 'Reorder', openLiftOrderSheet));
  root.appendChild(head);
  root.appendChild(insightGrid(lifts));
}

/** One card per lift: training max so far, tap for the projection page. */
function insightGrid(lifts) {
  const grid = el('div', 'insight-grid');
  for (const slot of lifts) {
    const s = liftSeries(slot.id);
    const card = btn(`card insight c-${LIFT_COLOR[slot.id]}`, null, () => openLift(slot.id));
    card.innerHTML = `<b class="insight-title">${esc(state.config.lifts[slot.id].name)}</b>`
      + `<span class="insight-sub">${lastLoggedWeek(slot.id) ? `Week 1 – ${isNovice() ? s.nowWeek - 1 : s.nowWeek}` : isNovice() ? 'Nothing logged yet' : 'No last sets yet'}</span>`;
    card.appendChild(lineChart(s.series.slice(0, Math.max(2, s.nowWeek)), { mini: true }));
    const foot = el('span', 'insight-foot');
    if (isNovice()) {
      const st = noviceState(slot.id, Math.min(E.TOTAL_WEEKS, openWeek(slot.id)));
      foot.innerHTML = `<span><b>${st.weight == null ? 'BW' : fmtNum(st.weight)}</b> <small>${st.weight == null ? '' : `${esc(state.profile.units)} · `}${st.sets} × ${st.reps}</small></span>${ICONS.next}`;
    } else foot.innerHTML = `<span><b>${fmtNum(Math.round(s.now * 10) / 10)}</b> <small>${esc(state.profile.units)}</small></span>${ICONS.next}`;
    card.appendChild(foot);
    grid.appendChild(card);
  }
  return grid;
}

function lastLoggedWeek(liftId) {
  if (isNovice()) return liftHistory(liftId)[0]?.week ?? null;
  for (let w = E.TOTAL_WEEKS; w >= 1; w--) if (repOutResult(liftId, w)) return w;
  return null;
}

/** Line with dots and a soft band under it. `axis` adds value labels on the right. */
function lineChart(values, { mini = false, axis = false, wide = false } = {}) {
  const w = axis || wide ? 340 : 160;
  const h = axis ? 180 : wide ? 80 : 64;
  const padR = axis ? 44 : 6;
  const padY = axis ? 16 : 8;
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 1) { min -= 1; max += 1; }
  const span = max - min;
  const pts = values.map((v, i) => [
    6 + (i / Math.max(1, values.length - 1)) * (w - padR - 12),
    h - padY - ((v - min) / span) * (h - padY * 2)
  ]);
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const band = pts.map(([x, y]) => `${x.toFixed(1)},${(y - 5).toFixed(1)}`).join(' ')
    + ' ' + pts.slice().reverse().map(([x, y]) => `${x.toFixed(1)},${(y + 5).toFixed(1)}`).join(' ');
  const dotR = values.length > 12 ? 2.5 : 3.5;
  let svg = '';
  if (axis) {
    for (let i = 0; i <= 3; i++) {
      const v = min + (span * i) / 3;
      const y = h - padY - (i / 3) * (h - padY * 2);
      svg += `<line class="grid" x1="0" x2="${w - padR + 4}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`
        + `<text x="${w}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmtNum(Math.round(v * 10) / 10)}</text>`;
    }
  }
  svg += `<polygon class="band" points="${band}"/>`
    + `<polyline class="line" points="${line}"/>`
    // A dot per point reads as beads past a dozen; then only the latest.
    + (values.length > 12 ? pts.slice(-1) : pts)
      .map(([x, y]) => `<circle class="dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${values.length > 12 ? 3.5 : dotR}"/>`).join('');
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('class', `chart${mini ? ' mini' : ''}`);
  node.setAttribute('viewBox', `0 0 ${w} ${h}`);
  node.setAttribute('aria-hidden', 'true');
  node.innerHTML = svg;
  return node;
}

/* ---------- Shared controls --------------------------------------------- */

/** Inline − value + control. No keyboard. */
function stepper(value, { step = 1, min = -Infinity, max = Infinity, fmt = fmtNum, onChange }) {
  const wrap = el('div', 'stepper');
  let v = Number(value) || 0;
  const out = el('span', 'stepper-val', fmt(v));
  const set = (next) => {
    v = Math.min(max, Math.max(min, Math.round(next * 100) / 100));
    out.textContent = fmt(v);
    onChange(v);
  };
  const minus = btn('stepper-btn', '−', () => set(v - step));
  const plus = btn('stepper-btn', '+', () => set(v + step));
  minus.setAttribute('aria-label', 'Decrease');
  plus.setAttribute('aria-label', 'Increase');
  wrap.append(minus, out, plus);
  return wrap;
}

/** A button that shows the current choice and opens a picker sheet. */
function pickerButton(title, items, value, onPick, note) {
  const current = items.find((i) => i.value === value);
  const b = btn('select-btn', null, () => pickerSheet(title, items, value, onPick, note));
  b.innerHTML = chevron(current ? current.label : String(value));
  return b;
}

function segmentedControl(options, value, onPick) {
  const seg = el('div', 'segmented small');
  for (const o of options) {
    const b = btn(null, o.label, () => onPick(o.value));
    b.setAttribute('aria-pressed', o.value === value ? 'true' : 'false');
    seg.appendChild(b);
  }
  return seg;
}

function formRow(label, control, hint) {
  const row = el('div', 'formrow');
  const lbl = el('div', 'lbl');
  lbl.textContent = label;
  if (hint) lbl.appendChild(el('span', null, hint));
  row.appendChild(lbl);
  row.appendChild(control);
  return row;
}

function switchRow(label, hint, checked, onChange) {
  const row = el('div', 'formrow');
  const lbl = el('div', 'lbl');
  lbl.textContent = label;
  if (hint) lbl.appendChild(el('span', null, hint));
  row.appendChild(lbl);
  const sw = btn('switch', null, () => onChange(!checked));
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(!!checked));
  sw.setAttribute('aria-label', label);
  row.appendChild(sw);
  return row;
}

function settingsCard(title) {
  const card = el('section', 'card');
  card.appendChild(el('h2', 'card-title', title));
  return card;
}

/** Name plus a training-max button per lift. Used by setup and settings. */
/* ---------- Cycle review ------------------------------------------------ */

/*
 * The review is a snapshot of numbers worked out from the log: what the
 * cycle added to each training max, and how much work it took. Starting the
 * next cycle saves the snapshot and carries each final training max over as
 * the new starting max, as you would by typing them into a fresh copy of the
 * spreadsheet. The finished cycle's sessions stay on file under their own keys.
 */
let reviewOf = null;   // null: the current cycle; a number: a finished one

function openReview(number) {
  reviewOf = number;
  view = 'review';
  render();
  window.scrollTo(0, 0);
}

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Lifts in the program now, in day order. */
function programLifts() {
  const seen = [];
  for (const d of days()) for (const id of d.lifts) if (!seen.includes(id)) seen.push(id);
  return seen;
}

function cycleReview() {
  let workouts = 0, sets = 0, volume = 0, weeks = 0, first = null, last = null;
  for (const c of cycleSessions()) {
    if (c.week < 1 || !days()[c.dayIndex]) continue;
    const st = summariseSessionOf(c.session);
    if (!st.setsDone) continue;
    if (sessionDone(c.week, c.dayIndex)) workouts++;
    sets += st.setsDone;
    volume += st.volume;
    weeks = Math.max(weeks, c.week);
    const t = sessionTime(c.session);
    if (t && (!first || t < first)) first = t;
    if (t && (!last || t > last)) last = t;
  }
  const repOuts = { up: 0, held: 0, down: 0 };
  const lifts = programLifts().map((id) => {
    const hist = liftHistory(id);
    const at = isNovice() && [noviceState(id, 1), noviceState(id, E.TOTAL_WEEKS + 1)];
    for (const h of hist) {
      if (h.factor == null) continue;
      repOuts[h.factor > 0 ? 'up' : h.factor < 0 ? 'down' : 'held']++;
    }
    return {
      id,
      name: state.config.lifts[id]?.name || id,
      start: Number(state.config.lifts[id]?.startTm) || 0,
      end: trainingMax(id, E.TOTAL_WEEKS + 1),
      best: hist.length ? Math.max(...hist.map((h) => h.best)) : null,
      // Novice moves sets and reps too, so the weight alone would hide the work.
      ...(at ? { bodyweight: isBodyweight(id), from: noviceText(at[0]), to: noviceText(at[1]), startAt: { sets: at[1].sets, reps: at[1].reps } } : {})
    };
  });
  return {
    number: cycleNo(),
    startedOn: state.cycle.startedOn || null,
    endedOn: last ? localDateStr(new Date(last)) : null,
    units: state.profile.units,
    workouts, sets, volume, weeks, lifts, repOuts, program: programId()
  };
}

/** Where the cycle stands: 'training', 'deload' (only the last week left) or 'done'. */
function cyclePhase() {
  const next = nextWorkout();
  if (!next) return 'done';
  return next.week === E.TOTAL_WEEKS && E.isDeloadWeek(next.week) ? 'deload' : 'training';
}
/** What a cycle hands on to the next, in this program's words. */
const loadWord = () => (isNovice() ? 'working weights' : 'training maxes');

function reviewTeaser() {
  const card = el('section', 'card review-teaser');
  card.appendChild(el('span', 'tag main', `CYCLE ${cycleNo()} · 20 WEEKS DONE`));
  card.appendChild(el('h2', 'next-title', 'The hard part is over'));
  card.appendChild(el('div', 'card-note', `One deload week to go, then cycle ${cycleNo() + 1} starts from your new training maxes.`));
  card.appendChild(btn('btn ghost block', 'See your cycle review', () => openReview(null)));
  return card;
}

function renderReview(root) {
  const past = reviewOf != null ? (state.cycles || []).find((c) => c.number === reviewOf) : null;
  if (reviewOf != null && !past) { reviewOf = null; }
  const r = past || cycleReview();
  const phase = past ? 'archived' : cyclePhase();
  const units = r.units || state.profile.units;

  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = past ? 'settings' : 'home'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back');
  bar.appendChild(back);
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  root.appendChild(bar);

  const hero = el('div', 'summary-hero');
  const check = el('span', `summary-check${phase === 'training' ? ' open' : ''}`);
  check.innerHTML = ICONS.check;
  hero.appendChild(check);
  const range = [r.startedOn, r.endedOn].filter(Boolean).map((d) => fmtDate(new Date(`${d}T12:00:00`), { day: 'numeric', month: 'short' })).join(' – ');
  hero.appendChild(el('div', 'page-eyebrow', [`Cycle ${r.number}`, range].filter(Boolean).join(' · ')));
  hero.appendChild(el('h1', null, phase === 'training' ? 'Cycle so far' : 'Cycle complete'));
  root.appendChild(hero);

  const vol = r.volume >= 1000 ? `${fmtNum(Math.round(r.volume / 100) / 10)}<small> t</small>` : `${Math.round(r.volume)}<small> ${esc(units)}</small>`;
  const tiles = el('div', 'stat-tiles');
  tiles.innerHTML = `<div><b>${r.workouts}</b><span>Workouts</span></div>`
    + `<div><b>${r.sets}</b><span>Sets</span></div>`
    + `<div><b>${vol}</b><span>Volume</span></div>`;
  root.appendChild(tiles);

  // Training maxes, start to finish
  const gained = r.lifts.filter((l) => l.start > 0 && l.end > l.start);
  const avgPct = gained.length ? gained.reduce((a, l) => a + (l.end / l.start - 1), 0) / r.lifts.filter((l) => l.start > 0).length : 0;
  const novice = r.lifts.some((l) => l.to);
  root.appendChild(el('h2', 'section-title', novice ? 'Your exercises' : avgPct > 0 ? `Training maxes · +${(avgPct * 100).toFixed(1)}% on average` : 'Training maxes'));
  const list = el('section', 'card list');
  for (const l of r.lifts) {
    const row = el('div', 'change-item');
    const head = el('div', 'change-item-head');
    head.appendChild(avatar(l.name, LIFT_COLOR[l.id] || 'blue', 1, 'small', state.config.lifts[l.id] ? implementOf(l.id) : null));
    const text = el('span', 'grow');
    const endR = Math.round(l.end * 10) / 10;
    text.innerHTML = `<b>${esc(l.name)}</b><span>${esc(fmtNum(l.start))} → ${esc(fmtNum(endR))} ${esc(units)}${l.best ? ` · best e1RM ${esc(fmtNum(Math.round(l.best)))}` : ''}</span>`;
    head.appendChild(text);
    const diff = endR - l.start;
    if (l.to) text.querySelector('span').textContent = `${l.from} → ${l.to}`;
    if (l.to && l.from !== l.to && Math.abs(diff) < 0.01) { row.appendChild(head); list.appendChild(row); continue; }
    const d = el('span', `delta ${diff > 0.01 ? 'up' : diff < -0.01 ? 'down' : 'flat'}`);
    d.textContent = Math.abs(diff) < 0.01 ? 'held' : `${diff > 0 ? '+' : '−'}${fmtNum(Math.abs(Math.round(diff * 10) / 10))}`;
    head.appendChild(d);
    row.appendChild(head);
    list.appendChild(row);
  }
  root.appendChild(list);

  const ro = r.repOuts || { up: 0, held: 0, down: 0 };
  const roTotal = ro.up + ro.held + ro.down;
  if (roTotal) {
    root.appendChild(el('h2', 'section-title', 'Last sets'));
    const c = el('section', 'card');
    const split = el('div', 'stat-tiles inset');
    split.innerHTML = `<div><b>${ro.up}</b><span>Beat target</span></div><div><b>${ro.held}</b><span>Hit it</span></div><div><b>${ro.down}</b><span>Fell short</span></div>`;
    c.appendChild(split);
    c.appendChild(el('div', 'card-note', ro.up >= ro.down
      ? 'Beating the target is what moves a training max up. Most weeks you did.'
      : 'Falling short brings the training max down a little, so the next weeks fit. That is the program working.'));
    root.appendChild(c);
  }

  if (past) return;

  // What happens next
  root.appendChild(el('h2', 'section-title', 'What\'s next'));
  const nextCard = el('section', 'card');
  const n = cycleNo() + 1;
  if (phase === 'deload' || phase === 'training') {
    nextCard.appendChild(el('div', 'card-note', phase === 'deload'
      ? `Week ${E.TOTAL_WEEKS} is a deload: every lift at 60% and no last set to failure, so fatigue drops before cycle ${n}.`
      : `${E.TOTAL_WEEKS - Math.max(0, r.weeks)} weeks left in this cycle. Starting cycle ${n} now ends it early.`));
  }
  nextCard.appendChild(el('div', 'card-note', `Cycle ${n} starts from these ${loadWord()}:`));
  const tms = el('div', `review-next${novice ? ' wide' : ''}`);
  for (const l of r.lifts) tms.appendChild(el('div', 'review-tm')).innerHTML = `<span>${esc(l.name)}</span><b>${esc(l.to || fmtWeight(Math.round(l.end * 10) / 10))}</b>`;
  nextCard.appendChild(tms);
  const label = phase === 'done' ? `Start cycle ${n}` : phase === 'deload' ? `Skip the deload, start cycle ${n}` : `End early, start cycle ${n}`;
  nextCard.appendChild(btn(`btn ${phase === 'done' ? 'cta' : 'ghost block'}`, label, () => confirmNextCycle(r)));
  nextCard.appendChild(btn('btn ghost block', `Change program or days for cycle ${n}`, () => openConfirmSheet(`Set up cycle ${n}?`,
    `You pick the program, exercises and days again, starting from what you have now. Cycle ${cycleNo()}'s log and review stay, and until you start week 1 you can go back.`,
    () => setUpNextCycle(r), 'Set up')));
  root.appendChild(nextCard);
}

function confirmNextCycle(r) {
  const n = cycleNo() + 1;
  openConfirmSheet(`Start cycle ${n}?`,
    `Week 1 starts today with the ${loadWord()} above. Cycle ${cycleNo()}'s log and this review stay under Settings. `
    + (hasRamp() ? 'The return-to-lifting ramp is switched off for the new cycle.' : ''),
    () => startNextCycle(r), `Start cycle ${n}`);
}

/** The next cycle, but through setup first. What was there is kept until week 1 starts. */
function setUpNextCycle(r) {
  const before = JSON.parse(JSON.stringify({ config: state.config, cycle: state.cycle }));
  startNextCycle(r);
  state.cycle = { ...state.cycle, startedOn: null, before };
  setupStep = 0;
  save();
  render();
  window.scrollTo(0, 0);
}
function backToLastCycle() {
  const { config, cycle } = state.cycle.before;
  state.config = config;
  state.cycle = cycle;
  state.cycles = (state.cycles || []).filter((c) => c.number !== cycle.number);
  E.setProgram(programId());
  setupStep = 0;
  invalidateTm();
  save();
  view = 'home';
  render();
  window.scrollTo(0, 0);
}

function startNextCycle(r) {
  const snap = { ...r, endedOn: r.endedOn || localDateStr() };
  state.cycles = [...(state.cycles || []).filter((c) => c.number !== snap.number), snap];
  for (const l of snap.lifts) {
    const lift = state.config.lifts[l.id];
    if (l.end > 0) lift.startTm = Math.round(l.end * 100) / 100;
    lift.startAt = l.startAt || null;
    lift.resets = [];
  }
  state.config.ramp = { ...state.config.ramp, enabled: false };
  state.cycle = { ...state.cycle, number: snap.number + 1, startedOn: localDateStr(), currentWeek: 1 };
  viewWeek = null;
  reviewOf = null;
  invalidateTm();
  save();
  view = 'home';
  render();
  window.scrollTo(0, 0);
}

/* ---------- Setup ------------------------------------------------------- */

function frequencyLabel(k) {
  const n = String(k).replace(/^lf/, '').replace(/x.*/, '');
  if (!E.isLowFrequency(k)) return `${n} days a week · full body`;
  const layout = /x([ab])$/.exec(k)?.[1];
  return `${n} days a week · lower frequency${layout ? `, layout ${layout.toUpperCase()}` : ''}`;
}
function frequencyItems() {
  const prog = E.PROGRAM_LIST.find((x) => x.id === programId());
  return prog.frequencies.map((k) => ({
    value: k, label: frequencyLabel(k),
    sub: E.splitFor(k).map((d) => d.lifts.map((id) => state.config.lifts[id]?.name || id).slice(0, 2).join(' + ')).join(' · ')
  }));
}

function setFrequency(v) {
  if (v === state.config.frequency) return;
  const logged = cycleSessions().map((c) => c.session).some((x) =>
    Object.values(x.lifts || {}).some((e) => e.sets?.some((st) => st.done)));
  // Sessions are filed by day number, and a lift's history and training max
  // are read from its day. A new split puts lifts on other days, so logged
  // weeks would drop out of view (not be deleted) until it is switched back.
  if (logged) {
    openConfirmSheet('Change training days mid-cycle?',
      'Lifts move to different days. Everything logged so far stays saved, but it is filed under the old days, '
      + 'so your training maxes and history go back to the starting maxes until you switch back. '
      + 'Best done at the start of a new cycle.',
      () => applyFrequency(v), 'Change anyway');
    return;
  }
  applyFrequency(v);
}

function applyFrequency(v) {
  state.config.frequency = v;
  // Day moves and extras were made for the old template's days.
  state.config.dayOf = {};
  const n = days().length;
  const defaults = { 2: ['Mon', 'Thu'], 3: ['Mon', 'Wed', 'Fri'], 4: ['Mon', 'Tue', 'Thu', 'Fri'], 5: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], 6: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] };
  state.config.schedule = defaults[n] || Array(n).fill('');
  if (activeDay >= n) activeDay = 0;
  save();
  render();
}

function setUnits(v) {
  if (v === state.profile.units) return;
  if (isConfigured()) {
    // Numbers are stored as typed, without a unit, so switching only relabels
    // them. Say so rather than quietly turning a 100 kg max into 100 lb.
    openConfirmSheet(`Switch to ${v}?`,
      `Training maxes and logged weights keep their numbers and are just relabelled ${v}. `
      + 'Re-enter your starting maxes in the new unit afterwards. Bar, plates and the jump each implement loads in reset to the usual for ' + v + '.',
      () => applyUnits(v), `Switch to ${v}`);
    return;
  }
  applyUnits(v);
}

function applyUnits(v) {
  state.profile.units = v;
  state.profile.rounding = v === 'kg' ? 2.5 : 5;
  state.profile.increments = { ...E.DEFAULT_INCREMENTS[v === 'kg' ? 'kg' : 'lb'] };
  state.profile.stackStep = E.DEFAULT_STACK_STEP[v === 'kg' ? 'kg' : 'lb'];
  state.profile.barWeight = v === 'kg' ? 20 : 45;
  state.profile.plates = v === 'kg' ? [25, 20, 15, 10, 5, 2.5, 1.25] : [45, 35, 25, 10, 5, 2.5];
  delete state.profile.platesBy; // sizes in the other unit
  delete state.profile.stacks;
  save();
  render();
}

/* ---------- Program planner ------------------------------------------- */

/*
 * The plan for a normal week: which day each lift is on, its starting max,
 * the upper back and accessory work for each day, and how that adds up per
 * muscle group. Onboarding walks through it in steps; Settings shows it on
 * one page. Accessories and upper back are copied into a workout when it is
 * opened, so changing them only affects workouts not yet started.
 */
const MUSCLES = ['Chest', 'Back', 'Shoulders', 'Legs', 'Biceps', 'Triceps', 'Core', 'Calves'];
const SLOT_MUSCLES = {
  squat: ['Legs'], bench: ['Chest'], deadlift: ['Back', 'Legs'], ohp: ['Shoulders'],
  squatAux1: ['Legs'], squatAux2: ['Legs'], benchAux1: ['Chest'], benchAux2: ['Chest'],
  deadliftAux: ['Legs'], ohpAux: ['Shoulders'],
  back1: ['Back'], back2: ['Back'], back3: ['Back'],
  nPec1: ['Chest'], nPec2: ['Chest'], nDelt1: ['Shoulders'], nDelt2: ['Shoulders'], nRow1: ['Back'], nRow2: ['Back'],
  nPull1: ['Back'], nPull2: ['Back'], nHip1: ['Legs'], nHip2: ['Legs'], nKnee1: ['Legs'], nKnee2: ['Legs'],
  nHam: ['Legs'], nQuad: ['Legs'], nCalf1: ['Calves'], nCalf2: ['Calves']
};

/** A first guess from the name, so a new accessory rarely needs its muscles picked. */
function guessMuscles(name) {
  const n = String(name || '').toLowerCase();
  const legWork = /\bleg\b|\blegs\b|\bhams?(trings?)?\b|nordic/.test(n);
  const rules = [
    [/curl|bicep|preacher/, 'Biceps', () => !legWork],
    [/curl/, 'Legs', () => legWork],
    [/push ?down|tricep|skull|overhead extension|kickback|\bdips?\b|close.grip/, 'Triceps'],
    [/lateral|rear delt|face pull|\braises?\b|shoulder|upright|delt/, 'Shoulders', () => !/leg raise|calf/.test(n)],
    [/\bfly|flye|pec|chest|crossover|push.?up/, 'Chest', () => !/rear|reverse/.test(n)],
    [/row|pull.?up|chin|pull.?down|\blats?\b|shrug|pullover|face pull/, 'Back'],
    [/\bleg\b|squat|lunge|split|\bhams?(trings?)?\b|glute|hip thrust|step.?up|adduct|abduct|quad|leg extension/, 'Legs', () => !/leg raise/.test(n)],
    [/calf|calves/, 'Calves'],
    [/crunch|plank|\babs?\b|core|leg raise|rollout|pallof|oblique|sit.?up/, 'Core']
  ];
  const out = [];
  for (const [re, m, ok] of rules) if (re.test(n) && (!ok || ok()) && !out.includes(m)) out.push(m);
  return out.slice(0, 2);
}

/** A lift slot's muscles are fixed: every listed alternative trains the same groups. */
function liftMuscles(liftId) {
  // Novice vanity lifts have no pattern: their muscles follow the exercise picked.
  if (/^nVan\d$/.test(liftId)) return guessMuscles(state.config.lifts[liftId]?.name);
  return SLOT_MUSCLES[liftId] || [];
}

/** Each training day's extras, padded to the number of days. */
function dayExtras() {
  const n = days().length;
  if (!Array.isArray(state.config.extras)) state.config.extras = [];
  for (let i = 0; i < n; i++) {
    const x = state.config.extras[i];
    if (!x || typeof x !== 'object') state.config.extras[i] = { upperBack: '', accessories: [] };
    else if (!Array.isArray(x.accessories)) x.accessories = [];
  }
  return state.config.extras;
}

/*
 * Balance guidance, from Stronger By Science's own material only. Each rule
 * names its source on screen. See the planner rules doc for the full list.
 *   R1 one lift per movement pattern per day    SBS workbook day templates
 *   R2 squat and deadlift never on one day       SBS workbook day templates
 *   R3 each pattern on two days a week           SBS workbook day templates
 *   R4 weekly sets: <10 low, 10-20 moderate      Nuckols, "The new training volume"
 *   R5 fractional sets (helpers count half)      Nuckols, "The new training volume"
 *   R6 2+ days per muscle slightly better        Nuckols, "Training frequency for muscle growth"
 *   R7 upper back on 2 or 3 days                 SBS instructions ("2-3 times per week is probably sufficient")
 *   R8 at most 3 accessories a day               SBS workbook (three accessory rows per day)
 *   R9 accessories for muscles not already       SBS instructions ("muscle groups that aren't
 *      trained heavily (over 20 sets is high)     already being trained heavily"), with R4's bands
 *   R10 slots take only the workbook's list      SBS workbook Quick Setup dropdowns
 * R1, R2, R8 and R9 are enforced: a move or an addition that breaks one is refused,
 * with the reason. The rest are advice.
 */
const SRC = {
  workbook: 'SBS workbook day templates',
  volume: 'Nuckols, The new training volume (SBS)',
  frequency: 'Nuckols, Training frequency for muscle growth (SBS)',
  upperBack: 'SBS program instructions',
  accessories: 'SBS program instructions, accessories',
  slots: 'SBS workbook, Quick Setup dropdowns'
};
// Muscle groups the volume rule applies to. Core and calves are counted but not flagged.
const VOLUME_MUSCLES = ['Chest', 'Back', 'Shoulders', 'Legs', 'Biceps', 'Triceps'];
const SUGGEST = {
  Chest: ['Cable flyes', 'Pec deck'], Back: ['Lat pulldown', 'Cable rows'], Shoulders: ['Lateral raises', 'Rear delt flyes'],
  Legs: ['Leg curls', 'Leg extensions'], Biceps: ['Cable curls', 'Hammer curls'], Triceps: ['Triceps pushdowns', 'Overhead extensions'],
  Core: ['Cable crunches', 'Hanging leg raises'], Calves: ['Calf raises']
};
const SLOT_PATTERN = {
  squat: 'squat', squatAux1: 'squat', squatAux2: 'squat', deadlift: 'hinge', deadliftAux: 'hinge',
  bench: 'horizontal press', benchAux1: 'horizontal press', benchAux2: 'horizontal press', ohp: 'overhead press', ohpAux: 'overhead press',
  back1: 'upper back', back2: 'upper back', back3: 'upper back',
  nPec1: 'horizontal press', nPec2: 'horizontal press', nDelt1: 'overhead press', nDelt2: 'overhead press',
  nRow1: 'upper back', nRow2: 'upper back', nPull1: 'upper back', nPull2: 'upper back',
  nHip1: 'hinge', nHip2: 'hinge', nKnee1: 'squat', nKnee2: 'squat'
};
// Helpers each slot works hard enough to count as half a set (R5).
const SLOT_HELPERS = {
  bench: ['Triceps', 'Shoulders'], benchAux1: ['Triceps', 'Shoulders'], benchAux2: ['Triceps', 'Shoulders'],
  ohp: ['Triceps'], ohpAux: ['Triceps'], deadliftAux: ['Back'],
  back1: ['Biceps'], back2: ['Biceps'], back3: ['Biceps'],
  nPec1: ['Triceps', 'Shoulders'], nPec2: ['Triceps', 'Shoulders'], nDelt1: ['Triceps'], nDelt2: ['Triceps'],
  nRow1: ['Biceps'], nRow2: ['Biceps'], nPull1: ['Biceps'], nPull2: ['Biceps'], nHip1: ['Back']
};
function namePattern(name) {
  const n = String(name || '').toLowerCase();
  if (/romanian|rdl|stiff|good ?morning|deadlift|block pull|rack pull|hip thrust|back extension|hyperextension/.test(n)) return 'hinge';
  if (/squat|leg press|lunge|split squat|step.?up|hack/.test(n)) return 'squat';
  if (/overhead press|shoulder press|military|push press|\bohp\b|arnold/.test(n)) return 'overhead press';
  if (/bench|chest press|floor press|incline press|decline press|push.?up|dips?\b/.test(n)) return 'horizontal press';
  return null;
}
/** Full and half muscles for a free-named exercise (R5): rows and pulldowns work the biceps by half. */
function nameHelpers(name, primary) {
  const n = String(name || '').toLowerCase();
  const out = [];
  if (primary.includes('Back') && /row|pull|chin/.test(n) && !primary.includes('Biceps')) out.push('Biceps');
  if (primary.includes('Chest') && /press|push.?up|dip/.test(n) && !primary.includes('Triceps')) out.push('Triceps');
  return out;
}

/** Everything on a day as { key, name, pattern, liftId }. */
function planDayItems(i) {
  const d = days()[i];
  const x = dayExtras()[i];
  if (!d) return [];
  return d.lifts.map((id) => ({ key: `lift:${id}`, name: state.config.lifts[id]?.name || id, pattern: SLOT_PATTERN[id], liftId: id }))
    .concat((x.accessories || []).map((a, j) => ({ key: `acc:${i}:${j}`, name: a.name, pattern: namePattern(a.name), liftId: null })));
}

/**
 * Why an exercise may not go on a day, or null. item = { name, pattern,
 * liftId?, accessory? }; skipKey leaves the item's own row out when it is
 * already on that day. Only the hard rules (R1, R2, R8) are checked here.
 */
function placeProblem(item, dayIndex, skipKey) {
  const dayName = days()[dayIndex].name;
  const others = planDayItems(dayIndex).filter((o) => o.key !== skipKey);
  // Lower-frequency templates pair same-pattern lifts on purpose, so R1 and R2 are full-body rules only.
  const fullBody = patternRulesOn();
  if (item.pattern && fullBody) {
    const same = others.find((o) => o.pattern === item.pattern);
    if (same) {
      return { src: SRC.workbook, row: same.key,
        text: `${dayName} already has ${same.name}, another ${item.pattern}. SBS's full-body templates put one lift of each pattern on a day, so the other one goes on a different day.` };
    }
  }
  const mainHere = (id) => others.some((o) => o.liftId === id);
  if (fullBody && item.liftId === 'squat' && mainHere('deadlift')) {
    return { src: SRC.workbook, row: 'lift:deadlift', text: `${dayName} already has your main deadlift. SBS's full-body templates never put the main squat and the main deadlift on one day.` };
  }
  if (fullBody && item.liftId === 'deadlift' && mainHere('squat')) {
    return { src: SRC.workbook, row: 'lift:squat', text: `${dayName} already has your main squat. SBS's full-body templates never put the main squat and the main deadlift on one day.` };
  }
  if (item.accessory) {
    const n = others.filter((o) => !o.liftId).length;
    if (n >= E.ACCESSORY_SLOTS_PER_DAY) {
      return { src: SRC.accessories,
        text: `${dayName} already has ${n} accessories, as many rows as the SBS sheet gives a day. SBS advises being judicious with accessories rather than filling every slot.` };
    }
  }
  return null;
}

/** R1 and R2 come from the full-body day sheets; LF and Novice sheets pair same-pattern lifts on purpose. */
const patternRulesOn = () => !E.isLowFrequency(state.config.frequency) && !E.PROGRAMS[programId()].freeDays;

/** Why a dragged row may not be dropped on a day, or null. */
function dropProblem(key, toDay) {
  if (key.startsWith('lift:')) {
    const id = key.slice(5);
    if (dayIndexFor(id) === toDay) return null;
    if (E.isLowFrequency(state.config.frequency)) {
      return { src: SRC.workbook,
        text: 'The lower-frequency version of SBS groups each lift with related ones on set days, so lifts stay where the workbook puts them. Choose a full-body week to move them.' };
    }
    return placeProblem({ name: state.config.lifts[id]?.name, pattern: SLOT_PATTERN[id], liftId: id }, toDay);
  }
  const [, from, j] = key.split(':').map(Number);
  if (from === toDay) return null;
  const a = dayExtras()[from].accessories[j];
  return placeProblem({ name: a.name, pattern: namePattern(a.name), accessory: true }, toDay);
}

/**
 * R9: an accessory for a muscle that already gets over 20 sets a week is
 * refused. without = the accessory being edited, left out of the count.
 */
function heavyMuscleProblem(muscles, without) {
  const tally = muscleBalance(without);
  for (const m of muscles) {
    if (VOLUME_MUSCLES.includes(m) && tally[m].sets > 20) {
      return { src: SRC.accessories,
        text: `${m} already gets ${fmtNum(tally[m].sets)} sets a week, which SBS counts as high volume. SBS advises choosing accessories for weak points or muscle groups that aren't already trained heavily.` };
    }
  }
  return null;
}

/** Warnings for one training day: [{ level, text, src, rows: [dragKey] }]. */
function dayWarnings(i) {
  const d = days()[i];
  const x = dayExtras()[i];
  if (!d) return [];
  const out = [];
  const entries = d.lifts.map((id) => ({ key: `lift:${id}`, name: state.config.lifts[id]?.name || id, pattern: SLOT_PATTERN[id], main: E.isMainLift(id) }))
    .concat((x.accessories || []).map((a, j) => ({ key: `acc:${i}:${j}`, name: a.name, pattern: namePattern(a.name), main: false })));
  const byPattern = {};
  for (const e of entries) if (e.pattern) (byPattern[e.pattern] = byPattern[e.pattern] || []).push(e);
  const fullBody = patternRulesOn();
  for (const [pattern, list] of Object.entries(byPattern)) {
    if (list.length < 2 || !fullBody) continue;
    const lead = list.find((e) => e.main) || list[0];
    const others = list.filter((e) => e !== lead);
    out.push({ level: 'warn', src: SRC.workbook, rows: others.map((e) => e.key),
      text: `${others.map((e) => e.name).join(' and ')} ${others.length > 1 ? 'are' : 'is'} another ${pattern} on the same day as ${lead.name}. `
        + 'SBS\'s full-body templates never put two lifts of one pattern on a day: move it to a day without one.' });
  }
  const mains = d.lifts.filter((id) => E.isMainLift(id));
  if (fullBody && mains.includes('squat') && mains.includes('deadlift')) {
    out.push({ level: 'warn', src: SRC.workbook, rows: ['lift:deadlift'], text: 'SBS\'s full-body templates never put squat and deadlift on the same day. Move one of them.' });
  }
  if (!d.lifts.length) out.push({ level: 'info', rows: [], text: 'No program lifts on this day yet. Drag one here.' });
  return out;
}

/** Weekly sets per muscle group, counted fractionally (R5), and the days each is trained. */
function muscleBalance(without) {
  const tally = Object.fromEntries(MUSCLES.map((m) => [m, { sets: 0, days: new Set(), exercises: 0 }]));
  const add = (full, half, sets, day) => {
    for (const m of full) { tally[m].sets += sets; tally[m].days.add(day); tally[m].exercises += 1; }
    for (const m of half) if (!full.includes(m)) { tally[m].sets += sets / 2; tally[m].days.add(day); }
  };
  const extras = dayExtras();
  days().forEach((d, i) => {
    for (const id of d.lifts) add(liftMuscles(id), SLOT_HELPERS[id] || [], setsFor(id), i);
    const x = extras[i];
    if (x?.upperBack && upperBackOn()) {
      const full = guessMuscles(x.upperBack).filter((m) => m === 'Back');
      add(full.length ? full : ['Back'], ['Biceps'], 3, i);
    }
    for (const a of x?.accessories || []) {
      if (a === without) continue;
      const full = accessoryMuscles(a);
      add(full, nameHelpers(a.name, full), Number(a.sets) || 3, i);
    }
  });
  for (const m of MUSCLES) tally[m].days = tally[m].days.size;
  return tally;
}

/** Weekly advice: [{ level, text, src, muscle? }]. */
function weekAdvice() {
  const tally = muscleBalance();
  const out = [];
  for (const m of VOLUME_MUSCLES) {
    const t = tally[m];
    if (t.sets < 10) {
      out.push({ level: 'warn', muscle: m, src: SRC.volume,
        text: `${m}: ${fmtNum(t.sets)} sets a week, which SBS calls low volume (under 10). More volume tends to mean more growth.` });
    } else if (t.days === 1) {
      out.push({ level: 'info', src: SRC.frequency,
        text: `${m} is only trained on one day. Spreading the same sets over two days grows slightly more.` });
    }
  }
  const patterns = {};
  days().forEach((d) => { for (const id of d.lifts) patterns[SLOT_PATTERN[id]] = (patterns[SLOT_PATTERN[id]] || 0) + 1; });
  for (const p of ['squat', 'hinge', 'horizontal press', 'overhead press']) {
    if (patterns[p] === 1) out.push({ level: 'info', src: SRC.workbook, text: `Only one ${p} lift this week. SBS's templates train each pattern twice: the main lift on one day, an auxiliary on another.` });
  }
  const ubDays = dayExtras().slice(0, days().length).filter((x) => x.upperBack).length;
  if (ubDays < 2 && upperBackOn()) {
    out.push({ level: 'warn', src: SRC.upperBack, fix: { label: '+ Add upper back to 2 days', run: fillUpperBack },
      text: `Upper back on ${ubDays === 0 ? 'no days' : 'one day'}. SBS suggests a row or pull-up on 2 or 3 days a week.` });
  }
  return out;
}

/** R7 for someone who doesn't know: a row and a pull-up on the two lightest days without one. */
function fillUpperBack() {
  const extras = dayExtras();
  const n = days().length;
  const used = extras.slice(0, n).filter((x) => x.upperBack).map((x) => x.upperBack);
  const free = days().map((d, i) => i).filter((i) => !extras[i].upperBack)
    .sort((a, b) => days()[a].lifts.length - days()[b].lifts.length);
  const picks = ['Chest supported rows', 'Pull-ups'].filter((p) => !used.includes(p));
  let added = used.length;
  for (const i of free) {
    if (added >= 2) break;
    extras[i].upperBack = picks.shift() || 'Chest supported rows';
    added++;
  }
  save();
  render();
  toast('Upper back added to 2 days');
}

/** The day with the least on it, where an extra exercise fits best. */
function lightestDay(name) {
  let best = -1, bestN = Infinity;
  days().forEach((d, i) => {
    if (placeProblem({ name, pattern: namePattern(name), accessory: true }, i)) return;
    const n = d.lifts.length + (dayExtras()[i].accessories || []).length;
    if (n < bestN) { best = i; bestN = n; }
  });
  return best;
}

function addSuggested(name, muscle) {
  const i = lightestDay(name);
  if (i < 0) {
    alertSheet('No room for it', `Every day already has ${E.ACCESSORY_SLOTS_PER_DAY} accessories, the most the SBS sheet gives a day. Swap one out instead.`);
    return;
  }
  dayExtras()[i].accessories.push({ name, sets: 3, reps: '10–15', muscles: [muscle] });
  save();
  render();
  toast(`${name} added to ${days()[i].name}`);
}

function balanceCard() {
  const card = settingsCard('Weekly sets per muscle');
  const tally = muscleBalance();
  const max = Math.max(20, ...Object.values(tally).map((t) => t.sets));
  const grid = el('div', 'balance');
  for (const m of MUSCLES) {
    const t = tally[m];
    const tracked = VOLUME_MUSCLES.includes(m);
    const tone = !tracked ? (t.sets ? ' neutral' : ' none') : t.sets < 10 ? ' low' : t.sets > 20 ? ' high' : ' ok';
    const row = el('div', `balance-row${tone}`);
    row.innerHTML = `<span class="balance-name">${esc(m)}</span>`
      + `<span class="balance-bar"><i style="width:${Math.min(100, (t.sets / max) * 100)}%"></i><u style="left:${(10 / max) * 100}%"></u><u style="left:${(20 / max) * 100}%"></u></span>`
      + `<b>${fmtNum(t.sets)}</b><small>${t.days ? `${t.days} day${t.days === 1 ? '' : 's'}` : '—'}</small>`;
    grid.appendChild(row);
  }
  card.appendChild(grid);
  card.appendChild(el('div', 'card-note', 'Sets a week. Helpers count half: a row is half a set for biceps. '
    + 'The marks are 10 and 20 sets: SBS calls under 10 low, 10 to 20 moderate and over 20 high, and finds more tends to grow more. '
    + 'Core and calves are counted but not flagged.'));
  const advice = weekAdvice();
  const box = el('div', 'advice');
  for (const a of advice) {
    const item = el('div', `advice-item ${a.level}`);
    item.appendChild(el('span', null, a.text));
    if (a.src) item.appendChild(el('small', 'advice-src', `Source: ${a.src}`));
    if (a.muscle && SUGGEST[a.muscle]) {
      const chips = el('div', 'chip-row wrap');
      for (const name of SUGGEST[a.muscle]) chips.appendChild(btn('chip-btn', `+ ${name}`, () => addSuggested(name, a.muscle)));
      item.appendChild(chips);
    }
    if (a.fix) {
      const chips = el('div', 'chip-row wrap');
      chips.appendChild(btn('chip-btn', a.fix.label, a.fix.run));
      item.appendChild(chips);
    }
    box.appendChild(item);
  }
  if (!advice.some((a) => a.level === 'warn')) box.appendChild(el('div', 'advice-item good', 'Every main muscle group gets at least moderate weekly volume, and the days follow SBS\'s patterns.'));
  card.appendChild(box);
  return card;
}

/*
 * The implement button on a lift row. Changing it changes the smallest jump
 * the lift is rounded to, so every weight derived from it is recomputed.
 */
function implementButton(liftId) {
  const lift = state.config.lifts[liftId];
  const current = implementOf(liftId);
  const b = btn('nv-impl', `${E.IMPLEMENT_LABELS[current]} · ${fmtWeight(stepFor(liftId))} steps`, () => {
    const items = E.IMPLEMENTS.filter((i) => i !== 'bodyweight').map((i) => ({
      value: i,
      label: E.IMPLEMENT_LABELS[i],
      sub: `${fmtWeight(E.incrementFor(i, state.profile.increments, state.profile.rounding))} steps`
    }));
    pickerSheet(`${lift.name} · loaded with`, items, current, (v) => {
      lift.implement = v;
      invalidateTm();
      save();
      render();
    }, 'Sets the smallest jump this lift is rounded to, and the loading graphic on each set. '
      + 'Change the steps themselves under Bar and plates.');
  });
  const drawing = G.glyph(current);
  if (drawing) {
    b.insertAdjacentHTML('afterbegin', drawing.replace('class="glyph"', 'class="impl-glyph" aria-hidden="true"'));
  }
  b.setAttribute('aria-label', `${lift.name}: loaded with ${E.IMPLEMENT_LABELS[current]}. Change`);
  return b;
}

/** Step 2: each lift slot, the exercise that fills it and its starting max. */
function liftsCard(title) {
  const card = settingsCard(title);
  card.appendChild(el('div', 'card-note', isNovice() ? 'Tap a name to swap in an alternative.' : 'Tap a name to swap in an alternative. No max leaves a lift out of the program.'));
  const group = (label, slots) => {
    card.appendChild(el('div', 'eyebrow', label));
    for (const slot of slots) {
      const id = slot.id;
      const lift = state.config.lifts[id];
      const row = el('div', `plan-lift${lift.startTm ? '' : ' off'}`);
      const name = btn('plan-lift-name', null, () => openAlternativesSheet(id));
      name.innerHTML = `<b>${esc(lift.name)}<span class="chev">${ICONS.chevron}</span></b><span>${esc(slot.slot)} · ${esc(liftMuscles(id).join(', '))}</span>`;
      name.setAttribute('aria-label', `${lift.name}, ${slot.slot}. Choose an alternative`);
      row.appendChild(name);
      if (isNovice()) {
        // Novice: a starting weight you can do 3 × 8 with comfortably, or for bodyweight, reps per set.
        const bw = !!lift.bodyweight;
        const v = btn(`val tm${lift.startTm ? '' : ' planned'}`, lift.startTm ? (bw ? `${liftValue(id)} reps` : fmtWeight(liftValue(id))) : (bw ? 'Add reps' : 'Add weight'), () => openValueSheet(id));
        v.setAttribute('aria-label', `${lift.name} ${bw ? 'reps' : 'starting weight'}`);
        row.appendChild(v);
        row.classList.add('nv');
        const tog = btn(`nv-kind${bw ? ' on' : ''}`, bw ? 'Bodyweight · switch to weighted' : 'Weighted · switch to bodyweight', () => {
          lift.bodyweight = !bw; lift.startTm = null; lift.startAt = null;
          lift.implement = E.implementFromName(lift.name, lift.bodyweight);
          invalidateTm(); save(); render();
        });
        tog.setAttribute('aria-label', `${lift.name}: switch to ${bw ? 'weighted' : 'bodyweight'}`);
        row.appendChild(tog);
        if (!bw) row.appendChild(implementButton(id));
        card.appendChild(row);
        continue;
      }
      const tm = btn(`val tm${lift.startTm ? '' : ' planned'}`, lift.startTm ? fmtWeight(Math.round(liftValue(id) * 10) / 10) : 'Add TM', () => openValueSheet(id));
      tm.setAttribute('aria-label', `${lift.name} training max`);
      row.appendChild(tm);
      row.appendChild(implementButton(id));
      card.appendChild(row);
    }
  };
  if (isNovice()) {
    for (const g of ['Pressing', 'Pulling', 'Legs', 'Calves', 'Vanity lifts']) group(g, E.NOVICE_SLOTS.filter((x) => x.group === g));
    return card;
  }
  group('Main lifts', E.MAIN_SLOTS);
  if (E.PROGRAMS[programId()].slotIntensity) {
    // Linear Progression sets each slot's intensity on its own (82.5% or 75%).
    group('Auxiliaries · lighter than the main lifts', E.AUX_SLOTS);
    group('Back exercises', E.BACK_SLOTS);
  } else {
    const gap = Math.round((E.intensityForWeek(1, false) - E.intensityForWeek(1, true)) * 100);
    group(`Auxiliaries · ${gap} points lower`, E.AUX_SLOTS);
  }
  card.appendChild(btn('btn ghost block', 'Estimate a max from a set I have done', openEstimator));
  return card;
}

/**
 * Step 3: each day with its lifts, upper back and accessories. Hold and drag
 * any lift or accessory to another day. Rows that clash light up yellow, with
 * the reason under the day.
 */
function arrangeCard(title) {
  const card = settingsCard(title);
  card.appendChild(el('div', 'card-note', 'Hold an exercise and drag it to another day. A day turns red when SBS doesn\'t allow the move there, and says why. Yellow means something to look at.'));
  const extras = dayExtras();
  days().forEach((d, i) => {
    const x = extras[i];
    const warnings = dayWarnings(i);
    const flagged = new Set(warnings.flatMap((w) => w.rows));
    const group = el('div', `plan-day${warnings.some((w) => w.level === 'warn') ? ' has-warn' : ''}`);
    group.dataset.day = String(i);
    const head = el('div', 'plan-day-head');
    head.appendChild(el('span', 'eyebrow', `${d.name}${state.config.schedule?.[i] ? ` · ${state.config.schedule[i]}` : ''}`));
    const n = d.lifts.length + (x.upperBack && upperBackOn() ? 1 : 0) + x.accessories.length;
    head.appendChild(el('span', 'plan-day-count', `${n} exercise${n === 1 ? '' : 's'} · ~${Math.round((n * 3.2 * 2.6 + 12) / 5) * 5} min`));
    group.appendChild(head);

    const gripRow = (key, cls, inner, onTap) => {
      const row = el('div', `plan-lift ${cls}${flagged.has(key) ? ' flag' : ''}`);
      row.dataset.drag = key;
      const grip = el('span', 'grip');
      grip.innerHTML = ICONS.grip;
      grip.setAttribute('aria-hidden', 'true');
      row.appendChild(grip);
      const name = btn('plan-lift-name', null, onTap);
      name.innerHTML = inner;
      row.appendChild(name);
      return row;
    };
    for (const id of d.lifts) {
      const lift = state.config.lifts[id];
      const row = gripRow(`lift:${id}`, E.isMainLift(id) ? 'main' : 'aux',
        `<b>${esc(lift.name)}</b><span>${slotKind(id)} · ${esc(fmtWeight(lift.startTm))} · ${esc(liftMuscles(id).join(', '))}</span>`,
        () => openAlternativesSheet(id));
      group.appendChild(row);
    }
    const ub = btn('plan-lift plan-btn ub', null, () => {
      const items = [{ value: '', label: 'None' }].concat(E.UPPER_BACK_OPTIONS.map((n_) => ({ value: n_, label: n_ })));
      pickerSheet(`${d.name}: upper back`, items, x.upperBack || '', (v) => { x.upperBack = v; save(); render(); });
    });
    ub.innerHTML = x.upperBack
      ? `<span class="plan-lift-name"><b>${esc(x.upperBack)}</b><span>Upper back · 3 sets · tap to change</span></span><span class="list-chev">${ICONS.next}</span>`
      : `<span class="plan-lift-name"><b class="muted">+ Choose an upper back exercise</b><span>Optional · a row or pull-up for this day</span></span><span class="list-chev">${ICONS.next}</span>`;
    if (upperBackOn()) group.appendChild(ub);
    x.accessories.forEach((a, j) => {
      const row = gripRow(`acc:${i}:${j}`, 'acc',
        `<b>${esc(a.name)}</b><span>${Number(a.sets) || 3} × ${esc(a.reps || '8–12')} · ${esc(accessoryMuscles(a).join(', ') || 'muscle not known')}</span>`,
        () => openPlanAccessorySheet(i, j));
      const chev = el('span', 'list-chev');
      chev.innerHTML = ICONS.next;
      row.appendChild(chev);
      group.appendChild(swipeable(row, { label: 'Delete', name: `${a.name} from the plan`, act: () => { x.accessories.splice(j, 1); save(); render(); } }));
    });
    if (x.accessories.length >= E.ACCESSORY_SLOTS_PER_DAY) {
      group.appendChild(el('div', 'plan-add full', `${E.ACCESSORY_SLOTS_PER_DAY} of ${E.ACCESSORY_SLOTS_PER_DAY} accessories: the SBS sheet's rows for a day are full`));
    } else {
      group.appendChild(btn('plan-add', `+ Add accessory to ${d.name} · ${x.accessories.length} of ${E.ACCESSORY_SLOTS_PER_DAY}`, () => openPlanAccessorySheet(i, -1)));
    }
    for (const w of warnings) {
      const box = el('div', `day-warn ${w.level}`, w.text);
      if (w.src) box.appendChild(el('small', 'advice-src', `Source: ${w.src}`));
      group.appendChild(box);
    }
    card.appendChild(group);
  });
  enableDrag(card, (key, toDay) => {
    const problem = dropProblem(key, toDay);
    if (problem) { toast(`Not moved. ${problem.text}`, 4200); return; }
    if (key.startsWith('lift:')) {
      const liftId = key.slice(5);
      if (dayIndexFor(liftId) === toDay) return;
      state.config.dayOf = { ...(state.config.dayOf || {}), [liftId]: toDay };
      invalidateTm();
      save();
      render();
      toast(`${state.config.lifts[liftId].name} moved to ${days()[toDay].name}`);
      return;
    }
    const [, from, j] = key.split(':').map(Number);
    if (from === toDay) return;
    const [moved] = extras[from].accessories.splice(j, 1);
    extras[toDay].accessories.push(moved);
    save();
    render();
    toast(`${moved.name} moved to ${days()[toDay].name}`);
  }, dropProblem);
  return card;
}

/**
 * Hold-and-drag between the day groups (.plan-day) of a card. A short hold
 * (350 ms) without moving picks the row up, so ordinary scrolling still
 * works; touchmove is then cancelled so the page stays put while dragging.
 */
function enableDrag(container, onDrop, validate) {
  let timer = null, dragging = null, ghost = null, startX = 0, startY = 0, target = null;
  let lastX = 0, lastY = 0, scroller = null;
  // Near the top or bottom edge the page scrolls by itself, so a far day is reachable.
  const autoScroll = () => {
    if (!dragging) { scroller = null; return; }
    const edge = 90;
    // The tab bar is hidden during setup; measure it rather than assume it.
    const nav = document.getElementById('nav');
    const navTop = nav && nav.offsetParent !== null ? nav.getBoundingClientRect().top : window.innerHeight;
    const bottom = Math.min(window.innerHeight, navTop);
    // Capped, so a day can be aimed at instead of shooting past it.
    const speed = (d) => Math.min(10, Math.ceil(d / 8));
    let dy = 0;
    if (lastY < edge) dy = -speed(edge - lastY);
    else if (lastY > bottom - edge) dy = speed(lastY - (bottom - edge));
    if (dy) { window.scrollBy(0, dy); move(lastX, lastY); }
    scroller = requestAnimationFrame(autoScroll);
  };
  const point = (ev) => (ev.touches ? ev.touches[0] : ev);
  const clearTarget = () => {
    target?.classList.remove('drop', 'drop-bad');
    target?.querySelector('.clash')?.classList.remove('clash');
    document.querySelector('.drop-reason')?.remove();
    target = null;
  };
  // A day the row may not go to turns red and says why while it is over it.
  const markTarget = (g) => {
    target = g;
    if (!g) return;
    const day = Number(g.dataset.day);
    const problem = validate ? validate(dragging.dataset.drag, day) : null;
    if (!problem) { g.classList.add('drop'); return; }
    g.classList.add('drop-bad');
    if (problem.row) g.querySelector(`[data-drag="${problem.row}"]`)?.classList.add('clash');
    // Pinned above the tab bar, where the finger and the dragged row don't cover it.
    const box = el('div', 'drop-reason', problem.text);
    box.setAttribute('role', 'alert');
    if (problem.src) box.appendChild(el('small', 'advice-src', `Source: ${problem.src}`));
    document.body.appendChild(box);
  };
  const groupAt = (x, y) => document.elementFromPoint(x, y)?.closest('.plan-day');
  const cleanup = () => {
    clearTimeout(timer);
    timer = null;
    ghost?.remove();
    ghost = null;
    dragging?.classList.remove('lifting');
    dragging = null;
    clearTarget();
    document.body.classList.remove('dragging');
  };
  const begin = (row, x, y) => {
    dragging = row;
    row.classList.add('lifting');
    document.body.classList.add('dragging');
    const r = row.getBoundingClientRect();
    ghost = row.cloneNode(true);
    ghost.className = 'plan-ghost';
    ghost.style.width = `${r.width}px`;
    ghost.style.left = `${r.left}px`;
    ghost.style.top = `${r.top}px`;
    ghost.dataset.dx = String(x - r.left);
    ghost.dataset.dy = String(y - r.top);
    document.body.appendChild(ghost);
    if (navigator.vibrate) { try { navigator.vibrate(15); } catch { /* unsupported */ } }
    lastX = x; lastY = y;
    if (!scroller) scroller = requestAnimationFrame(autoScroll);
  };
  const move = (x, y) => {
    lastX = x; lastY = y;
    if (!ghost) return;
    ghost.style.left = `${x - Number(ghost.dataset.dx)}px`;
    ghost.style.top = `${y - Number(ghost.dataset.dy)}px`;
    const g = groupAt(x, y);
    if (g !== target) {
      clearTarget();
      markTarget(g && container.contains(g) ? g : null);
    }
  };
  const down = (ev) => {
    const row = ev.target.closest('[data-drag]');
    if (!row || !container.contains(row)) return;
    if (ev.type === 'pointerdown' && ev.pointerType !== 'mouse') return;   // touch handled below
    const p = point(ev);
    startX = p.clientX; startY = p.clientY;
    timer = setTimeout(() => begin(row, startX, startY), 350);
  };
  const moved = (ev) => {
    const p = point(ev);
    if (!dragging) {
      if (timer && Math.hypot(p.clientX - startX, p.clientY - startY) > 8) { clearTimeout(timer); timer = null; }
      return;
    }
    ev.preventDefault();
    move(p.clientX, p.clientY);
  };
  const up = (ev) => {
    if (dragging) {
      ev.preventDefault();
      const key = dragging.dataset.drag;
      const day = target ? Number(target.dataset.day) : null;
      // The tap that ends a drag must not also open the row.
      const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 60);
      cleanup();
      if (day != null) onDrop(key, day);
      return;
    }
    cleanup();
  };
  container.addEventListener('touchstart', down, { passive: true });
  container.addEventListener('touchmove', moved, { passive: false });
  container.addEventListener('touchend', up);
  container.addEventListener('touchcancel', cleanup);
  container.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', (ev) => { if (ev.pointerType === 'mouse') moved(ev); });
  window.addEventListener('pointerup', (ev) => { if (ev.pointerType === 'mouse') up(ev); });
  container.addEventListener('contextmenu', (ev) => { if (ev.target.closest('[data-drag]')) ev.preventDefault(); });
}

/** Swap a lift for one of the program's listed alternatives for that slot. */
function openAlternativesSheet(liftId) {
  const slot = E.allSlots().find((x) => x.id === liftId);
  const lift = state.config.lifts[liftId];
  const options = E.alternativesFor(liftId).slice();
  // An older plan may hold a name from before the lists; keep showing it so it can be swapped out.
  if (!options.includes(lift.name)) options.unshift(lift.name);
  // Linear Progression lists the main lift again in its auxiliary slots, run lighter, so names may repeat there.
  const unique = E.PROGRAMS[programId()].uniqueNames !== false;
  const takenBy = (n) => unique && E.allSlots().find((s) => s.id !== liftId && state.config.lifts[s.id]?.name === n);
  const items = options.map((n) => {
    const other = takenBy(n);
    const sub = other ? `Already your ${other.slot.toLowerCase()}` : n === E.defaultNameFor(liftId) ? 'Program default' : null;
    return { value: n, label: n, sub, disabled: !!other };
  });
  pickerSheet(`${slot.slot}`, items, lift.name, (name) => {
    if (name === lift.name) return;
    const hadData = cycleSessions().some((c) => c.session.lifts?.[liftId]?.sets?.some((x) => x.done));
    const apply = () => replaceLift(liftId, name);
    if (hadData) {
      openConfirmSheet(`Switch to ${name}?`,
        `What you logged stays filed as ${lift.name}. Next you set where ${name} starts.`, apply, 'Switch');
    } else apply();
  }, `The exercises the SBS sheet lists for the ${slot.slot.toLowerCase()} slot.${unique ? ' Each one can be used once.' : ''} The muscles it trains come with the slot.`);
}

function toast(text, ms = 1800) {
  document.querySelector('.toast')?.remove();
  const t = el('div', 'toast', text);
  t.setAttribute('role', 'status');
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 500);
}

/** Say what happened, with a way back for a few seconds. */
function undoToast(text, undo, label = 'Undo') {
  document.querySelector('.toast')?.remove();
  const t = el('div', 'toast undo');
  t.setAttribute('role', 'status');
  t.appendChild(el('span', null, text));
  const gone = setTimeout(() => t.remove(), 4000);
  t.appendChild(btn(null, label, () => { clearTimeout(gone); t.remove(); undo(); }));
  document.body.appendChild(t);
}

/** Spoken by a screen reader, not shown. */
let live = null;
function say(text) {
  if (!live) {
    live = el('div', 'sr-only');
    live.setAttribute('role', 'status');
    document.body.appendChild(live);
  }
  live.textContent = text;
}

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- Gestures: hold, swipe, hold to delete ------------------------ */

const PRESS_MS = 450;
const HOLD_MS = 800;

/** Hold anywhere on a row (or right-click it) for its options. */
function onHold(row, act) {
  let timer = null, x = 0, y = 0, held = false;
  const stop = () => { clearTimeout(timer); timer = null; };
  row.addEventListener('pointerdown', (ev) => {
    held = false;
    if (ev.button) return;
    x = ev.clientX; y = ev.clientY;
    stop();
    timer = setTimeout(() => { timer = null; held = true; act(); }, PRESS_MS);
  });
  row.addEventListener('pointermove', (ev) => { if (timer && Math.hypot(ev.clientX - x, ev.clientY - y) > 8) stop(); });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(t, stop);
  row.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    if (!held && !timer) { stop(); act(); }
  });
  // The release after a hold is not also a tap.
  row.addEventListener('click', (ev) => { if (held) { held = false; ev.stopPropagation(); ev.preventDefault(); } }, true);
}

/** A button that acts when held until it fills, or on a second press within 3 s. */
function holdBtn(cls, label, act) {
  const b = btn(`${cls} hold`, null, null);
  const idle = `Hold to ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  const fill = el('i');
  const text = el('span', null, idle);
  b.append(fill, text);
  let timer = null, anim = null, armed = null, started = 0, swallow = false;
  const go = () => { clearTimeout(timer); clearTimeout(armed); timer = null; act(); };
  const stop = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    if (Date.now() - started > 250) { swallow = true; text.textContent = 'Keep holding'; }
    if (anim) { anim.updatePlaybackRate(-3); anim.play(); }
  };
  b.addEventListener('pointerdown', (ev) => {
    if (ev.button) return;
    swallow = false;
    started = Date.now();
    timer = setTimeout(() => { swallow = true; go(); }, HOLD_MS);
    if (!calm()) anim = fill.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: HOLD_MS, fill: 'both' });
  });
  for (const t of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(t, stop);
  b.addEventListener('contextmenu', (ev) => ev.preventDefault());
  b.addEventListener('click', () => {
    if (swallow) { swallow = false; return; }
    if (armed) { go(); return; }
    text.textContent = 'Tap again';
    say(`Press again to ${label.toLowerCase()}`);
    b.classList.add('armed');
    armed = setTimeout(() => { armed = null; b.classList.remove('armed'); text.textContent = idle; }, 3000);
  });
  return b;
}

/**
 * Swipe a row left to uncover its delete button, which then has to be held.
 * The button stays out of reach of the keyboard while covered: the row's own
 * options sheet offers the same thing.
 */
const SWIPE_W = 116;
let closeSwipe = null;
function swipeable(row, { label, name, act, handle = row }) {
  const wrap = el('div', 'swipe');
  const del = holdBtn('swipe-del', label, act);
  if (name) del.setAttribute('aria-label', `${label} ${name}: hold, or press twice`);
  del.inert = true;
  wrap.append(del, row);
  handle.classList.add('swipe-handle');
  let x = 0, y = 0, base = 0, dx = 0, mode = null, swallow = false;
  const place = (v) => { row.style.transform = v ? `translateX(${v}px)` : ''; };
  const settle = (open) => {
    row.style.transition = '';
    place(open ? -SWIPE_W : 0);
    del.inert = !open;
    wrap.classList.toggle('open', open);
    if (open) closeSwipe = () => settle(false);
    else if (wrap.contains(document.activeElement) && document.activeElement === del) del.blur();
  };
  handle.addEventListener('pointerdown', (ev) => {
    if (ev.button || document.body.classList.contains('dragging')) return;
    swallow = false;
    x = ev.clientX; y = ev.clientY;
    base = wrap.classList.contains('open') ? -SWIPE_W : 0;
    dx = 0;
    mode = 'maybe';
  });
  handle.addEventListener('pointermove', (ev) => {
    if (!mode || document.body.classList.contains('dragging')) return;
    const mx = ev.clientX - x, my = ev.clientY - y;
    if (mode === 'maybe') {
      if (Math.abs(my) > 10 && Math.abs(my) > Math.abs(mx)) { mode = null; return; }
      if (Math.abs(mx) < 10) return;
      if (!base && mx > 0) { mode = null; return; }
      mode = 'swipe';
      if (!base) closeSwipe?.();
      wrap.classList.add('moving');
      try { handle.setPointerCapture(ev.pointerId); } catch { /* synthetic event */ }
    }
    dx = Math.max(-SWIPE_W - 24, Math.min(0, base + mx));
    row.style.transition = 'none';
    place(dx);
  });
  const end = (ev) => {
    if (mode === 'swipe') {
      swallow = true;
      wrap.classList.remove('moving');
      settle(ev.type === 'pointerup' && (base ? dx < -SWIPE_W * 0.75 : dx < -SWIPE_W * 0.35));
    }
    mode = null;
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  // The release after a swipe is not a tap, and a tap on an open row closes it.
  row.addEventListener('click', (ev) => {
    if (!swallow && !wrap.classList.contains('open')) return;
    if (!swallow) settle(false);
    swallow = false;
    ev.stopPropagation();
    ev.preventDefault();
  }, true);
  return wrap;
}
document.addEventListener('pointerdown', (ev) => {
  if (closeSwipe && !ev.target.closest('.swipe.open')) { closeSwipe(); closeSwipe = null; }
}, true);

/** Muscles come from the exercise itself: known names, else the one group chosen for a custom exercise. */
function accessoryMuscles(a) {
  const known = guessMuscles(a.name);
  return known.length ? known : (a.muscles || []).slice(0, 1);
}

function openPlanAccessorySheet(dayIndex, index) {
  const extras = dayExtras();
  const list = extras[dayIndex].accessories;
  const editing = index >= 0;
  const a = editing ? { ...list[index] } : { name: '', sets: 3, reps: '10–15', muscles: [] };
  if (!editing && list.length >= E.ACCESSORY_SLOTS_PER_DAY) {
    alertSheet('This day is full', placeProblem({ name: '', accessory: true }, dayIndex).text);
    return;
  }
  openSheet(editing ? a.name : `${days()[dayIndex].name}: add accessory`, (panel) => {
    const input = el('input', 'text-input');
    input.placeholder = 'Exercise name, e.g. Cable curls';
    input.value = a.name;
    input.autocapitalize = 'words';
    panel.appendChild(input);
    if (!editing) {
      // Suggest what the week is short of first (R4), and nothing for muscles already trained heavily (R9).
      const tally = muscleBalance();
      const low = VOLUME_MUSCLES.filter((m) => tally[m].sets < 10);
      const sugg = low.flatMap((m) => SUGGEST[m]);
      const used = accessoryNames().filter((n) => !sugg.includes(n) && !heavyMuscleProblem(guessMuscles(n)));
      if (sugg.length) {
        panel.appendChild(el('div', 'eyebrow', `Short this week: ${low.join(', ')}`));
        const chips = el('div', 'chip-row wrap');
        for (const n of sugg) chips.appendChild(btn('chip-btn', n, () => { input.value = n; input.oninput(); }));
        panel.appendChild(chips);
      }
      if (used.length) {
        const chips = el('div', 'chip-row wrap');
        for (const n of used.slice(0, 6)) chips.appendChild(btn('chip-btn', n, () => { input.value = n; input.oninput(); }));
        panel.appendChild(chips);
      }
    }
    panel.appendChild(formRow('Sets', stepper(Number(a.sets) || 3, { step: 1, min: 1, max: 8, onChange: (v) => { a.sets = v; } })));
    const repsHolder = el('div');
    const drawReps = () => {
      repsHolder.innerHTML = '';
      repsHolder.appendChild(el('div', 'eyebrow', 'Reps'));
      const row = el('div', 'chip-row wrap');
      for (const r of ['5–8', '6–10', '8–12', '10–15', '12–20', '15–25', 'AMRAP']) {
        const b = btn(`chip-btn${a.reps === r ? ' on' : ''}`, r, () => { a.reps = r; drawReps(); });
        b.setAttribute('aria-pressed', String(a.reps === r));
        row.appendChild(b);
      }
      repsHolder.appendChild(row);
    };
    drawReps();
    panel.appendChild(repsHolder);
    // A known exercise brings its muscles. Only an unknown one asks for its main muscle group.
    const mHolder = el('div');
    const drawMuscles = () => {
      mHolder.innerHTML = '';
      const known = guessMuscles(input.value);
      if (!input.value.trim()) return;
      if (known.length) {
        mHolder.appendChild(el('div', 'card-note', `Trains ${known.join(' and ').toLowerCase()}.`));
        return;
      }
      mHolder.appendChild(el('div', 'eyebrow', 'Main muscle group'));
      const row = el('div', 'chip-row wrap');
      for (const m of MUSCLES) {
        const b = btn(`chip-btn${a.muscles?.[0] === m ? ' on' : ''}`, m, () => { a.muscles = [m]; drawMuscles(); });
        b.setAttribute('aria-pressed', String(a.muscles?.[0] === m));
        row.appendChild(b);
      }
      mHolder.appendChild(row);
    };
    input.oninput = drawMuscles;
    drawMuscles();
    panel.appendChild(mHolder);
    // Said here, not in a sheet of its own: that would throw away what you typed.
    const no = el('div', 'notice warn');
    no.setAttribute('role', 'alert');
    no.hidden = true;
    const refuse = (title, text) => { no.innerHTML = `<b>${esc(title)}</b> ${esc(text)}`; no.hidden = false; no.scrollIntoView({ block: 'nearest' }); };
    panel.appendChild(no);
    const go = btn('btn primary block', editing ? 'Save' : 'Add', () => {
      const name = input.value.trim();
      if (!name) { needName(input); return; }
      const known = guessMuscles(name);
      if (!known.length && !a.muscles?.length) { refuse('Which muscle does it train?', 'Pick its main muscle group so the weekly balance can count it.'); return; }
      const item = { name, sets: Number(a.sets) || 3, reps: a.reps || '8–12', muscles: known.length ? known : a.muscles.slice(0, 1) };
      const problem = placeProblem({ name, pattern: namePattern(name), accessory: true }, dayIndex, editing ? `acc:${dayIndex}:${index}` : null)
        || heavyMuscleProblem(item.muscles, editing ? list[index] : null);
      if (problem) { refuse('SBS wouldn\'t add this here.', `${problem.text} (Source: ${problem.src})`); return; }
      if (editing) list[index] = item; else list.push(item);
      save(); closeSheet(); render();
    });
    go.style.marginTop = '14px';
    panel.appendChild(go);
    if (editing) {
      panel.appendChild(holdBtn('btn ghost block danger', 'Remove from the plan', () => {
        list.splice(index, 1); save(); closeSheet(); render();
      }));
    }
    if (!editing) setTimeout(() => input.focus(), 250);
  });
}

/*
 * One row per implement: the smallest jump each can load. The barbell row
 * also writes `profile.rounding`, which is what anything not tied to a single
 * lift still rounds to (the max estimator, a heavy single).
 */
function incrementRows(card, invalidate) {
  const unit = state.profile.units === 'kg' ? 'kg' : 'lb';
  const hints = {
    barbell: 'Smallest pair of plates you have',
    dumbbell: 'Step between dumbbells on the rack',
    machine: 'Smallest plate on the stack',
    cable: 'Smallest plate on the stack'
  };
  card.appendChild(el('div', 'eyebrow', 'Smallest jump you can load'));
  for (const implement of E.IMPLEMENTS) {
    if (implement === 'bodyweight') continue;
    card.appendChild(formRow(E.IMPLEMENT_LABELS[implement], stepper(
      E.incrementFor(implement, state.profile.increments, state.profile.rounding), {
        step: unit === 'kg' ? 0.5 : 1, min: 0.5, max: 10,
        fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
        onChange: (v) => {
          state.profile.increments = { ...state.profile.increments, [implement]: v };
          if (implement === 'barbell') state.profile.rounding = v;
          if (invalidate) invalidateTm();
          save();
        }
      }), hints[implement]));
  }
  card.appendChild(formRow('Stack plate', stepper(state.profile.stackStep, {
    step: unit === 'kg' ? 0.5 : 1, min: 1, max: 25,
    fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
    onChange: (v) => { state.profile.stackStep = v; save(); }
  }), 'Only used to work out where the pin goes'));
}

/** Training days per week and the weekday each one falls on. */
function weekCard(title) {
  const card = settingsCard(title);
  card.appendChild(formRow('Training days', pickerButton('Training days per week', frequencyItems(), state.config.frequency, setFrequency)));
  days().forEach((d, i) => {
    card.appendChild(formRow(`${d.name} on`, pickerButton(`${d.name} on`, WEEKDAYS.map((x) => ({ value: x, label: x })),
      state.config.schedule[i] || '', (v) => { state.config.schedule[i] = v; save(); render(); })));
  });
  card.appendChild(formRow('Units', segmentedControl([{ label: 'kg', value: 'kg' }, { label: 'lb', value: 'lb' }], state.profile.units, setUnits)));
  incrementRows(card, false);
  card.appendChild(formRow('Sets per exercise', stepper(state.config.sets, {
    step: 1, min: 2, max: 8,
    onChange: (v) => { setDefaultSets(v); render(); }
  }), `SBS default for this program: ${E.PROGRAMS[programId()].sets}, the last one to failure`));
  return card;
}

/*
 * The six SBS programs, described in our own words from the bundle's
 * instructions document (who each is for, how it progresses). The document
 * itself stays out of the repo.
 */
const PROGRAM_INFO = {
  hypertrophy: {
    name: 'Hypertrophy Template', goal: 'Muscle growth',
    who: 'Lifters with some training behind them whose main goal is building muscle.',
    how: '21 weeks. Each lift gets a few sets plus a last set to failure; beat the rep target and your max goes up. Stays at or below 82.5% of your max.',
    note: 'In Greg\'s data on people running these programs, a close second for results.'
  },
  rtf: {
    name: 'Strength · Reps to failure', goal: 'Strength',
    who: 'Intermediate lifters after a bigger squat, bench and deadlift who would rather go to failure than judge reps in reserve.',
    how: '21 weeks, heavier block by block, ending ready to test your maxes. Four sets plus a last set to failure that moves your max.',
    note: 'In Greg\'s data on people running these programs, the best results.'
  },
  rir: {
    name: 'Strength · Last set RIR', goal: 'Strength',
    who: 'Intermediate strength lifters who can judge how many reps they had left in a set.',
    how: '21 weeks. Do the listed sets, then rate the reps left on the last one. More left than the target raises your max.'
  },
  strength: {
    name: 'Strength · Sets to RIR', goal: 'Strength',
    who: 'Strength lifters who judge reps in reserve well and like the day\'s volume to follow how they feel.',
    how: '21 weeks. Keep doing sets of the listed reps until one reaches the reps-in-reserve cutoff. More sets than planned raises your max, fewer lowers it.'
  },
  lp: {
    name: 'Linear Progression', goal: 'Strength for beginners',
    who: 'New lifters, or anyone coming back after a layoff, who can still add strength almost every week.',
    how: 'Open-ended. Fixed sets and reps; the reps you had left on the last set decide how much the weight goes up.'
  },
  novice: {
    name: 'Novice Hypertrophy', goal: 'Muscle for beginners',
    who: 'New lifters, or anyone coming back after a layoff, whose goal is muscle size.',
    how: 'Open-ended. Start at 3 sets of 8, add sets and reps up to 5 sets of 12, then add weight. Around 20 exercises across the week.'
  }
};

/** Program cards for step 1. Picking one resets lift names and sets to that workbook's defaults. */
function programCard(title) {
  const card = settingsCard(title);
  card.appendChild(el('div', 'card-note', 'Each is a separate SBS spreadsheet with its own progression. Tap one to read who it suits.'));
  const list = el('div', 'prog-list');
  for (const p of E.PROGRAM_LIST) {
    const info = PROGRAM_INFO[p.id];
    const on = programId() === p.id;
    const b = btn(`prog${on ? ' on' : ''}${p.ready ? '' : ' soon'}`, null, () => {
      if (!p.ready) { toast(`${info.name} is coming next. Its engine has to match its workbook first.`, 2600); return; }
      chooseProgram(p.id);
    });
    b.setAttribute('aria-pressed', String(on));
    b.innerHTML = `<span class="prog-head"><b>${esc(info.name)}</b><small>${esc(p.ready ? info.goal : `${info.goal} · coming next`)}</small></span>`
      + (on ? `<span class="prog-body"><span><i>Best for</i> ${esc(info.who)}</span><span><i>How it works</i> ${esc(info.how)}</span>`
        + `${info.note ? `<span class="prog-note">${esc(info.note)}</span>` : ''}<small class="advice-src">Source: SBS program instructions</small></span>` : '');
    list.appendChild(b);
  }
  card.appendChild(list);
  return card;
}

function chooseProgram(id) {
  if (id === programId()) return;
  state.config.program = id;
  E.setProgram(id);
  const prog = E.PROGRAM_LIST.find((x) => x.id === id);
  for (const slot of E.EVERY_SLOT) {
    const lift = state.config.lifts[slot.id];
    if (!lift) continue;
    // Its own defaults, loading included: another exercise is loaded differently.
    lift.name = E.defaultNameFor(slot.id, id) || slot.defaultName;
    lift.bodyweight = E.NOVICE_BODYWEIGHT.has(slot.id);
    lift.implement = E.implementFromName(lift.name, lift.bodyweight);
    lift.startAt = null;
    lift.resets = [];
    delete lift.warmup;
  }
  state.config.sets = E.PROGRAMS[id].sets;
  if (!prog.frequencies.includes(state.config.frequency)) { applyFrequency('3x'); return; }
  save();
  render();
}

/*
 * A device that has never synced can't tell "new user" from "log not here
 * yet", so it says what it is waiting for instead of offering setup. Setup
 * without the server stays possible; if the server turns out to have a log,
 * that one wins.
 */
let setupAnyway = false;
function renderFirstSync(root) {
  const s = store.status();
  const trouble = s.syncing ? null : s.needsSignIn ? 'auth' : !s.online ? 'offline' : s.error ? 'server' : null;
  const head = el('div', 'page-head setup');
  head.appendChild(el('h1', null, trouble === 'auth' ? 'Sign in to get your log'
    : trouble ? 'Your log isn\'t here yet' : 'Loading your log…'));
  root.appendChild(head);
  const card = el('section', 'card first-sync');
  card.setAttribute('role', 'status');
  card.appendChild(el('div', 'card-note', trouble === 'auth'
    ? 'You\'re signed out. Whatever you logged before is safe on the server.'
    : trouble === 'offline' ? 'The server can\'t be reached. Your workouts and settings load as soon as it can.'
      : trouble ? `The server had a problem: ${s.error}` : 'Getting your workouts and settings from the server.'));
  if (trouble === 'auth') card.appendChild(btn('btn primary block', 'Sign in', signIn));
  else if (trouble) card.appendChild(btn('btn primary block', 'Try again', () => { store.sync().catch(() => {}); }));
  if (trouble) {
    card.appendChild(btn('btn ghost block', 'Set up without it', () => {
      openConfirmSheet('Set up without the server?',
        'Only for a first start. If the server already has a log for you, its settings replace what you fill in here.',
        () => { setupAnyway = true; render(); }, 'Set up');
    }));
  }
  root.appendChild(card);
}

let setupStep = 0;
const needOneLift = () => (isNovice() ? alertSheet('Set at least one weight', 'Give any exercise a starting weight and it will appear in your program.')
  : alertSheet('Set at least one training max', 'Give any lift a starting max and it will appear in your program.'));
const SETUP_STEPS = ['Program and week', 'Lifts and maxes', 'Arrange your week', 'Check and start'];
const setupTitle = (i) => (i === 1 && isNovice() ? 'Exercises and weights' : SETUP_STEPS[i]);

function renderSetup(root) {
  const head = el('div', 'page-head setup');
  head.appendChild(el('div', 'page-sub', `Stronger By Science · ${PROGRAM_INFO[programId()].name} · step ${setupStep + 1} of ${SETUP_STEPS.length}`));
  head.appendChild(el('h1', null, setupTitle(setupStep)));
  root.appendChild(head);
  const dots = el('div', 'steps');
  SETUP_STEPS.forEach((_, i) => {
    const d = btn(`step-dot${i === setupStep ? ' on' : i < setupStep ? ' done' : ''}`, null, () => { setupStep = i; render(); window.scrollTo(0, 0); });
    d.setAttribute('aria-label', `Step ${i + 1}: ${setupTitle(i)}`);
    dots.appendChild(d);
  });
  root.appendChild(dots);

  const before = state.cycle.before;
  if (before) root.appendChild(btn('btn ghost block', `Go back to cycle ${before.cycle.number || 1}`, backToLastCycle));

  if (setupStep === 0) {
    const week0 = week0Card();
    if (week0) root.appendChild(week0);
    root.appendChild(programCard('Program'));
    root.appendChild(el('div', 'notice info', 'Pick how many days a week you train. Full body trains each lift pattern on more days, which SBS finds slightly better; '
      + 'lower frequency is the same program with fewer patterns per day.'));
    root.appendChild(weekCard('Training week'));
  } else if (setupStep === 1) {
    const intro = el('div', 'notice info');
    intro.innerHTML = isNovice()
      ? '<b>Pick your exercises and a starting weight for each.</b> Choose one you can lift for 3 sets of 8 that still feels fairly comfortable: '
        + 'the program owns each weight for weeks before it goes up. Bodyweight exercises take reps per set instead. One with nothing set is left out. Days come next.'
      : '<b>Pick your lifts and give each a starting max.</b> An estimate is fine: the program autoregulates it '
        + 'within a couple of weeks, and SBS advises estimating low. A lift with no max is left out. Days come next.';
    root.appendChild(intro);
    root.appendChild(liftsCard(isNovice() ? 'Exercises and starting weights' : 'Lifts and starting maxes'));
  } else if (setupStep === 2) {
    root.appendChild(el('div', 'notice info', `Put each lift on a day, then fill the days with ${upperBackOn() ? 'an upper back exercise and ' : ''}accessories. `
      + 'Yellow marks a clash or a gap; the balance below suggests what to add.'));
    root.appendChild(arrangeCard('Your week'));
    root.appendChild(balanceCard());
  } else {
    root.appendChild(balanceCard());
    root.appendChild(planSummaryCard());
    const ramp = settingsCard('Return-to-lifting ramp');
    ramp.appendChild(switchRow('Use the ramp', 'Weeks 1–4 at 4 / 3 / 3 / 2 RIR', state.config.ramp.enabled, (v) => {
      state.config.ramp.enabled = v; save(); render();
    }));
    ramp.appendChild(switchRow('Main lifts never to failure', 'Squat, bench, deadlift and OHP stay at 2 RIR',
      Number(state.config.mainLiftFloorRir) > 0, (v) => { state.config.mainLiftFloorRir = v ? 2 : 0; save(); render(); }));
    if (hasRamp()) root.appendChild(ramp);
  }

  const nav = el('div', 'setup-nav');
  if (setupStep > 0) nav.appendChild(btn('btn ghost', 'Back', () => { setupStep--; render(); window.scrollTo(0, 0); }));
  if (setupStep < SETUP_STEPS.length - 1) {
    nav.appendChild(btn('btn primary', 'Next', () => {
      if (setupStep === 1 && !isConfigured()) {
        needOneLift();
        return;
      }
      setupStep++; render(); window.scrollTo(0, 0);
    }));
  } else {
    nav.appendChild(btn('btn primary big', 'Start week 1', () => {
      if (!isConfigured()) {
        needOneLift();
        return;
      }
      // Clashes SBS never allows must be fixed first; gaps in volume can be accepted knowingly.
      const clash = days().map((_, i) => dayWarnings(i).filter((w) => w.level === 'warn')).flat()[0];
      if (clash) {
        setupStep = 2; render(); window.scrollTo(0, 0);
        alertSheet('Fix this first', `${clash.text} (Source: ${clash.src})`);
        return;
      }
      const start = () => {
        if (!state.cycle.startedOn) state.cycle.startedOn = localDateStr();
        delete state.cycle.before;
        save();
        setupStep = 0;
        view = 'home';
        render();
        window.scrollTo(0, 0);
      };
      const gaps = weekAdvice().filter((w) => w.level === 'warn');
      if (gaps.length) {
        openConfirmSheet('Start with these gaps?', `${gaps.map((g) => g.text).join(' ')} You can add exercises later under Settings → Program.`,
          start, 'Start anyway');
        return;
      }
      start();
    }));
  }
  root.appendChild(nav);
}

/** Each day of the plan in one line, for a last look before starting. */
function planSummaryCard() {
  const card = settingsCard('Your week');
  const extras = dayExtras();
  days().forEach((d, i) => {
    const x = extras[i];
    const names = d.lifts.map((id) => state.config.lifts[id]?.name || id)
      .concat(x.upperBack && upperBackOn() ? [x.upperBack] : [], x.accessories.map((a) => a.name));
    const row = el('div', 'plan-sum');
    row.innerHTML = `<b>${esc(d.name)}${state.config.schedule?.[i] ? ` · ${esc(state.config.schedule[i])}` : ''}</b><span>${esc(names.join(', ') || 'Rest')}</span>`;
    card.appendChild(row);
  });
  return card;
}

/** Settings → Program: the whole plan on one page, with a word of caution. */
function renderPlan(root) {
  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'settings'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back to settings');
  bar.appendChild(back);
  bar.appendChild(el('span', 'spacer'));
  bar.appendChild(syncPillButton());
  root.appendChild(bar);
  const head = el('div', 'page-head');
  head.appendChild(el('div', 'page-eyebrow', `Cycle ${cycleNo()} · week ${currentWeek()}`));
  head.appendChild(el('h1', null, 'Your program'));
  root.appendChild(head);
  const warn = el('div', 'notice warn');
  warn.innerHTML = `<b>Change this sparingly mid-cycle.</b> A new ${isNovice() ? 'weight' : 'max'} counts from the next workout of that exercise, `
    + 'and moving lifts between days changes your schedule. Your logged sets are always kept. '
    + 'Accessory changes only reach workouts you have not started. The cleanest time for big changes is between cycles.';
  root.appendChild(warn);
  root.appendChild(liftsCard(isNovice() ? 'Exercises and weights' : 'Lifts and maxes'));
  root.appendChild(arrangeCard('Your week'));
  root.appendChild(balanceCard());
  root.appendChild(weekCard('Training week'));
}

/* ---------- Settings ---------------------------------------------------- */

function renderSettings(root) {
  header(root, { eyebrow: 'Cycle, lifts, strap and sync', title: 'Settings' });
  // Only worth the top spot once there is someone to switch to.
  if (people && people.profiles.length > 1) root.appendChild(renderPeopleCard());

  const cycle = settingsCard(`Cycle ${cycleNo()}`);
  const weekItems = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) weekItems.push({ value: w, label: `Week ${w}`, sub: weekLabel(w) });
  cycle.appendChild(formRow('Current week', pickerButton('Current week', weekItems, Number(state.cycle.currentWeek) || 1, (w) => {
    state.cycle.currentWeek = w; viewWeek = null; save(); render();
  })));
  // Dates on Home come from this and the weekday schedule.
  const startDay = Math.floor(new Date(`${state.cycle.startedOn}T00:00:00Z`).getTime() / DAY_MS);
  cycle.appendChild(formRow('Week 1 started', stepper(Number.isFinite(startDay) ? startDay : Math.floor(Date.now() / DAY_MS), {
    step: 1,
    fmt: (v) => new Date(v * DAY_MS).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }),
    onChange: (v) => { state.cycle.startedOn = new Date(v * DAY_MS).toISOString().slice(0, 10); save(); }
  }), 'Day 1 of week 1. The other days keep the spacing of the weekdays below.'));
  cycle.appendChild(formRow('Program', el('span', 'val static', PROGRAM_INFO[programId()].name),
    'Fixed for the cycle: the weights so far come from it. To pick another, open the cycle review below and set up the next cycle.'));
  cycle.appendChild(formRow('Training days', pickerButton('Training days per week', frequencyItems(), state.config.frequency, setFrequency)));
  days().forEach((d, i) => {
    cycle.appendChild(formRow(`${d.name} on`, pickerButton(`${d.name} on`, WEEKDAYS.map((x) => ({ value: x, label: x })),
      state.config.schedule[i] || '', (v) => { state.config.schedule[i] = v; save(); render(); })));
  });
  if (!isNovice()) cycle.appendChild(formRow('Sets per exercise', stepper(state.config.sets, {
    step: 1, min: 2, max: 8, onChange: setDefaultSets
  }), 'Program default. Each session can override it.'));
  if (!isNovice()) cycle.appendChild(formRow('Single @8 percentage', stepper(Math.round(state.config.singleAt8Pct * 100), {
    step: 1, min: 70, max: 100, fmt: (v) => `${v}%`,
    onChange: (v) => { state.config.singleAt8Pct = v / 100; invalidateTm(); save(); }
  }), 'A single at RPE 8 is about 90% of a true 1RM.'));
  const review = btn('list-row', null, () => openReview(null));
  review.innerHTML = `<span class="grow"><b>Cycle review</b><span>How this cycle went, and starting cycle ${cycleNo() + 1}</span></span><span class="list-chev">${ICONS.next}</span>`;
  cycle.appendChild(review);
  for (const past of [...(state.cycles || [])].reverse()) {
    const row = btn('list-row', null, () => openReview(past.number));
    const range = [past.startedOn, past.endedOn].filter(Boolean).map((d) => fmtDate(new Date(`${d}T12:00:00`), { day: 'numeric', month: 'short', year: 'numeric' })).join(' – ');
    row.innerHTML = `<span class="grow"><b>Cycle ${past.number}</b><span>${esc(range || `${past.workouts} workouts`)}</span></span><span class="list-chev">${ICONS.next}</span>`;
    cycle.appendChild(row);
  }
  root.appendChild(cycle);

  const ramp = settingsCard('Proximity to failure');
  ramp.appendChild(switchRow('Return-to-lifting ramp', 'Weeks 1–4 capped at 4 / 3 / 3 / 2 RIR',
    state.config.ramp.enabled, (v) => { state.config.ramp.enabled = v; save(); render(); }));
  ramp.appendChild(switchRow('Main lifts never to failure', 'Squat, bench, deadlift and OHP stay at 2 RIR',
    Number(state.config.mainLiftFloorRir) > 0, (v) => { state.config.mainLiftFloorRir = v ? 2 : 0; save(); render(); }));
  ramp.appendChild(el('div', 'card-note', 'With a cap on, the rep target drops by the same number of reps, so hitting it keeps '
    + 'your training max flat rather than pushing it down.'));
  if (hasRamp()) root.appendChild(ramp);

  const lifts = settingsCard('Program');
  const tally = muscleBalance();
  const top = VOLUME_MUSCLES.map((m) => `${m.toLowerCase()} ${fmtNum(tally[m].sets)}`).slice(0, 4).join(' · ') + ' sets a week';
  const open = btn('list-row', null, () => { view = 'plan'; render(); window.scrollTo(0, 0); });
  open.innerHTML = `<span class="grow"><b>${isNovice() ? 'Exercises, weights and accessories' : 'Lifts, maxes and accessories'}</b><span>${esc(top || 'Plan each training day')}</span></span><span class="list-chev">${ICONS.next}</span>`;
  lifts.appendChild(open);
  root.appendChild(lifts);

  const gear = settingsCard('Bar and plates');
  gear.appendChild(formRow('Units', segmentedControl([{ label: 'kg', value: 'kg' }, { label: 'lb', value: 'lb' }], state.profile.units, setUnits)));
  incrementRows(gear, true);
  gear.appendChild(formRow('Bar weight', stepper(state.profile.barWeight, {
    step: state.profile.units === 'kg' ? 2.5 : 5, min: 0, max: 50,
    fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
    onChange: (v) => { state.profile.barWeight = v; save(); }
  })));
  gear.appendChild(el('div', 'eyebrow', 'Plate pairs you have'));
  gear.appendChild(plateToggles(null, render));
  if (!sharedPlates()) gear.appendChild(el('div', 'card-note', 'Used by exercises without their own plates. Give an exercise its own with the gear in its plates view.'));
  gear.appendChild(samePlatesSwitch(render));
  root.appendChild(gear);

  const strap = settingsCard('Heart rate');
  strap.appendChild(formRow('Resting heart rate', stepper(state.profile.hrRest, {
    step: 1, min: 30, max: 120, fmt: (v) => `${v} bpm`,
    onChange: (v) => { state.profile.hrRest = v; save(); }
  }), 'Floor for working out recovery'));
  strap.appendChild(formRow('Max heart rate', stepper(state.profile.hrMax, {
    step: 1, min: 120, max: 230, fmt: (v) => `${v} bpm`,
    onChange: (v) => { state.profile.hrMax = v; save(); }
  })));
  strap.appendChild(btn('btn ghost block', hr.connected ? `Connected: ${hr.name || 'strap'}` : 'Connect heart-rate strap', openHrSheet));
  root.appendChild(strap);

  const cues = settingsCard('Rest cues');
  cues.appendChild(switchRow('Sound when rest is up', 'Plays while the app is open. iOS silences web pages in the background.', state.profile.audioCue, (v) => {
    state.profile.audioCue = v; if (v) primeAudio(); save(); render();
  }));
  if (state.profile.audioCue) {
    cues.appendChild(formRow('Sound', pickerButton('Rest sound', [
      { value: 'bell', label: 'Ring bell', sub: 'Three strikes, like a round starting' },
      { value: 'beep', label: 'Beep', sub: 'Two short tones' }
    ], state.profile.restSound || 'bell', (v) => { state.profile.restSound = v; primeAudio(); save(); render(); playRestSound(); })));
  }
  cues.appendChild(switchRow('Vibrate when rest is up', 'Android only. iOS gives web pages no vibration.',
    state.profile.vibrateCue, (v) => { state.profile.vibrateCue = v; save(); render(); }));
  cues.appendChild(switchRow('Keep screen awake while resting', null, state.profile.keepAwake, (v) => {
    state.profile.keepAwake = v; save(); render();
  }));
  root.appendChild(cues);

  if (!(people && people.profiles.length > 1)) root.appendChild(renderPeopleCard());
  root.appendChild(renderSyncCard());

  const data = settingsCard('Data');
  data.appendChild(el('div', 'card-note', store.serverUrl
    ? 'Your server holds the master copy. This device keeps an offline cache. '
      + 'An export is still worth taking now and then.'
    : 'No server set, so this device is the only copy. Export regularly, or set a '
      + 'server above so the data lives somewhere that gets backed up.'));
  const row = el('div', 'btn-row');
  row.appendChild(btn('btn ghost', 'Save a file', saveExportFile));
  data.appendChild(btn('btn ghost block', 'Save as a spreadsheet (CSV)', saveCsvFile));
  const copy = btn('btn ghost', 'Copy', async () => {
    await flushSave();
    const text = JSON.stringify(store.exportAll());
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied ✓';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
    } catch {
      openTextSheet('Your data', text);
    }
  });
  row.appendChild(copy);
  row.appendChild(btn('btn ghost', 'Restore', openRestoreSheet));
  data.appendChild(row);

  const reset = btn('btn ghost danger block', 'Reset this device', () => {
    const st = store.status();
    if (st.configured && st.pending) {
      // Unsent changes exist only on this phone: resetting now would lose them.
      openConfirmSheet('Not yet: changes are unsent',
        `${st.pending} change${st.pending === 1 ? ' is' : 's are'} on this phone only. Sync first; reset is blocked until the server has ${st.pending === 1 ? 'it' : 'them'}.`,
        () => { store.sync().then(afterRemoteChange).catch(() => {}); }, 'Sync now');
      return;
    }
    openConfirmSheet(
      'Reset this device?',
      store.serverUrl
        ? 'This clears the local cache only. Your server still has everything, and the '
          + 'next sync will pull it back. To erase for real, delete the database on the server.'
        : 'This clears your training maxes and every logged session on this device. '
          + 'There is no server set, so nothing can bring it back.',
      async () => {
        await store.wipeLocal();
        state = seedLifts(defaultState());
        viewWeek = null;
        view = 'home';
        render();
        store.sync().then(afterRemoteChange).catch(() => {});
      },
      'Reset'
    );
  });
  reset.style.marginTop = '8px';
  data.appendChild(reset);
  root.appendChild(data);

  const about = settingsCard('About');
  const aboutText = el('div', 'card-note');
  aboutText.innerHTML = `The programming here is the <b>SBS ${esc(PROGRAM_INFO[programId()].name)}</b> program by Greg Nuckols `
    + '(Stronger By Science). Intensities, rep targets, set counts and the training-max response table are '
    + 'taken from that program\'s spreadsheet. This app is a logger for it, not a replacement for the original.';
  about.appendChild(aboutText);
  root.appendChild(about);
}

/* ---------- Sync -------------------------------------------------------- */

function syncSummary() {
  const s = store.status();
  if (s.unsaved) return { text: 'Not saved', cls: 'warn' };
  if (!s.configured) return { text: 'Local only', cls: 'warn' };
  if (s.syncing) return { text: 'Syncing…', cls: 'busy' };
  if (!s.online) return { text: s.pending ? `Offline · ${s.pending}` : 'Offline', cls: 'warn' };
  if (s.needsSignIn) return { text: 'Sign in', cls: 'warn' };
  if (s.mismatch) return { text: 'Wrong person', cls: 'warn' };
  if (s.error) return { text: 'Sync failed', cls: 'warn' };
  if (s.pending) return { text: `${s.pending} pending`, cls: 'busy' };
  return { text: 'Synced', cls: 'ok' };
}

/** Changes the server hasn't had for over an hour: worth a warning on Home. */
function unsentWarning() {
  const s = store.status();
  if (s.unsaved) return 'This phone can\'t store your changes right now, so they are only in the open app. Keep it open, and free up some space if the phone is full.';
  if (!s.configured || !s.pending || !s.pendingSince) return null;
  const age = Date.now() - s.pendingSince;
  if (age < 60 * 60 * 1000) return null;
  return `${s.pending} change${s.pending === 1 ? '' : 's'} on this phone ${s.pending === 1 ? 'hasn\'t' : 'haven\'t'} reached the server for ${relativeTime(s.pendingSince).replace(' ago', '')}. `
    + (s.needsSignIn ? 'Sign in to send them.' : !s.online ? 'They go up once you\'re back online.' : 'Open Settings → Sync to retry.')
    + ' Keep this phone\'s data until they do.';
}

/** The server's daily backup failed or is two days old: the owner should hear it here, not find it in a log. */
function backupWarning() {
  const b = store.status().backup;
  if (!b) return null;
  if (!b.failed && b.at && Date.now() - b.at < 48 * 60 * 60 * 1000) return null;
  return `The server's backup ${b.failed ? 'failed' : 'has stopped'}. `
    + `${b.at ? `The last good one was ${relativeTime(b.at)}.` : 'There is no good backup.'} `
    + 'Your log itself is fine. Check the server\'s disk space and its log.';
}

function relativeTime(ts) {
  if (!ts) return 'never';
  const secs = Math.round((Date.now() - ts) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return `${Math.round(secs / 86400)} d ago`;
}

/** The shell launches from the service worker's cache, so it never passes the
 *  SSO gate on its own and an expired login would never be renewed. This
 *  address tells the service worker to stand aside, so the browser goes to
 *  the network, the gate redirects to its login page, and the login brings
 *  the user back here. Local changes are safe in IndexedDB meanwhile. */
function signIn() {
  location.href = `./?signin=${Date.now()}`;
}

/** Rebuild state from the store after the server sent us something new. */
let remotePending = false;

/**
 * Take in what the last sync brought from the server. Two things must not
 * happen here: an open sheet's edit landing on a state object that has just
 * been swapped out (it would vanish), and an edit still waiting on the save
 * debounce being dropped. So with a sheet open this waits until it closes,
 * and unsaved edits are written first, except to the documents the server
 * just replaced.
 */
function afterRemoteChange() {
  if ($('#sheet').classList.contains('open')) {
    // A first pull replaces the blank state under the sheet, so the sheet goes with it.
    if (store.adopting) closeSheet();
    else {
      remotePending = true;
      renderSyncIndicator();
      return;
    }
  }
  remotePending = false;
  if (saveTimer) {
    saveTimer = null;
    // Only the blank stand-in of a first sync gives way; other edits are merged.
    store.persist(state, { except: store.adopting ? store.lastIncoming : null }).catch(() => {});
  }
  // A newer copy from another device is not something you changed here.
  for (const p of [...pastEdits.values()]) if (!pastChanged(p)) pastEdits.delete(p.key);
  // An undo button still on screen would act on the copy being replaced.
  document.querySelector('.toast.undo')?.remove();
  state = seedLifts(store.toState(defaultState()));
  invalidateTm();
  render();
}

function renderSyncCard() {
  const card = el('section', 'card');
  const head = el('div', 'card-title-row');
  head.appendChild(el('h2', 'card-title', 'Sync'));
  const sum = syncSummary();
  const pill = el('span', `sync-pill static ${sum.cls}`);
  pill.innerHTML = `<i></i>${esc(sum.text)}`;
  head.appendChild(pill);
  card.appendChild(head);

  card.appendChild(el('div', 'card-note', 'Your server holds the master copy so the phone and the desktop agree. '
    + 'Everything is written on this device first, so logging works with no signal and syncs after.'));

  const input = el('input', 'text-input');
  const here = location.protocol.startsWith('http') ? location.origin : '';
  input.placeholder = here || 'https://sbs.example.com';
  input.value = store.serverUrl || '';
  input.inputMode = 'url';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  input.setAttribute('aria-label', 'Server address');
  card.appendChild(el('div', 'eyebrow', 'Server address'));
  card.appendChild(input);

  // The app is served by the sync server, so its own address is almost always
  // the right one. Anything else (an old LAN address, plain http) gets blocked
  // by the browser and only shows up as "Load failed".
  if (here && store.serverUrl !== here) {
    const warn = el('div', 'card-note warn-text');
    warn.textContent = store.serverUrl
      ? `This differs from the address the app is open on (${here}).`
      : `The app is open on ${here}.`;
    card.appendChild(warn);
    card.appendChild(btn('btn ghost block', 'Use this address', async () => {
      input.value = here;
      await store.setServerUrl(here);
      await store.sync();
      afterRemoteChange();
    }));
  }

  const result = el('div', 'card-note');
  const s = store.status();
  if (s.error) {
    result.classList.add('warn-text');
    result.textContent = s.error;
  } else if (s.configured) {
    result.textContent = `Last synced ${relativeTime(s.lastSyncAt)}`
      + (s.pending ? ` · ${s.pending} change${s.pending === 1 ? '' : 's'} waiting` : '');
  } else {
    result.textContent = 'Not set. This device is the only copy of your data.';
  }
  card.appendChild(result);
  if (s.backup) {
    const warning = backupWarning();
    card.appendChild(el('div', `card-note${warning ? ' warn-text' : ''}`, warning || `Last server backup ${relativeTime(s.backup.at)}`));
  }

  const row = el('div', 'btn-row');
  const test = btn('btn ghost', 'Test', async () => {
    test.disabled = true;
    test.textContent = 'Testing…';
    try {
      const health = await store.testServer(input.value);
      test.textContent = `OK · ${health.docs} docs`;
    } catch (err) {
      test.textContent = 'Failed';
      result.classList.add('warn-text');
      result.textContent = err.message;
    } finally {
      setTimeout(() => { test.disabled = false; test.textContent = 'Test'; }, 2200);
    }
  });
  row.appendChild(test);

  const saveBtn = btn('btn primary', 'Save and sync', async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Syncing…';
    await store.setServerUrl(input.value);
    await store.sync();
    afterRemoteChange();
  });
  row.appendChild(saveBtn);
  if (s.needsSignIn) row.appendChild(btn('btn primary', 'Sign in', signIn));
  card.appendChild(row);
  return card;
}

/* ---------- Heart-rate bar ---------------------------------------------- */

function renderHrBar(root) {
  let bar = $('#hrbar');
  if (!bar) {
    if (!root) return;
    bar = el('div', 'hrbar');
    bar.id = 'hrbar';
    root.appendChild(bar);
  }
  const availability = H.bluetoothAvailability();
  bar.innerHTML = '';

  const heart = el('span', `heart ${hr.connected && hr.bpm ? 'beating' : ''}`);
  heart.innerHTML = ICONS.heart;
  bar.appendChild(heart);

  if (hr.connected && hr.bpm) {
    const bpm = el('div', 'hr-bpm');
    bpm.innerHTML = `${hr.bpm} <small>BPM</small>`;
    bar.appendChild(bpm);
    const text = el('div', 'hr-text');
    text.textContent = hr.readiness
      ? `${hr.name || 'Strap'} · readiness RMSSD ${hr.readiness.rmssd} ms`
      : `${hr.name || 'Strap'} connected${hr.battery != null ? ` · ${hr.battery}%` : ''}`;
    bar.appendChild(text);
  } else {
    const text = el('div', 'hr-text');
    text.textContent = hr.error || (availability.usable
      ? 'Rest suggestions get sharper with the strap connected.'
      : availability.reason);
    bar.appendChild(text);
  }

  bar.appendChild(btn('chip-btn', hr.connected ? 'Manage' : 'Connect', openHrSheet));
}

/* ---------- Rest bar ---------------------------------------------------- */

function renderRestBar(verdict) {
  const bar = $('#restbar');
  if (!rest.active) {
    bar.classList.remove('open');
    document.body.classList.remove('resting');
    return;
  }
  bar.classList.add('open');
  document.body.classList.add('resting');
  const v = verdict || restVerdict();
  const elapsed = restElapsed();
  const remaining = Math.max(0, v.targetSec - elapsed);

  const clock = $('#rest-clock');
  clock.textContent = H.formatSec(Math.ceil(remaining));

  $('#rest-label').textContent = rest.context
    ? `${rest.context.liftName} · set ${rest.context.setNo}`
    : 'Rest';
  $('#rest-reason').textContent = v.reason;

  const pct = Math.min(1, elapsed / Math.max(1, v.targetSec));
  $('#rest-progress').style.setProperty('--p', String(pct));

  const mode = $('#rest-mode');
  const hrMode = v.mode === 'hr' && v.resumeAt;
  mode.textContent = hrMode ? `HR → ${v.resumeAt}` : '';
  mode.hidden = !hrMode;
}

function wireRestBar() {
  $('#rest-minus').onclick = () => {
    rest.manualTarget = Math.max(15, (rest.manualTarget || restVerdict().targetSec) - 15);
    keepRest();
    renderRestBar();
  };
  $('#rest-plus').onclick = () => {
    rest.manualTarget = (rest.manualTarget || restVerdict().targetSec) + 15;
    keepRest();
    renderRestBar();
  };
  $('#rest-skip').onclick = () => stopRest();
}

/* ==========================================================================
   Sheets
   ========================================================================== */

/* Text typed in a sheet that is then swiped, backed or tapped away is offered
   back: only its own button means you are done with it. */
let sheetNow = null;
const sheetFields = () => [...$('#sheet-panel').querySelectorAll('textarea, input:not([type=file])')].filter((f) => !f.readOnly && !f.closest('.big-value'));
function dismissSheet() {
  const now = sheetNow;
  const typed = sheetFields().map((f) => f.value);
  const lost = now && typed.some((v, i) => v.trim() && v !== now.start[i]);
  closeSheet();
  if (!lost) return;
  undoToast('Not saved', () => {
    openSheet(now.title, now.build);
    sheetFields().forEach((f, i) => { if (typed[i] != null) { f.value = typed[i]; f.dispatchEvent(new Event('input')); } });
  }, 'Open again');
}

function openSheet(title, build) {
  const sheet = $('#sheet');
  const panel = $('#sheet-panel');
  panel.innerHTML = '';
  panel.className = 'sheet-panel';
  panel.scrollTop = 0;
  panel.appendChild(el('div', 'grabber'));
  const head = el('div', 'sheet-head');
  const close = btn('round-btn', null, () => dismissSheet());
  close.innerHTML = ICONS.close;
  close.setAttribute('aria-label', 'Close');
  head.appendChild(close);
  head.appendChild(el('h2', null, title));
  head.appendChild(el('span', 'sheet-head-pad'));
  panel.appendChild(head);
  build(panel);
  sheetNow = { title, build, start: sheetFields().map((f) => f.value) };
  if (!sheet.classList.contains('open')) sheetOpener = document.activeElement;
  sheet.classList.add('open');
  document.body.classList.add('sheet-open');
  // Screen readers and keyboards start inside the sheet, unless the sheet
  // focuses a field of its own.
  setTimeout(() => { if (!panel.contains(document.activeElement)) close.focus({ preventScroll: true }); }, 0);
}

let sheetOpener = null;

function closeSheet() {
  $('#sheet').classList.remove('open');
  document.body.classList.remove('sheet-open');
  // Back to where you were, if that element is still on screen.
  if (sheetOpener && document.contains(sheetOpener)) sheetOpener.focus({ preventScroll: true });
  sheetOpener = null;
  // A sync arrived while the sheet was up. Wait for whatever the sheet's
  // button does after closing (it runs straight after this) to be applied.
  if (remotePending) setTimeout(() => { if (!$('#sheet').classList.contains('open')) afterRemoteChange(); }, 0);
}

/** A list of choices, one tap to pick. Replaces native selects. */
function pickerSheet(title, items, current, onPick, note) {
  openSheet(title, (panel) => {
    if (note) panel.appendChild(el('div', 'sheet-lead', note));
    const list = el('div', 'pick-list');
    for (const item of items) {
      const b = btn(`pick${item.tone ? ` ${item.tone}` : ''}${item.disabled ? ' disabled' : ''}`, null, () => {
        if (item.disabled) return;
        closeSheet(); onPick(item.value);
      });
      if (item.disabled) b.setAttribute('aria-disabled', 'true');
      b.innerHTML = `<span><b>${esc(item.label)}</b>${item.sub ? `<small>${esc(item.sub)}</small>` : ''}</span>`
        + (current == null ? '' : '<i class="radio"></i>');
      b.setAttribute('aria-pressed', item.value === current ? 'true' : 'false');
      list.appendChild(b);
    }
    panel.appendChild(list);
    requestAnimationFrame(() => list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'center' }));
  });
}

/** One number, big, with − / + and jump buttons. */
function openNumberSheet(cfg) {
  let v = Number(cfg.value) || 0;
  openSheet(cfg.title, (panel) => {
    if (cfg.note) panel.appendChild(el('div', 'sheet-lead', cfg.note));
    const box = el('div', 'editor-box');
    const row = el('div', 'big-stepper');
    const out = btn('big-value typed', null, () => typeNumber(out, v, set, () => set(v)));
    const set = (n) => {
      v = Math.max(cfg.min ?? 0, Math.round(n * 100) / 100);
      if (!out.querySelector('input')) {
        out.innerHTML = `${fmtNum(v)}<small> ${esc(cfg.unit || '')}</small>`;
        out.setAttribute('aria-label', `${fmtNum(v)} ${cfg.unit || ''}. Type a number`);
      }
      cfg.onPreview?.(v);
    };
    row.append(
      btn('step-btn', '−', () => set(v - cfg.step)),
      out,
      btn('step-btn', '+', () => set(v + cfg.step))
    );
    box.appendChild(row);
    if (cfg.jumps) {
      const jumps = el('div', 'jump-row');
      for (const j of cfg.jumps) jumps.appendChild(btn('jump', `${j > 0 ? '+' : '−'}${fmtNum(Math.abs(j))}`, () => set(v + j)));
      box.appendChild(jumps);
    }
    if (cfg.footer) box.appendChild(cfg.footer);
    panel.appendChild(box);
    panel.appendChild(btn('btn primary block big', cfg.saveLabel || 'Save', () => { closeSheet(); cfg.onSave(v); }));
    if (cfg.clearLabel) panel.appendChild(btn('btn ghost block', cfg.clearLabel, () => { closeSheet(); cfg.onClear(); }));
    set(v);
  });
}

function alertSheet(title, message) {
  openSheet(title, (panel) => {
    panel.appendChild(el('div', 'sheet-lead', message));
    panel.appendChild(btn('btn primary block', 'OK', closeSheet));
  });
}

function openConfirmSheet(title, message, onConfirm, confirmLabel = 'Confirm') {
  openSheet(title, (panel) => {
    panel.appendChild(el('div', 'sheet-lead', message));
    const row = el('div', 'btn-row');
    row.appendChild(btn('btn ghost', 'Cancel', closeSheet));
    const act = () => { closeSheet(); onConfirm(); };
    row.appendChild(/^(Remove|Reset)$/.test(confirmLabel) ? holdBtn('btn danger', confirmLabel, act) : btn('btn danger', confirmLabel, act));
    panel.appendChild(row);
  });
}

function openTextSheet(title, text) {
  openSheet(title, (panel) => {
    const ta = el('textarea', 'text-input');
    ta.style.minHeight = '220px';
    ta.value = text;
    ta.readOnly = true;
    ta.onclick = () => ta.select();
    panel.appendChild(ta);
    panel.appendChild(el('div', 'card-note', 'Tap to select all, then copy.'));
  });
}

/**
 * The export as a file. On iOS the share sheet saves it to Files or sends it
 * anywhere; elsewhere it downloads. The name carries a date and nothing else.
 */
async function saveExportFile() {
  await flushSave();
  await shareFile(JSON.stringify(store.exportAll(), null, 1), `sbs-export-${localDateStr()}.json`, 'application/json');
}

async function shareFile(content, name, type) {
  const file = new File([content], name, { type });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] });
      return;
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;   // closed the share sheet
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** Every logged set of every cycle, one per row, oldest first. */
function logAsCsv() {
  const cell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [['date', 'cycle', 'week', 'day', 'exercise', 'set', 'weight', 'unit', 'reps', 'rir', 'status', 'note']];
  const order = (k) => k.cycle * 10000 + k.week * 10 + k.dayIndex;
  const all = Object.entries(state.sessions).map(([key, s]) => ({ k: parseSessionKey(key), s })).filter((x) => x.k)
    .sort((a, b) => order(a.k) - order(b.k));
  for (const { k, s } of all) {
    const holders = [...Object.entries(s.lifts || {}).map(([id, e]) => [entryName(id, e), e]),
      ...[s.upperBack, ...(s.accessories || [])].filter((h) => h?.name).map((h) => [h.name, h])];
    for (const [name, h] of holders) (h.sets || []).forEach((x, i) => {
      if (!handled(x)) return;
      const at = x.at || sessionTime(s);
      rows.push([at ? localDateStr(new Date(at)) : '', k.cycle, k.week, k.dayIndex + 1, name, i + 1,
        x.done ? Number(x.weight) || 0 : '', state.profile.units, x.done ? x.reps : 0, x.rir, x.done ? 'done' : 'skipped', i ? '' : h.notes]);
    });
  }
  return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}
async function saveCsvFile() {
  // The mark at the start makes Excel read accents correctly.
  await shareFile(`\ufeff${logAsCsv()}`, `sbs-log-${localDateStr()}.csv`, 'text/csv');
}

function openRestoreSheet() {
  openSheet('Restore data', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', 'Pick an export file or paste one. Sessions and settings in it '
      + 'replace the ones here; anything it does not include is left alone.'));
    const pick = el('input');
    pick.type = 'file';
    pick.accept = 'application/json,.json';
    pick.hidden = true;
    pick.onchange = async () => {
      const f = pick.files?.[0];
      if (f) ta.value = await f.text();
    };
    panel.appendChild(pick);
    panel.appendChild(btn('btn ghost block', 'Choose a file', () => pick.click()));
    const ta = el('textarea', 'text-input');
    ta.style.marginTop = '10px';
    ta.style.minHeight = '180px';
    ta.placeholder = '{ ... }';
    panel.appendChild(ta);
    const no = el('div', 'notice warn', 'That does not look like data from this app. Nothing was changed.');
    no.setAttribute('role', 'alert');
    no.hidden = true;
    ta.oninput = () => { no.hidden = true; };
    panel.appendChild(no);
    const go = btn('btn primary block', 'Restore', async () => {
      try {
        const parsed = JSON.parse(ta.value);
        if (!parsed || typeof parsed !== 'object') throw new Error('Not an object');
        // Accept an export from this version, or the old single-blob format.
        const payload = parsed.docs
          ? parsed
          : { docs: window.SBSStore.stateToDocs({ ...defaultState(), ...parsed }) };
        // Anything not yet saved goes in first, so the import lands on top of it.
        await flushSave();
        const { restored, skipped } = await store.importAll(payload);
        closeSheet();
        afterRemoteChange();
        store.sync().then(afterRemoteChange).catch(() => {});
        if (skipped) {
          alertSheet('Restored in part', `${restored} item${restored === 1 ? '' : 's'} restored. `
            + `${skipped} had a name this app doesn't know and ${skipped === 1 ? 'was' : 'were'} left out. Keep the file.`);
        }
      } catch (err) {
        no.hidden = false;
        no.scrollIntoView({ block: 'nearest' });
      }
    });
    go.style.marginTop = '12px';
    panel.appendChild(go);
  });
}

/** How to make this weight, for whatever the lift is loaded with. */
function openLoadSheet(weight, implement, liftName) {
  if (implement === 'dumbbell') return openDumbbellSheet(weight, liftName);
  if (implement === 'machine' || implement === 'cable') return openStackSheet(weight, liftName);
  return openPlateSheet(weight, liftName);
}

/* Dumbbells: the number is per hand, so the only thing to check is that the
   rack can make it. */
function openDumbbellSheet(weight, liftName) {
  openSheet(`Dumbbells · ${liftName}`, (panel) => {
    const step = E.incrementFor('dumbbell', state.profile.increments, state.profile.rounding);
    const plan = E.dumbbellPlan(weight, step);
    panel.appendChild(el('div', 'sheet-lead', `${fmtWeight(weight)} in each hand.`));
    const box = el('div', 'db-sheet');
    const pic = el('div', 'load-pic');
    pic.innerHTML = G.large('dumbbell', weight, state.profile);
    panel.appendChild(pic);
    const num = el('div', 'db-num');
    num.innerHTML = `<b>${fmtNum(weight)}</b><span>${esc(state.profile.units)} per hand</span>`;
    box.appendChild(num);
    panel.appendChild(box);
    panel.appendChild(el('div', 'card-note', `Both hands: ${fmtWeight(weight * 2)} in total. `
      + `Your rack steps in ${fmtWeight(step)}.`));
    if (!plan.ok) {
      const warn = el('div', 'notice warn');
      warn.textContent = `${fmtWeight(weight)} is not a step your rack makes. `
        + `The nearest is ${fmtWeight(plan.nearest)}.`;
      panel.appendChild(warn);
    }
  });
}

/* A machine or cable stack: where the pin goes. Counting runs from the top, so
   a lower pin means more weight. Machines often have uneven steps (a stack made
   in pounds, say), so the weights printed on one can be entered per exercise. */
function openStackSheet(weight, liftName) {
  let editing = false;
  openSheet(`Stack · ${liftName}`, (panel) => {
    const box = el('div');
    panel.appendChild(box);
    const put = (list) => {
      const stacks = { ...(state.profile.stacks || {}) };
      if (list?.length) stacks[G.stackKey(liftName)] = list; else delete stacks[G.stackKey(liftName)];
      state.profile.stacks = stacks;
      save();
      render();
    };

    function draw() {
      box.innerHTML = '';
      if (editing) drawEdit(); else drawStack();
    }

    function drawStack() {
      const own = G.stackFor(liftName, state.profile);
      const change = btn('btn ghost block', own ? 'Change the weights' : 'Choose this machine\'s weights', () => { editing = true; draw(); });
      if (own) {
        const near = E.stackNearest(weight, own);
        const at = near ?? weight;
        box.appendChild(el('div', 'sheet-lead', near == null ? `${fmtWeight(weight)} is outside the weights you chose.` : `Put the pin at ${fmtWeight(at)}.`));
        const col = el('div', 'stack-sheet');
        for (const x of own) {
          const row = el('div', `stack-row${x <= at ? ' on' : ''}${x === at ? ' pinned' : ''}`);
          row.innerHTML = `<span class="stack-weight">${fmtWeight(x)}</span>${x === at ? '<span class="stack-pin" aria-hidden="true"></span>' : ''}`;
          col.appendChild(row);
        }
        box.append(col, change);
        return;
      }
      const plan = E.stackPlan(weight, state.profile.stackStep);
      box.appendChild(el('div', 'sheet-lead', plan.pin === 0
        ? `${fmtWeight(weight)}: nothing on the stack.`
        : `${fmtWeight(weight)}: pin in plate ${plan.pin}, counting down from the top.`));
      box.appendChild(change);
      box.appendChild(el('div', 'card-note', `These are even steps of ${fmtWeight(plan.step)}. If the machine shows other numbers, choose those.`));
      const col = el('div', 'stack-sheet');
      const ROWS = Math.max(plan.pin + 2, 8);
      for (let i = 1; i <= ROWS; i++) {
        const row = el('div', `stack-row${i <= plan.pin ? ' on' : ''}${i === plan.pin ? ' pinned' : ''}`);
        row.innerHTML = `<span class="stack-plate">${i}</span>`
          + `<span class="stack-weight">${fmtNum(i * plan.step)}</span>`
          + (i === plan.pin ? '<span class="stack-pin" aria-hidden="true"></span>' : '');
        col.appendChild(row);
      }
      box.appendChild(col);
      if (!plan.ok) {
        const warn = el('div', 'notice warn');
        warn.textContent = `${fmtWeight(weight)} is between plates. The nearest the stack makes is `
          + `${fmtWeight(plan.nearest)} at plate ${plan.pin}.`;
        box.appendChild(warn);
      }
    }

    /* Every half kilo (or pound) as a button: light up the ones on the machine. */
    let top = 0;
    function drawEdit() {
      const step = state.profile.units === 'kg' ? 0.5 : 1;
      const block = state.profile.units === 'kg' ? 20 : 40;
      const chosen = () => G.stackFor(liftName, state.profile) || [];
      top = Math.max(top, block * 5, Math.ceil((Math.max(weight, ...chosen()) + block / 2) / block) * block);
      box.appendChild(el('div', 'sheet-lead', 'Tap every weight printed on this machine. The − and + buttons and the next weights then use only those.'));

      const bar = el('div', 'stack-bar');
      const sum = el('div', 'stack-sum');
      sum.setAttribute('role', 'status');
      const tell = () => {
        const own = chosen();
        sum.innerHTML = own.length ? `<b>${own.length} chosen</b> <span>${own.map(fmtNum).join(' · ')} ${esc(state.profile.units)}</span>` : '<b>None chosen yet</b>';
      };
      tell();
      const jumps = el('div', 'chip-row');
      const grid = el('div', 'stack-pick');
      const to = (from, smooth) => grid.querySelector(`[data-from="${from}"]`)
        ?.scrollIntoView({ block: 'start', behavior: smooth && !calm() ? 'smooth' : 'auto' });
      for (let from = 0; from < top; from += block) {
        jumps.appendChild(btn('chip-btn', `${from}–${from + block}`, () => to(from, true)));
        const part = el('div', 'stack-part');
        part.dataset.from = from;
        for (let n = 1; n <= block / step; n++) {
          const v = from + n * step;
          const cell = btn('rep', fmtNum(v), () => {
            const own = chosen();
            const on = !own.includes(v);
            put(on ? [...own, v].sort((x, y) => x - y) : own.filter((x) => x !== v));
            cell.setAttribute('aria-pressed', String(on));
            tell();
          });
          cell.setAttribute('aria-pressed', String(chosen().includes(v)));
          cell.setAttribute('aria-label', fmtWeight(v));
          part.appendChild(cell);
        }
        grid.appendChild(part);
      }
      bar.append(sum, jumps);
      box.append(bar, grid);
      box.appendChild(btn('btn ghost block', `Show more than ${fmtWeight(top)}`, () => {
        const from = top;
        top += block * 2;
        draw();
        to(from);
      }));
      if (chosen().length) {
        box.appendChild(btn('btn ghost block', 'Back to even steps', () => {
          const was = chosen();
          put(null);
          editing = false;
          draw();
          undoToast('Even steps again', () => { put(was); draw(); });
        }));
      }
      box.appendChild(btn('btn primary block big sticky', 'Done', () => {
        editing = false;
        weight = E.stackNearest(weight, G.stackFor(liftName, state.profile)) ?? weight;
        draw();
        panel.scrollTop = 0;
      }));
    }
    draw();
  });
}

const plateSizes = () => (state.profile.units === 'kg' ? [25, 20, 15, 10, 5, 2.5, 1.25, 0.5] : [45, 35, 25, 10, 5, 2.5, 1.25]);
const sharedPlates = () => state.profile.platesShared !== false;

/** Every plate size, lit when you have it. `name` edits that exercise's own set when sets are not shared. */
function plateToggles(name, onChange) {
  const own = name && !sharedPlates();
  const have = own ? G.platesFor(name, state.profile) : state.profile.plates;
  const row = el('div', 'plate-toggles');
  for (const p of plateSizes()) {
    const on = have.includes(p);
    const b = btn('plate-toggle', null, () => {
      const next = on ? have.filter((x) => x !== p) : [...have, p].sort((a, c) => c - a);
      if (!next.length) { toast('Keep at least one plate', 2000); return; }
      if (own) state.profile.platesBy = { ...(state.profile.platesBy || {}), [name]: next };
      else state.profile.plates = next;
      save();
      onChange();
    });
    b.dataset.plate = p;
    b.style.setProperty('--plate', G.plate(p, state.profile)[0]);
    b.style.setProperty('--plate-ink', G.plateInk(p, state.profile));
    b.innerHTML = `<i>${fmtNum(p)}</i>`;
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', `${fmtWeight(p)} plates`);
    row.appendChild(b);
  }
  return row;
}

function samePlatesSwitch(onChange) {
  const on = sharedPlates();
  return switchRow('Same plates for every barbell exercise',
    on ? 'Turn this off if, say, your bench has other plates than your squat rack. You then pick plates per exercise.'
      : 'Each exercise has its own plates. Turn this on to use one set for all of them.',
    on, (v) => { state.profile.platesShared = v; save(); onChange(); });
}

/** What to put on the bar: the picture, the plates to fetch, and the sum. The gear picks which plates you have. */
function openPlateSheet(weight, liftName) {
  let setup = false;
  openSheet(`Plates · ${liftName}`, (panel) => {
    const gear = btn('round-btn plate-gear', null, () => { setup = !setup; draw(); });
    gear.innerHTML = ICONS.gear;
    gear.setAttribute('aria-label', 'Choose the plates you have');
    panel.querySelector('.sheet-head-pad').replaceWith(gear);
    const box = el('div');
    panel.appendChild(box);
    const changed = () => { render(); draw(); };

    function draw() {
      const at = box.contains(document.activeElement) ? document.activeElement : null;
      const focus = at && (at.dataset.plate ? `[data-plate="${at.dataset.plate}"]` : '.switch');
      gear.setAttribute('aria-expanded', String(setup));
      box.innerHTML = '';
      const tbar = G.isTbar(liftName);
      const bar = Number(state.profile.barWeight) || 0;
      const { plates, ok } = G.platesOn(liftName, weight, state.profile);
      const unit = state.profile.units;
      const pic = el('div', 'load-pic');
      pic.innerHTML = G.large('barbell', weight, state.profile, liftName);
      box.appendChild(pic);
      if (setup) {
        const card = el('div', 'plate-setup');
        card.appendChild(el('b', null, sharedPlates() ? 'Plates you have' : `Plates you have for ${liftName}`));
        card.appendChild(el('span', 'muted small', 'Tap a plate to turn it off or on.'));
        card.appendChild(plateToggles(liftName, changed));
        card.appendChild(samePlatesSwitch(changed));
        box.appendChild(card);
      }
      if (!ok) {
        const warn = el('div', 'notice warn');
        warn.textContent = weight < bar && !tbar
          ? `${fmtWeight(weight)} is lighter than your ${fmtWeight(bar)} bar.`
          : `Your plates can't make ${fmtWeight(weight)}. This is the closest below it.`;
        box.appendChild(warn);
      }
      if (!plates.length) {
        box.appendChild(el('div', 'sheet-lead', tbar ? 'No plates.' : `Just the bar: ${fmtWeight(bar)}.`));
      } else {
        box.appendChild(el('div', 'eyebrow', tbar ? 'On the loaded end' : 'On each side, biggest first'));
        const list = el('div', 'plate-list');
        for (const p of [...new Set(plates)]) {
          const row = el('div', 'plate-row');
          const [fill] = G.plate(p, state.profile);
          row.innerHTML = `<i style="background:${fill}"></i><b>${plates.filter((x) => x === p).length} × ${fmtWeight(p)}</b>`;
          list.appendChild(row);
        }
        box.appendChild(list);
        const side = plates.reduce((a, p) => a + p, 0);
        box.appendChild(el('div', 'card-note', tbar
          ? `${fmtNum(side)} ${unit} of plates. The bar is not counted.`
          : `${fmtNum(bar)} ${unit} bar + 2 × ${fmtNum(side)} ${unit} = ${fmtWeight(bar + side * 2)}.`));
      }
      if (focus) box.querySelector(focus)?.focus({ preventScroll: true });
    }
    draw();
  });
}

function openSingleSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const preview = el('div', 'editor-foot');
  openNumberSheet({
    title: 'Heavy single at RPE 8',
    note: 'Optional. Work up to a single with about 2 reps left in the tank. This week\'s training max '
      + 'and working weights then follow how you are moving today.',
    value: entry.single8 || mroundSafe(trainingMax(liftId, week) * (Number(state.config.singleAt8Pct) || 0.9), liftId),
    step: stepFor(liftId),
    jumps: [-10, -5, 5, 10],
    unit: state.profile.units,
    footer: preview,
    onPreview: (v) => {
      preview.textContent = `New training max: ${fmtWeight(E.trainingMaxFromSingleAt8(v, state.config.singleAt8Pct))}`;
    },
    saveLabel: 'Apply single',
    clearLabel: entry.single8 ? 'Clear single' : null,
    onSave: (v) => { entry.single8 = v > 0 ? v : null; invalidateTm(); save(); render(); },
    onClear: () => { entry.single8 = null; invalidateTm(); save(); render(); }
  });
}

function mroundSafe(v, liftId) {
  return E.mround(v, liftId ? stepFor(liftId) : Number(state.profile.rounding) || 2.5);
}

function openEstimator() {
  let weight = state.profile.units === 'kg' ? 60 : 135;
  let reps = 5;
  const step = Number(state.profile.rounding) || 2.5;
  const big = state.profile.units === 'kg' ? 10 : 20;
  openSheet('Estimate a max', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', 'Enter a set you have actually done. This uses the Epley estimate; SBS advises rounding down.'));
    const wBox = el('div', 'editor-box');
    wBox.appendChild(el('div', 'eyebrow', 'Weight'));
    const wSlot = el('div');
    const drawWeight = () => {
      wSlot.innerHTML = '';
      wSlot.appendChild(stepper(weight, {
        step, min: 0,
        fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
        onChange: (v) => { weight = v; recalc(); }
      }));
    };
    drawWeight();
    wBox.appendChild(wSlot);
    // Big jumps, so a heavy set is a few taps rather than thirty.
    const jumps = el('div', 'chip-row');
    for (const d of [-big, big, big * 2]) {
      jumps.appendChild(btn('chip-btn', `${d > 0 ? '+' : '−'}${fmtNum(Math.abs(d))}`, () => {
        weight = Math.max(0, weight + d);
        drawWeight();
        recalc();
      }));
    }
    wBox.appendChild(jumps);
    wBox.appendChild(el('div', 'eyebrow', 'Reps'));
    wBox.appendChild(stepper(reps, { step: 1, min: 1, max: 20, onChange: (v) => { reps = v; recalc(); } }));
    panel.appendChild(wBox);
    const out = el('div', 'notice info');
    panel.appendChild(out);
    let tm = 0;
    function recalc() {
      const est = E.estimateOneRepMax(weight, reps);
      tm = est ? E.mround(est * 0.9, state.profile.rounding) : 0;
      out.innerHTML = est
        ? `Estimated 1RM <b>${fmtWeight(E.mround(est, state.profile.rounding))}</b><br>`
          + `Conservative starting TM <b>${fmtWeight(tm)}</b>`
        : 'Set a weight and reps.';
    }
    recalc();
    panel.appendChild(btn('btn primary block', 'Use as a starting max…', () => {
      if (!tm) return;
      const items = E.allSlots().map((slot) => ({
        value: slot.id,
        label: state.config.lifts[slot.id]?.name || slot.defaultName,
        sub: hasTm(slot.id) ? `now ${fmtWeight(Math.round(liftValue(slot.id) * 10) / 10)}` : 'not set'
      }));
      const value = tm;
      pickerSheet(`Starting max ${fmtWeight(value)} for`, items, null, (id) => {
        setLiftValue(id, value);
      }, 'Counts from the next workout of that lift.');
    }));
  });
}

function openHrSheet() {
  const availability = H.bluetoothAvailability();
  openSheet('Heart-rate strap', (panel) => {
    if (!availability.usable) {
      const warn = el('div', 'notice warn');
      warn.innerHTML = `<b>No Bluetooth in this browser.</b><br>${esc(availability.reason)}`;
      panel.appendChild(warn);
      if (availability.iOSish) {
        const how = el('div', 'card-note');
        how.innerHTML = 'To use a chest strap on the iPhone, open this same page in <b>Bluefy</b> '
          + '(free on the App Store), which adds Web Bluetooth to iOS. Everything else, logging, '
          + 'rest timers and progress, works normally in Safari.';
        panel.appendChild(how);

        const pods = el('div', 'card-note');
        pods.innerHTML = '<b>AirPods Pro 3 and Apple Watch cannot feed this app.</b> '
          + 'The AirPods do measure heart rate, but it goes into Apple Health, which no web page '
          + 'can read. The chest strap is the only source this app can read directly.';
        panel.appendChild(pods);
      }
      panel.appendChild(el('div', 'eyebrow', 'Without a strap, rest uses fixed targets'));
      // Read the real policy rather than restating it, so the two cannot drift.
      for (const [key, label] of [['repout', 'After a last set'], ['mainCompound', 'Main lifts'], ['auxiliary', 'Auxiliaries'], ['accessory', 'Accessories']]) {
        const row = el('div', 'list-row');
        row.appendChild(el('div', 'grow', label));
        row.appendChild(el('div', 'list-end', H.formatSec(H.REST_POLICY[key].defaultSec)));
        panel.appendChild(row);
      }
      return;
    }

    if (!hr.connected) {
      panel.appendChild(el('div', 'sheet-lead',
        'Wet the electrodes, put the strap on, then connect. Rest suggestions will wait for your heart '
        + 'rate to come back down instead of counting a fixed clock.'));
      if (hr.error) {
        const e = el('div', 'notice warn');
        e.textContent = hr.error;
        panel.appendChild(e);
      }
      panel.appendChild(btn('btn primary block big', 'Connect strap', async () => { await connectStrap(); closeSheet(); render(); }));
      return;
    }

    const status = el('div', 'notice info');
    status.innerHTML = `<b>${esc(hr.name || 'Strap')} connected.</b>`
      + (hr.battery != null ? ` Battery ${hr.battery}%.` : '')
      + (hr.bpm ? ` Currently ${hr.bpm} bpm.` : '');
    panel.appendChild(status);

    panel.appendChild(el('div', 'eyebrow', 'Rest thresholds in use'));
    for (const [key, label] of [['repout', 'After a last set'], ['mainCompound', 'Main lifts'], ['auxiliary', 'Auxiliaries'], ['accessory', 'Accessories']]) {
      const p = H.REST_POLICY[key];
      const row = el('div', 'list-row');
      row.appendChild(el('div', 'grow', label));
      row.appendChild(el('div', 'list-mid', `${Math.round((1 - p.recoverTo) * 100)}% recovered`));
      row.appendChild(el('div', 'list-end', `${H.formatSec(p.minSec)}–${H.formatSec(p.maxSec)}`));
      panel.appendChild(row);
    }

    const readyBtn = btn('btn ghost block', hr.readiness ? `Re-measure readiness (RMSSD ${hr.readiness.rmssd} ms)` : 'Measure readiness (60 s still)');
    readyBtn.style.marginTop = '14px';
    readyBtn.onclick = async () => {
      readyBtn.disabled = true;
      try {
        await measureReadiness((i, total) => { readyBtn.textContent = `Stay still… ${total - i}s`; });
        readyBtn.textContent = `RMSSD ${hr.readiness.rmssd} ms`;
        renderHrBar();
      } catch (err) {
        readyBtn.textContent = 'Measure readiness (60 s still)';
        alertSheet('Readiness', err.message);
      } finally {
        readyBtn.disabled = false;
      }
    };
    panel.appendChild(readyBtn);
    panel.appendChild(btn('btn ghost danger block', 'Disconnect', async () => { await monitor.disconnect(); closeSheet(); render(); }));
  });
}

/* ==========================================================================
   Helpers
   ========================================================================== */

function fmtNum(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  const rounded = Math.round(Number(value) * 100) / 100;
  return String(rounded);
}

function fmtWeight(value) {
  if (value == null || Number.isNaN(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${text} ${state.profile.units}`;
}

/* ==========================================================================
   Boot
   ========================================================================== */

async function boot() {
  const failures = E.selfTest();
  if (failures.length) console.warn('Engine self-test reported problems; see above.');

  G.installDefs();
  wireRestBar();
  $('#sheet').addEventListener('click', (ev) => {
    if (ev.target.id === 'sheet') dismissSheet();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && $('#sheet').classList.contains('open')) dismissSheet();
  });
  document.addEventListener('click', primeAudio, true);

  // Back from the SSO login (see signIn): tidy the address.
  if (new URLSearchParams(location.search).has('signin')) {
    history.replaceState(null, '', location.pathname);
  }

  // Load before the first render: everything downstream reads `state`
  // synchronously. A failure here must not leave a blank screen, so fall back
  // to an empty state and let the user carry on.
  try {
    state = seedLifts(await store.init(defaultState()));
  } catch (err) {
    console.error('Could not open local storage, running in memory only.', err);
  }

  render();
  restoreRest();

  // Rest timing is wall-clock based, so returning to the tab recovers cleanly.
  document.addEventListener('visibilitychange', () => {
    // Locking the phone straight after a set: get it written and, signal
    // permitting, up to the server before iOS suspends the page.
    if (document.hidden) {
      flushSave().then(() => store.sync()).catch(() => {});
      return;
    }
    // iOS drops a screen wake lock whenever the page is hidden; take it back
    // if a rest is still running, or the phone sleeps mid-rest.
    if (rest.active) { requestWakeLock(); renderRestBar(); }
    store.readOtherTabs().catch(() => {}).then(() => store.sync()).then((s) => { if (s) renderSyncIndicator(); }).catch(() => {});
  });

  // Catch up the moment the network comes back - the walk out of the gym.
  window.addEventListener('online', () => store.sync().then(afterRemoteChange).catch(() => {}));
  window.addEventListener('offline', renderSyncIndicator);

  store.onChange((type) => {
    if (type === 'remote') afterRemoteChange();
    else renderSyncIndicator();
  });

  // First sync, then a slow poll so a desktop left open picks up phone edits.
  store.sync().then(afterRemoteChange).catch(() => {})
    .then(loadPeople)
    .then((p) => { if (p && !$('#sheet').classList.contains('open')) render(); });
  setInterval(() => store.sync().catch(() => {}), 60_000);

  // Service workers are unavailable inside the Claude artifact frame; this is
  // intentionally best-effort so the same files work in both places.
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // A new version takes over as soon as it has downloaded. Offer a reload
    // rather than forcing one: a rest timer would not survive it.
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || updateReady) return;
      updateReady = true;
      if (!$('#sheet').classList.contains('open')) render();
    });
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

/** Update just the sync pill, so a background sync does not redraw the page
 *  under someone's thumb mid-set. */
function renderSyncIndicator() {
  // The waiting screen has no pill; it changes as a whole.
  if ($('.first-sync')) { if (!$('#sheet').classList.contains('open')) render(); return; }
  const pill = $('.topbar .sync-pill');
  if (!pill) return;
  const sum = syncSummary();
  pill.className = `sync-pill ${sum.cls}`;
  pill.innerHTML = `<i></i>${esc(sum.text)}`;
  pill.setAttribute('aria-label', `Sync: ${sum.text}`);
}

document.addEventListener('DOMContentLoaded', boot);
