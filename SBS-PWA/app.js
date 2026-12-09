/* ============================================================================
   SBS Hypertrophy - application
   State, rendering, rest timer and heart-rate integration.
   Depends on engine.js (SBSEngine) and hrm.js (SBSHrm).
   ========================================================================= */

'use strict';

const E = window.SBSEngine;
const H = window.SBSHrm;
const STORE_KEY = 'sbs.hypertrophy.v1';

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
      hrRest: 60,
      hrMax: 188,
      audioCue: true,
      vibrateCue: true,
      keepAwake: true
    },
    config: {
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
    cycle: { startedOn: null, currentWeek: 1 },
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
  for (const slot of E.ALL_SLOTS) {
    if (!s.config.lifts[slot.id]) {
      s.config.lifts[slot.id] = { name: slot.defaultName, startTm: null, sets: null };
    }
  }
  return s;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    store.persist(state).catch((err) => console.warn('Could not save.', err));
  }, 120);
}

const isConfigured = () =>
  E.ALL_SLOTS.some((s) => Number(state.config.lifts[s.id]?.startTm) > 0);

/* ==========================================================================
   Derived program values
   ========================================================================== */

const days = () => E.SPLITS[state.config.frequency] || E.SPLITS['3x'];
const sessionKey = (week, dayIndex) => `${week}-${dayIndex}`;

function dayIndexFor(liftId) {
  return days().findIndex((d) => d.lifts.includes(liftId));
}

function setsFor(liftId) {
  return Number(state.config.lifts[liftId]?.sets) || Number(state.config.sets) || 4;
}

/**
 * Reps-in-reserve cap on the final set for a lift in a given week.
 * Returns null when the set goes to failure as the workbook prescribes.
 */
function cappedRirFor(liftId, week) {
  if (E.isDeloadWeek(week)) return null;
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
function trainingMax(liftId, week) {
  const cacheKey = `${liftId}:${week}`;
  if (tmCache.has(cacheKey)) return tmCache.get(cacheKey);

  const lift = state.config.lifts[liftId];
  let tm = Number(lift?.startTm) || 0;
  const dIdx = dayIndexFor(liftId);

  for (let w = 1; w <= week; w++) {
    const entry = state.sessions[sessionKey(w, dIdx)]?.lifts?.[liftId];

    // Single @8 for this week overrides the training max for this week on.
    const single = Number(entry?.single8);
    if (single > 0) {
      tm = E.trainingMaxFromSingleAt8(single, Number(state.config.singleAt8Pct) || 0.9);
    }

    if (w === week) break;

    // Otherwise carry forward with autoregulation from this week's rep out.
    const result = repOutResult(liftId, w);
    if (result) {
      const next = E.nextTrainingMax({
        trainingMax: tm,
        week: w,
        repsAchieved: result.reps,
        repOutTarget: result.effectiveTarget,
        rounding: state.profile.rounding
      });
      tm = next.trainingMax;
    }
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
  if (E.isDeloadWeek(week)) return null;
  const dIdx = dayIndexFor(liftId);
  const entry = state.sessions[sessionKey(week, dIdx)]?.lifts?.[liftId];
  if (!entry?.sets?.length) return null;

  const isAux = !E.isMainLift(liftId);
  const intensity = E.intensityForWeek(week, isAux);
  const nominalTarget = E.lastSetReps(intensity);
  const cap = cappedRirFor(liftId, week);
  const effectiveTarget = Math.max(1, nominalTarget - (cap || 0));

  // The rep-out set is the last prescribed set.
  const count = setsFor(liftId);
  const last = entry.sets[count - 1];
  const reps = Number(last?.reps);
  if (!last?.done || !(reps > 0)) return null;

  return { reps, nominalTarget, effectiveTarget, cap };
}

/** Full prescription for one lift in one week. */
function liftPlan(liftId, week) {
  const isAux = !E.isMainLift(liftId);
  const plan = E.prescribe({
    trainingMax: trainingMax(liftId, week),
    week,
    isAux,
    sets: setsFor(liftId),
    rounding: state.profile.rounding,
    lastSetRir: cappedRirFor(liftId, week)
  });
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
  const want = setsFor(liftId);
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
  announced: false,
  manualTarget: null
};

let ticker = null;

function startRest(context, hrPeak) {
  rest.active = true;
  rest.startedAt = Date.now();
  rest.context = context;
  rest.hrPeak = hrPeak || hr.peakThisSet || null;
  rest.announced = false;
  rest.manualTarget = null;
  hr.peakThisSet = null;
  requestWakeLock();
  renderRestBar();
  if (!ticker) ticker = setInterval(tickRest, 250);
}

function stopRest() {
  rest.active = false;
  rest.context = null;
  clearInterval(ticker);
  ticker = null;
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
  renderRestBar(verdict);
  if (verdict.ready && !rest.announced) {
    rest.announced = true;
    cueReady();
  }
}

/* ---- cues ---------------------------------------------------------------- */

let audioCtx = null;
function primeAudio() {
  if (audioCtx || !state.profile.audioCue) return;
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

function cueReady() {
  beep(2);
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
   ========================================================================== */

let view = 'today';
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

const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 4v4M18 4v4M4 11h16M5 8h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"/></svg>',
  program: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  progress: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5M4 15l5-5 4 3 7-7"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-7.5-4.6-9.3-9A5.2 5.2 0 0 1 12 6.1 5.2 5.2 0 0 1 21.3 12c-1.8 4.4-9.3 9-9.3 9Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>'
};

function render() {
  invalidateTm();
  const root = $('#app');
  root.innerHTML = '';

  if (!isConfigured()) {
    renderSetup(root);
    $('#nav').classList.add('hidden');
    renderRestBar();
    return;
  }
  $('#nav').classList.remove('hidden');

  if (view === 'today') renderToday(root);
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
    ['today', 'Today', ICONS.today],
    ['program', 'Program', ICONS.program],
    ['progress', 'Progress', ICONS.progress],
    ['settings', 'Settings', ICONS.settings]
  ];
  for (const [id, label, icon] of items) {
    const b = el('button');
    b.innerHTML = icon + `<span>${label}</span>`;
    b.setAttribute('aria-current', view === id ? 'true' : 'false');
    b.onclick = () => { view = id; primeAudio(); render(); window.scrollTo(0, 0); };
    nav.appendChild(b);
  }
}

/* ---------- Topbar + week strip ------------------------------------------ */

function currentWeek() {
  return viewWeek || Number(state.cycle.currentWeek) || 1;
}

function topbar(root, title, sub) {
  const bar = el('div', 'topbar');
  const h = el('div');
  h.style.flex = '1';
  h.style.minWidth = '0';
  h.innerHTML = `<span class="sub">${sub}</span>`;
  const t = el('h1', null, title);
  h.prepend(t);
  bar.appendChild(h);

  // Sync state is worth seeing without going looking for it: a session logged
  // with no signal should visibly still be waiting to go up.
  const sum = syncSummary();
  const syncPill = el('button', `pill ${sum.cls}`, sum.text);
  syncPill.style.cssText = 'cursor:pointer;height:34px;flex:0 0 auto';
  syncPill.setAttribute('aria-label', `Sync: ${sum.text}`);
  syncPill.onclick = () => {
    if (store.status().needsSignIn) { signIn(); return; }
    if (store.status().configured) store.sync().then(afterRemoteChange).catch(() => {});
    view = 'settings';
    render();
  };
  bar.appendChild(syncPill);

  const hrBtn = el('button', 'icon-btn');
  hrBtn.innerHTML = ICONS.heart;
  hrBtn.style.color = hr.connected ? 'var(--hr)' : 'var(--ink-faint)';
  hrBtn.setAttribute('aria-label', 'Heart rate strap');
  hrBtn.onclick = openHrSheet;
  bar.appendChild(hrBtn);

  root.appendChild(bar);
}

function weekStrip(root) {
  const strip = el('div', 'weekstrip');
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
    const b = el('button');
    const deload = E.isDeloadWeek(w);
    b.innerHTML = `<span class="wk">${deload ? 'DL' : 'WK'}</span>${w}`;
    b.setAttribute('aria-current', w === currentWeek() ? 'true' : 'false');
    if (deload) b.classList.add('is-deload');
    b.onclick = () => {
      viewWeek = w;
      state.cycle.currentWeek = w;
      save();
      render();
    };
    strip.appendChild(b);
  }
  root.appendChild(strip);
  // Keep the live week in view.
  requestAnimationFrame(() => {
    const active = strip.querySelector('[aria-current="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'center' });
  });
}

/* ---------- Today -------------------------------------------------------- */

function renderToday(root) {
  const week = currentWeek();
  const block = Math.floor((week - 1) / E.BLOCK_WEEKS) + 1;
  topbar(root, `Week ${week}`, `Block ${block} of 3 · ${state.config.frequency} per week`);
  weekStrip(root);

  if (E.isDeloadWeek(week)) {
    const n = el('div', 'notice deload');
    n.innerHTML = '<b>Deload week.</b> Every set is a normal set at 60% of your training max — '
      + 'no set to failure, and your training maxes do not move. Go easy on upper back and accessories too.';
    root.appendChild(n);
  }

  renderHrBar(root);

  // Day tabs
  const tabs = el('div', 'daytabs');
  days().forEach((d, i) => {
    const b = el('button');
    const done = isDayComplete(week, i);
    b.innerHTML = `${d.name}<span>${state.config.schedule[i] || ''}${done ? ' ✓' : ''}</span>`;
    b.setAttribute('aria-selected', i === activeDay ? 'true' : 'false');
    b.onclick = () => { activeDay = i; render(); };
    tabs.appendChild(b);
  });
  root.appendChild(tabs);

  const day = days()[activeDay];
  if (!day) return;

  const card = el('div', 'card flush');
  for (const liftId of day.lifts) {
    card.appendChild(renderExercise(week, activeDay, liftId));
  }
  root.appendChild(card);

  root.appendChild(renderUpperBack(week, activeDay));
  root.appendChild(renderAccessories(week, activeDay));
  root.appendChild(renderSessionFooter(week, activeDay));
}

function isDayComplete(week, dayIndex) {
  const day = days()[dayIndex];
  if (!day) return false;
  const session = state.sessions[sessionKey(week, dayIndex)];
  if (!session) return false;
  return day.lifts.every((liftId) => {
    const sets = session.lifts?.[liftId]?.sets || [];
    const want = setsFor(liftId);
    return sets.length >= want && sets.slice(0, want).every((s) => s.done);
  });
}

function renderExercise(week, dayIndex, liftId) {
  const plan = liftPlan(liftId, week);
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const wrap = el('div', 'exercise');

  // Head
  const head = el('div', 'ex-head');
  const title = el('div', 'ex-title');
  title.appendChild(el('h3', null, plan.liftName));
  const meta = el('div', 'ex-meta');
  const tm = trainingMax(liftId, week);
  meta.innerHTML = `TM <b>${fmtWeight(tm)}</b> · ${Math.round(plan.intensity * 1000) / 10}%`;
  title.appendChild(meta);
  head.appendChild(title);
  head.appendChild(el('span', `pill ${plan.isAux ? 'aux' : 'main'}`, plan.isAux ? 'Aux' : 'Main'));
  wrap.appendChild(head);

  // Prescription line
  const pres = el('div', 'prescription');
  const normalCount = plan.deload ? plan.sets.length : plan.sets.length - 1;
  pres.innerHTML =
    `<span><span class="k">Weight</span> <span class="v">${fmtWeight(plan.weight)}</span></span>` +
    `<span><span class="k">${normalCount} ×</span> <span class="v">${plan.normalReps}</span> <span class="k">reps</span></span>` +
    (plan.deload
      ? '<span class="k">deload — no rep out</span>'
      : `<span><span class="k">Last set</span> <span class="v">${plan.effectiveRepOut}+</span>` +
        (plan.cap ? ` <span class="k">@ ${plan.cap} RIR</span>` : ' <span class="k">to failure</span>') +
        '</span>');
  wrap.appendChild(pres);

  if (plan.cap) {
    const note = el('div', 'prescription');
    note.style.borderStyle = 'dashed';
    note.innerHTML = `<span class="k">Stop ${plan.cap} reps short of failure. Target ${plan.effectiveRepOut} `
      + `(failure target ${plan.repOutTarget} minus ${plan.cap}) — hitting it holds your training max.</span>`;
    wrap.appendChild(note);
  }

  // Previous week comparison
  const prev = previousPerformance(liftId, week);
  if (prev) {
    const note = el('div', 'prescription');
    note.innerHTML = `<span class="k">Week ${prev.week}</span> <span class="v">${fmtWeight(prev.weight)}</span>`
      + ` <span class="k">last set</span> <span class="v">${prev.reps}</span>`
      + ` <span class="k">vs target ${prev.target}</span>`;
    wrap.appendChild(note);
  }

  // Sets
  const sets = el('div', 'sets');
  plan.sets.forEach((prescribed, i) => {
    sets.appendChild(renderSetRow({
      week, dayIndex, liftId, entry, prescribed, index: i, plan
    }));
  });

  // Extra sets beyond the prescription (the workbook lets you add sets).
  entry.sets.slice(plan.sets.length).forEach((_, j) => {
    const i = plan.sets.length + j;
    sets.appendChild(renderSetRow({
      week, dayIndex, liftId, entry, index: i, plan,
      prescribed: { index: i + 1, kind: 'extra', weight: plan.weight, targetReps: plan.normalReps }
    }));
  });

  const add = el('button', 'addset', '+ Add set');
  add.onclick = () => {
    entry.sets.push({ weight: null, reps: null, done: false, at: null });
    save();
    render();
  };
  sets.appendChild(add);
  wrap.appendChild(sets);

  // Tools row
  const tools = el('div');
  tools.style.cssText = 'display:flex;gap:7px;padding:0 14px 13px';
  const plateBtn = el('button', 'btn ghost', 'Plates');
  plateBtn.style.flex = '1';
  plateBtn.onclick = () => openPlateSheet(plan.weight, plan.liftName);
  tools.appendChild(plateBtn);

  const singleBtn = el('button', 'btn ghost', entry.single8 ? `Single @8: ${fmtWeight(entry.single8)}` : 'Single @8');
  singleBtn.style.flex = '1';
  singleBtn.onclick = () => openSingleSheet(week, dayIndex, liftId);
  tools.appendChild(singleBtn);

  const noteBtn = el('button', 'btn ghost', entry.notes ? 'Note •' : 'Note');
  noteBtn.style.flex = '0 0 auto';
  noteBtn.onclick = () => openNoteSheet(week, dayIndex, liftId);
  tools.appendChild(noteBtn);
  wrap.appendChild(tools);

  return wrap;
}

function renderSetRow(o) {
  const { entry, prescribed, index, plan, liftId } = o;
  const logged = entry.sets[index] || (entry.sets[index] = { weight: null, reps: null, done: false, at: null });
  const row = el('div', 'setrow');
  if (prescribed.kind === 'repout') row.classList.add('is-repout');
  if (logged.done) row.classList.add('is-done');

  const no = el('div', 'setno');
  no.textContent = prescribed.kind === 'repout' ? '→' : (prescribed.kind === 'extra' ? '+' : prescribed.index);
  no.title = prescribed.kind === 'repout' ? 'Rep out set' : 'Normal set';
  row.appendChild(no);

  // Weight
  const wField = el('div', 'field');
  const wInput = el('input');
  wInput.type = 'number';
  wInput.step = String(state.profile.rounding);
  wInput.inputMode = 'decimal';
  wInput.placeholder = String(prescribed.weight);
  wInput.value = logged.weight ?? '';
  wInput.onchange = () => {
    logged.weight = wInput.value === '' ? null : Number(wInput.value);
    save();
  };
  wField.appendChild(wInput);
  wField.appendChild(el('label', null, state.profile.units));
  row.appendChild(wField);

  // Reps
  const rField = el('div', 'field');
  const rInput = el('input');
  rInput.type = 'number';
  rInput.inputMode = 'numeric';
  rInput.placeholder = String(prescribed.targetReps ?? '');
  rInput.value = logged.reps ?? '';
  rInput.onchange = () => {
    logged.reps = rInput.value === '' ? null : Number(rInput.value);
    save();
    if (prescribed.kind === 'repout') { invalidateTm(); render(); }
  };
  rField.appendChild(rInput);
  rField.appendChild(el('label', null, prescribed.kind === 'repout' ? 'reps →' : 'reps'));
  row.appendChild(rField);

  // Tick
  const tick = el('button', 'tick');
  tick.innerHTML = ICONS.check;
  tick.setAttribute('aria-label', logged.done ? 'Mark set not done' : 'Mark set done');
  tick.onclick = () => {
    primeAudio();
    logged.done = !logged.done;
    if (logged.done) {
      if (logged.weight == null) logged.weight = prescribed.weight;
      if (logged.reps == null) logged.reps = prescribed.targetReps ?? null;
      logged.at = Date.now();
      const session = ensureSession(o.week, o.dayIndex);
      if (!session.startedAt) session.startedAt = Date.now();
      startRest({
        exerciseKind: plan.isAux ? 'aux' : (E.isMainLift(liftId) ? 'main' : 'accessory'),
        setKind: prescribed.kind === 'repout' ? 'repout' : 'normal',
        liftName: plan.liftName,
        setNo: prescribed.index
      });
    }
    save();
    invalidateTm();
    render();
  };
  row.appendChild(tick);

  return row;
}

function previousPerformance(liftId, week) {
  const dIdx = dayIndexFor(liftId);
  for (let w = week - 1; w >= 1; w--) {
    const result = repOutResult(liftId, w);
    if (result) {
      const plan = E.prescribe({
        trainingMax: trainingMax(liftId, w),
        week: w,
        isAux: !E.isMainLift(liftId),
        sets: setsFor(liftId),
        rounding: state.profile.rounding
      });
      return { week: w, weight: plan.weight, reps: result.reps, target: result.effectiveTarget };
    }
  }
  return null;
}

/* ---------- Upper back + accessories ------------------------------------ */

function renderUpperBack(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  if (!session.upperBack) session.upperBack = { name: '', sets: [] };
  const ub = session.upperBack;

  const card = el('div', 'card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Upper back'));
  head.appendChild(el('span', 'eyebrow', '2–3× / week'));
  card.appendChild(head);

  const hint = el('div', 'tiny faint');
  hint.style.marginBottom = '8px';
  hint.textContent = 'No prescribed progression — beat last week\'s numbers. Previous values carry forward.';
  card.appendChild(hint);

  const wrap = el('div', 'selectwrap');
  const select = el('select');
  select.appendChild(el('option', null, '— none this session —')).value = '';
  for (const name of E.UPPER_BACK_OPTIONS) {
    const opt = el('option', null, name);
    opt.value = name;
    if (ub.name === name) opt.selected = true;
    select.appendChild(opt);
  }
  select.onchange = () => {
    ub.name = select.value;
    if (ub.name && !ub.sets.length) ub.sets = carryForward(week, dayIndex, 'upperBack', ub.name, 3);
    save();
    render();
  };
  wrap.appendChild(select);
  card.appendChild(wrap);

  if (ub.name) card.appendChild(freeSets(ub, week, dayIndex, 'upperBack'));
  return card;
}

function renderAccessories(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const card = el('div', 'card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Accessories'));
  card.appendChild(head);

  const hint = el('div', 'tiny faint');
  hint.style.marginBottom = '8px';
  hint.textContent = 'Be judicious — pick for weak points or muscles the program does not already hit hard.';
  card.appendChild(hint);

  session.accessories.forEach((acc, i) => {
    const block = el('div');
    block.style.cssText = 'margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--line-soft)';
    const row = el('div');
    row.style.cssText = 'display:flex;gap:7px;margin-bottom:8px';
    const input = el('input', 'text-input');
    input.placeholder = 'Exercise name';
    input.value = acc.name || '';
    input.onchange = () => { acc.name = input.value; save(); };
    row.appendChild(input);
    const del = el('button', 'btn danger');
    del.style.cssText = 'flex:0 0 auto;padding:0 12px';
    del.innerHTML = ICONS.close;
    del.setAttribute('aria-label', 'Remove accessory');
    del.onclick = () => { session.accessories.splice(i, 1); save(); render(); };
    row.appendChild(del);
    block.appendChild(row);
    block.appendChild(freeSets(acc, week, dayIndex, `acc${i}`));
    card.appendChild(block);
  });

  const add = el('button', 'btn ghost block');
  add.innerHTML = ICONS.plus + ' Add accessory';
  add.onclick = () => {
    session.accessories.push({ name: '', sets: [{ weight: null, reps: null, done: false }] });
    save();
    render();
  };
  card.appendChild(add);
  return card;
}

/** Free-form set rows for work with no prescribed progression. */
function freeSets(holder, week, dayIndex, kind) {
  const box = el('div', 'sets');
  box.style.padding = '0';
  holder.sets.forEach((s, i) => {
    const row = el('div', 'setrow');
    if (s.done) row.classList.add('is-done');
    const no = el('div', 'setno', String(i + 1));
    row.appendChild(no);

    const wField = el('div', 'field');
    const wInput = el('input');
    wInput.type = 'number';
    wInput.step = '0.5';
    wInput.inputMode = 'decimal';
    wInput.placeholder = s.prevWeight != null ? String(s.prevWeight) : '—';
    wInput.value = s.weight ?? '';
    wInput.onchange = () => { s.weight = wInput.value === '' ? null : Number(wInput.value); save(); };
    wField.appendChild(wInput);
    wField.appendChild(el('label', null, state.profile.units));
    row.appendChild(wField);

    const rField = el('div', 'field');
    const rInput = el('input');
    rInput.type = 'number';
    rInput.inputMode = 'numeric';
    rInput.placeholder = s.prevReps != null ? String(s.prevReps) : 'reps';
    rInput.value = s.reps ?? '';
    rInput.onchange = () => { s.reps = rInput.value === '' ? null : Number(rInput.value); save(); };
    rField.appendChild(rInput);
    rField.appendChild(el('label', null, 'reps'));
    row.appendChild(rField);

    const tick = el('button', 'tick');
    tick.innerHTML = ICONS.check;
    tick.onclick = () => {
      primeAudio();
      s.done = !s.done;
      if (s.done) {
        startRest({ exerciseKind: 'accessory', setKind: 'normal', liftName: holder.name || 'Accessory', setNo: i + 1 });
      }
      save();
      render();
    };
    row.appendChild(tick);
    box.appendChild(row);
  });

  const add = el('button', 'addset', '+ Add set');
  add.onclick = () => {
    const last = holder.sets[holder.sets.length - 1];
    holder.sets.push({
      weight: null, reps: null, done: false,
      prevWeight: last?.weight ?? last?.prevWeight ?? null,
      prevReps: last?.reps ?? last?.prevReps ?? null
    });
    save();
    render();
  };
  box.appendChild(add);
  return box;
}

/** Pull the same exercise's numbers forward from the most recent session. */
function carryForward(week, dayIndex, slot, name, fallbackSets) {
  for (let w = week; w >= 1; w--) {
    for (let d = days().length - 1; d >= 0; d--) {
      if (w === week && d >= dayIndex) continue;
      const session = state.sessions[sessionKey(w, d)];
      const source = slot === 'upperBack'
        ? session?.upperBack
        : session?.accessories?.find((a) => a.name === name);
      if (source?.name === name && source.sets?.length) {
        return source.sets.map((s) => ({
          weight: null, reps: null, done: false,
          prevWeight: s.weight ?? s.prevWeight ?? null,
          prevReps: s.reps ?? s.prevReps ?? null
        }));
      }
    }
  }
  return Array.from({ length: fallbackSets }, () => ({ weight: null, reps: null, done: false }));
}

/* ---------- Session footer ---------------------------------------------- */

function renderSessionFooter(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const card = el('div', 'card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Session'));
  card.appendChild(head);

  const stats = summariseSession(week, dayIndex);
  const grid = el('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px';
  const tile = (label, value) => {
    const t = el('div');
    t.style.cssText = 'background:var(--bg);border:1px solid var(--line-soft);border-radius:10px;padding:9px 10px';
    t.innerHTML = `<div class="eyebrow">${label}</div><div class="num" style="font-size:1.15rem;font-weight:700">${value}</div>`;
    return t;
  };
  grid.appendChild(tile('Sets', stats.setsDone));
  grid.appendChild(tile('Volume', `${Math.round(stats.volume)}`));
  grid.appendChild(tile('Time', stats.duration));
  card.appendChild(grid);

  const notes = el('textarea', 'text-input');
  notes.placeholder = 'Session notes';
  notes.value = session.notes || '';
  notes.onchange = () => { session.notes = notes.value; save(); };
  card.appendChild(notes);

  const row = el('div', 'btn-row');
  row.style.marginTop = '10px';
  const finish = el('button', 'btn primary', session.finishedAt ? 'Session finished ✓' : 'Finish session');
  finish.onclick = () => {
    session.finishedAt = session.finishedAt ? null : Date.now();
    if (session.finishedAt) {
      captureSessionHr(week, dayIndex);
      stopRest();
    }
    save();
    render();
  };
  row.appendChild(finish);
  card.appendChild(row);
  return card;
}

function summariseSession(week, dayIndex) {
  const session = state.sessions[sessionKey(week, dayIndex)];
  let setsDone = 0;
  let volume = 0;
  let first = null;
  let last = null;
  const walk = (sets) => {
    for (const s of sets || []) {
      if (!s.done) continue;
      setsDone++;
      volume += (Number(s.weight) || 0) * (Number(s.reps) || 0);
      if (s.at) {
        if (!first || s.at < first) first = s.at;
        if (!last || s.at > last) last = s.at;
      }
    }
  };
  if (session) {
    for (const entry of Object.values(session.lifts || {})) walk(entry.sets);
    walk(session.upperBack?.sets);
    for (const acc of session.accessories || []) walk(acc.sets);
    if (session.startedAt && (!first || session.startedAt < first)) first = session.startedAt;
    if (session.finishedAt) last = session.finishedAt;
  }
  const minutes = first && last ? Math.round((last - first) / 60000) : 0;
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
  topbar(root, 'Program', '21 weeks · 3 blocks · SBS Hypertrophy');
  weekStrip(root);

  const info = el('div', 'notice info');
  info.innerHTML = '<b>How this progresses.</b> Intensity climbs 2.5 points a week in three-week waves, '
    + 'and each block starts 2.5 points above the last. Weeks 7, 14 and 21 are deloads at 60%. '
    + 'Your training max moves only on the final set of each lift.';
  root.appendChild(info);

  days().forEach((day, i) => {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('h2', null, `${day.name} · ${state.config.schedule[i] || ''}`));
    if (isDayComplete(week, i)) head.appendChild(el('span', 'pill main', 'Done'));
    card.appendChild(head);

    for (const liftId of day.lifts) {
      const plan = liftPlan(liftId, week);
      const row = el('div', 'histrow');
      const nm = el('div', 'nm');
      nm.innerHTML = `${esc(plan.liftName)}<div class="tiny faint">${Math.round(plan.intensity * 1000) / 10}% of TM</div>`;
      row.appendChild(nm);
      const scheme = el('div', 'num small muted');
      const normalCount = plan.deload ? plan.sets.length : plan.sets.length - 1;
      scheme.textContent = plan.deload
        ? `${normalCount}×${plan.normalReps}`
        : `${normalCount}×${plan.normalReps} + ${plan.effectiveRepOut}+`;
      row.appendChild(scheme);
      row.appendChild(el('div', 'num small', fmtWeight(plan.weight)));
      card.appendChild(row);
    }
    root.appendChild(card);
  });

  // Adjustment reference
  const ref = el('div', 'card');
  ref.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Training max response'));
  for (const row of E.TM_ADJUSTMENTS) {
    const r = el('div', 'histrow');
    r.appendChild(el('div', 'nm small', row.label));
    const pct = el('div', `delta ${row.factor > 0 ? 'up' : row.factor < 0 ? 'down' : 'flat'}`);
    pct.textContent = `${row.factor > 0 ? '+' : ''}${(row.factor * 100).toFixed(1)}%`;
    r.appendChild(pct);
    r.appendChild(el('div'));
    ref.appendChild(r);
  }
  root.appendChild(ref);
}

/* ---------- Progress ---------------------------------------------------- */

function renderProgress(root) {
  topbar(root, 'Progress', 'Training max by week');

  const anyData = Object.keys(state.sessions).length > 0;
  if (!anyData) {
    const card = el('div', 'card');
    card.appendChild(el('div', 'empty', 'Log a session and your training maxes will start tracking here.'));
    root.appendChild(card);
    return;
  }

  for (const slot of E.ALL_SLOTS) {
    const lift = state.config.lifts[slot.id];
    if (!(Number(lift?.startTm) > 0)) continue;

    const series = [];
    for (let w = 1; w <= E.TOTAL_WEEKS; w++) series.push(trainingMax(slot.id, w));
    const latestWeek = lastLoggedWeek(slot.id);
    const start = series[0];
    // The number that matters is the training max you will lift with next,
    // which is the week after the last one you logged a rep-out set in.
    const currentWeek = Math.min(E.TOTAL_WEEKS, (latestWeek || 0) + 1);
    const now = series[currentWeek - 1];
    const changePct = start ? ((now - start) / start) * 100 : 0;

    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('h2', null, lift.name));
    head.appendChild(el('span', `pill ${E.isMainLift(slot.id) ? 'main' : 'aux'}`, E.isMainLift(slot.id) ? 'Main' : 'Aux'));
    card.appendChild(head);

    const line = el('div');
    line.style.cssText = 'display:flex;align-items:baseline;gap:10px;margin-bottom:6px';
    line.innerHTML = `<span class="num" style="font-size:1.5rem;font-weight:700">${fmtWeight(now)}</span>`
      + `<span class="delta ${changePct > 0.05 ? 'up' : changePct < -0.05 ? 'down' : 'flat'}">`
      + `${changePct >= 0 ? '+' : ''}${changePct.toFixed(1)}%</span>`
      + `<span class="tiny faint">from ${fmtWeight(start)}</span>`;
    card.appendChild(line);

    card.appendChild(sparkline(series.slice(0, Math.max(2, currentWeek))));

    const logged = [];
    for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
      const r = repOutResult(slot.id, w);
      if (r) logged.push({ week: w, ...r });
    }
    for (const r of logged.slice(-5).reverse()) {
      const row = el('div', 'histrow');
      row.appendChild(el('div', 'nm small muted', `Week ${r.week}`));
      row.appendChild(el('div', 'num small', `${r.reps} / ${r.effectiveTarget}`));
      const adj = E.trainingMaxAdjustment(r.reps, r.effectiveTarget);
      const d = el('div', `delta ${adj.factor > 0 ? 'up' : adj.factor < 0 ? 'down' : 'flat'}`);
      d.textContent = `${adj.factor > 0 ? '+' : ''}${(adj.factor * 100).toFixed(1)}%`;
      row.appendChild(d);
      card.appendChild(row);
    }
    root.appendChild(card);
  }
}

function lastLoggedWeek(liftId) {
  for (let w = E.TOTAL_WEEKS; w >= 1; w--) if (repOutResult(liftId, w)) return w;
  return null;
}

function sparkline(values) {
  const w = 320;
  const h = 44;
  const pad = 3;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => {
    const x = pad + (i / Math.max(1, values.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'sparkline');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.innerHTML =
    `<polyline fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" points="${pts.join(' ')}"/>`
    + `<circle cx="${pts[pts.length - 1].split(',')[0]}" cy="${pts[pts.length - 1].split(',')[1]}" r="3" fill="var(--accent)"/>`;
  return svg;
}

/* ---------- Setup ------------------------------------------------------- */

function renderSetup(root) {
  const bar = el('div', 'topbar');
  const h = el('div');
  h.style.flex = '1';
  h.innerHTML = '<span class="sub">Stronger By Science</span>';
  h.prepend(el('h1', null, 'Set up your cycle'));
  bar.appendChild(h);
  root.appendChild(bar);

  const intro = el('div', 'notice info');
  intro.innerHTML = '<b>Enter a training max for each lift you will use.</b> '
    + 'An estimate is fine — the program autoregulates it within a couple of weeks. '
    + 'SBS advises estimating low. Leave a lift blank to drop it from the program.';
  root.appendChild(intro);

  // Basics
  const basics = el('div', 'card');
  basics.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Basics'));
  basics.appendChild(formRow('Training days per week', selectInput(
    Object.keys(E.SPLITS), state.config.frequency,
    (v) => {
      state.config.frequency = v;
      const n = days().length;
      const defaults = { 2: ['Mon', 'Thu'], 3: ['Mon', 'Wed', 'Fri'], 4: ['Mon', 'Tue', 'Thu', 'Fri'], 5: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], 6: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] };
      state.config.schedule = defaults[n] || Array(n).fill('');
      save();
      render();
    }
  ), 'The 3× split matches the agreed Mon / Wed / Fri plan.'));
  basics.appendChild(formRow('Units', selectInput(['kg', 'lb'], state.profile.units, (v) => {
    state.profile.units = v;
    state.profile.rounding = v === 'kg' ? 2.5 : 5;
    state.profile.barWeight = v === 'kg' ? 20 : 45;
    state.profile.plates = v === 'kg' ? [25, 20, 15, 10, 5, 2.5, 1.25] : [45, 35, 25, 10, 5, 2.5];
    save();
    render();
  })));
  basics.appendChild(formRow('Rounding increment', numberInput(state.profile.rounding, 0.25, (v) => {
    state.profile.rounding = v || 2.5;
    save();
  }), 'Smallest weight jump you can actually load.'));
  basics.appendChild(formRow('Sets per exercise', numberInput(state.config.sets, 1, (v) => {
    state.config.sets = Math.max(2, Math.min(8, v || 4));
    save();
    render();
  }), 'SBS default is 4: three normal sets plus one rep out.'));
  root.appendChild(basics);

  // Ramp
  const ramp = el('div', 'card');
  ramp.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Return-to-lifting ramp'));
  const rampNote = el('div', 'tiny faint');
  rampNote.style.marginBottom = '6px';
  rampNote.textContent = 'Caps the final set short of failure for the first four weeks and lowers the rep '
    + 'target to match, so the training max still tracks correctly. The four main lifts keep a 2-rep floor after that.';
  ramp.appendChild(rampNote);
  ramp.appendChild(switchRow('Use the ramp', 'Weeks 1–4 at 4 / 3 / 3 / 2 RIR', state.config.ramp.enabled, (v) => {
    state.config.ramp.enabled = v;
    save();
    render();
  }));
  ramp.appendChild(switchRow('Main lifts never to failure', 'Keeps squat, bench, deadlift and OHP at 2 RIR for good',
    Number(state.config.mainLiftFloorRir) > 0, (v) => {
      state.config.mainLiftFloorRir = v ? 2 : 0;
      save();
      render();
    }));
  root.appendChild(ramp);

  // Lifts
  const liftCard = el('div', 'card');
  liftCard.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Lifts and training maxes'));

  const group = (label, slots) => {
    liftCard.appendChild(el('div', 'eyebrow', label)).style.marginTop = '10px';
    const box = el('div', 'lift-setup');
    box.style.marginTop = '6px';
    for (const slot of slots) {
      const lift = state.config.lifts[slot.id];
      const row = el('div', 'lift-setup-row');
      const nameWrap = el('div');
      nameWrap.innerHTML = `<div class="tiny faint">${slot.slot}</div>`;
      const name = el('input', 'text-input');
      name.value = lift.name;
      name.onchange = () => { lift.name = name.value || slot.defaultName; save(); };
      nameWrap.appendChild(name);
      row.appendChild(nameWrap);

      const tmWrap = el('div');
      tmWrap.innerHTML = `<div class="tiny faint">TM ${state.profile.units}</div>`;
      const tm = el('input', 'text-input');
      tm.type = 'number';
      tm.inputMode = 'decimal';
      tm.style.textAlign = 'right';
      tm.style.fontFamily = 'var(--mono)';
      tm.placeholder = '—';
      tm.value = lift.startTm ?? '';
      tm.onchange = () => {
        lift.startTm = tm.value === '' ? null : Number(tm.value);
        invalidateTm();
        save();
      };
      tmWrap.appendChild(tm);
      row.appendChild(tmWrap);
      box.appendChild(row);
    }
    liftCard.appendChild(box);
  };
  group('Main lifts — higher intensity', E.MAIN_SLOTS);
  group('Auxiliaries — 5 points lower', E.AUX_SLOTS);

  const estBtn = el('button', 'btn ghost block');
  estBtn.style.marginTop = '12px';
  estBtn.textContent = 'Estimate a max from a set I have done';
  estBtn.onclick = openEstimator;
  liftCard.appendChild(estBtn);
  root.appendChild(liftCard);

  const go = el('button', 'btn primary block');
  go.textContent = 'Start week 1';
  go.onclick = () => {
    if (!isConfigured()) {
      alertSheet('Enter at least one training max', 'Add a number to any lift above and it will appear in your program.');
      return;
    }
    state.cycle.startedOn = state.cycle.startedOn || new Date().toISOString().slice(0, 10);
    save();
    view = 'today';
    render();
  };
  root.appendChild(go);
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

function numberInput(value, step, onChange) {
  const i = el('input');
  i.type = 'number';
  i.step = String(step);
  i.inputMode = 'decimal';
  i.value = value ?? '';
  i.onchange = () => onChange(Number(i.value));
  return i;
}

function selectInput(options, value, onChange) {
  const s = el('select');
  for (const o of options) {
    const opt = el('option', null, o);
    opt.value = o;
    if (o === value) opt.selected = true;
    s.appendChild(opt);
  }
  s.onchange = () => onChange(s.value);
  return s;
}

function switchRow(label, hint, checked, onChange) {
  const row = el('div', 'switchrow');
  const lbl = el('div', 'lbl');
  lbl.textContent = label;
  if (hint) lbl.appendChild(el('span', null, hint));
  row.appendChild(lbl);
  const sw = el('button', 'switch');
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(!!checked));
  sw.setAttribute('aria-label', label);
  sw.onclick = () => onChange(!checked);
  row.appendChild(sw);
  return row;
}

/* ---------- Settings ---------------------------------------------------- */

function renderSettings(root) {
  topbar(root, 'Settings', 'Cycle, strap and cues');

  const cycle = el('div', 'card');
  cycle.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Cycle'));
  cycle.appendChild(formRow('Current week', numberInput(state.cycle.currentWeek, 1, (v) => {
    state.cycle.currentWeek = Math.max(1, Math.min(E.TOTAL_WEEKS, v || 1));
    viewWeek = null;
    save();
    render();
  })));
  cycle.appendChild(formRow('Training days per week', selectInput(
    Object.keys(E.SPLITS), state.config.frequency, (v) => { state.config.frequency = v; save(); render(); }
  )));
  cycle.appendChild(formRow('Sets per exercise', numberInput(state.config.sets, 1, (v) => {
    state.config.sets = Math.max(2, Math.min(8, v || 4));
    save();
    render();
  })));
  cycle.appendChild(formRow('Single @8 percentage', numberInput(
    Math.round(state.config.singleAt8Pct * 100), 1, (v) => {
      state.config.singleAt8Pct = Math.min(100, Math.max(70, v || 90)) / 100;
      invalidateTm();
      save();
    }
  ), 'A single at RPE 8 is about 90% of a true 1RM.'));
  root.appendChild(cycle);

  const ramp = el('div', 'card');
  ramp.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Proximity to failure'));
  ramp.appendChild(switchRow('Return-to-lifting ramp', 'Weeks 1–4 capped at 4 / 3 / 3 / 2 RIR',
    state.config.ramp.enabled, (v) => { state.config.ramp.enabled = v; save(); render(); }));
  ramp.appendChild(switchRow('Main lifts never to failure', 'Squat, bench, deadlift and OHP stay at 2 RIR',
    Number(state.config.mainLiftFloorRir) > 0, (v) => {
      state.config.mainLiftFloorRir = v ? 2 : 0;
      save();
      render();
    }));
  const rampNote = el('div', 'tiny faint');
  rampNote.style.marginTop = '8px';
  rampNote.textContent = 'With a cap on, the rep target drops by the same number of reps, so hitting it keeps '
    + 'your training max flat rather than pushing it down.';
  ramp.appendChild(rampNote);
  root.appendChild(ramp);

  const gear = el('div', 'card');
  gear.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Bar and plates'));
  gear.appendChild(formRow('Bar weight', numberInput(state.profile.barWeight, 0.5, (v) => {
    state.profile.barWeight = v || 20;
    save();
  })));
  const plates = el('input', 'text-input');
  plates.value = state.profile.plates.join(', ');
  plates.onchange = () => {
    const parsed = plates.value.split(',').map((p) => Number(p.trim())).filter((p) => p > 0);
    if (parsed.length) state.profile.plates = parsed.sort((a, b) => b - a);
    save();
    render();
  };
  gear.appendChild(formRow('Plate pairs available', plates));
  root.appendChild(gear);

  const strap = el('div', 'card');
  strap.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Heart rate'));
  strap.appendChild(formRow('Resting heart rate', numberInput(state.profile.hrRest, 1, (v) => {
    state.profile.hrRest = v || 60;
    save();
  }), 'Used as the floor when working out how far you have recovered.'));
  strap.appendChild(formRow('Max heart rate', numberInput(state.profile.hrMax, 1, (v) => {
    state.profile.hrMax = v || 188;
    save();
  })));
  const strapBtn = el('button', 'btn ghost block');
  strapBtn.style.marginTop = '10px';
  strapBtn.textContent = hr.connected ? `Connected: ${hr.name || 'strap'}` : 'Connect heart-rate strap';
  strapBtn.onclick = openHrSheet;
  strap.appendChild(strapBtn);
  root.appendChild(strap);

  const cues = el('div', 'card');
  cues.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Rest cues'));
  cues.appendChild(switchRow('Beep when rest is up', null, state.profile.audioCue, (v) => {
    state.profile.audioCue = v;
    if (v) primeAudio();
    save();
    render();
  }));
  cues.appendChild(switchRow('Vibrate when rest is up', 'Android only — iOS does not expose vibration to web pages',
    state.profile.vibrateCue, (v) => { state.profile.vibrateCue = v; save(); render(); }));
  cues.appendChild(switchRow('Keep screen awake while resting', null, state.profile.keepAwake, (v) => {
    state.profile.keepAwake = v;
    save();
    render();
  }));
  root.appendChild(cues);

  root.appendChild(renderSyncCard());

  const data = el('div', 'card');
  data.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'Data'));
  const dataNote = el('div', 'tiny faint');
  dataNote.style.marginBottom = '10px';
  dataNote.textContent = store.serverUrl
    ? 'Your server holds the master copy. This device keeps an offline cache. '
      + 'An export is still worth taking now and then.'
    : 'No server set, so this device is the only copy. Export regularly, or set a '
      + 'server above so the data lives somewhere that gets backed up.';
  data.appendChild(dataNote);
  const row = el('div', 'btn-row');
  const copy = el('button', 'btn ghost', 'Copy export');
  copy.onclick = async () => {
    const text = JSON.stringify(store.exportAll());
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied ✓';
      setTimeout(() => { copy.textContent = 'Copy export'; }, 1600);
    } catch {
      openTextSheet('Your data', text);
    }
  };
  row.appendChild(copy);
  const paste = el('button', 'btn ghost', 'Restore');
  paste.onclick = openRestoreSheet;
  row.appendChild(paste);
  data.appendChild(row);

  const reset = el('button', 'btn danger block');
  reset.style.marginTop = '8px';
  reset.textContent = 'Reset this device';
  reset.onclick = () => {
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
        view = 'today';
        render();
        store.sync().then(afterRemoteChange).catch(() => {});
      }
    );
  };
  data.appendChild(reset);
  root.appendChild(data);

  const about = el('div', 'card');
  about.appendChild(el('div', 'card-head')).appendChild(el('h2', null, 'About'));
  const aboutText = el('div', 'small muted');
  aboutText.innerHTML = 'The programming here is the <b>SBS Hypertrophy Template</b> by Greg Nuckols '
    + '(Stronger By Science). Intensities, rep targets, set counts and the training-max response table are '
    + 'taken from that spreadsheet. This app is a logger for it, not a replacement for the original.';
  about.appendChild(aboutText);
  root.appendChild(about);
}

/* ---------- Sync -------------------------------------------------------- */

function syncSummary() {
  const s = store.status();
  if (!s.configured) return { text: 'Local only', cls: 'warn' };
  if (s.syncing) return { text: 'Syncing…', cls: '' };
  if (!s.online) return { text: s.pending ? `Offline · ${s.pending}` : 'Offline', cls: 'warn' };
  if (s.needsSignIn) return { text: 'Sign in', cls: 'warn' };
  if (s.error) return { text: 'Sync failed', cls: 'warn' };
  if (s.pending) return { text: `${s.pending} pending`, cls: 'repout' };
  return { text: 'Synced', cls: 'main' };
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
function afterRemoteChange() {
  state = seedLifts(store.toState(defaultState()));
  invalidateTm();
  render();
}

function renderSyncCard() {
  const card = el('div', 'card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Sync'));
  const sum = syncSummary();
  head.appendChild(el('span', `pill ${sum.cls}`, sum.text));
  card.appendChild(head);

  const note = el('div', 'tiny faint');
  note.style.marginBottom = '8px';
  note.textContent = 'Your server holds the master copy so the phone and the desktop agree. '
    + 'Everything is written on this device first, so logging works with no signal and syncs after.';
  card.appendChild(note);

  const input = el('input', 'text-input');
  const here = location.protocol.startsWith('http') ? location.origin : '';
  input.placeholder = here || 'https://sbs.example.com';
  input.value = store.serverUrl || '';
  input.inputMode = 'url';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  const addrRow = formRow('Server address', input);
  addrRow.classList.add('wide');
  card.appendChild(addrRow);

  // The app is served by the sync server, so its own address is almost always
  // the right one. Anything else (an old LAN address, plain http) gets blocked
  // by the browser and only shows up as "Load failed".
  if (here && store.serverUrl !== here) {
    const warn = el('div', 'tiny');
    warn.style.cssText = 'color:var(--warn);margin-top:6px';
    warn.textContent = store.serverUrl
      ? `This differs from the address the app is open on (${here}).`
      : `The app is open on ${here}.`;
    card.appendChild(warn);
    const use = el('button', 'btn ghost', 'Use this address');
    use.style.marginTop = '6px';
    use.onclick = async () => {
      input.value = here;
      await store.setServerUrl(here);
      await store.sync();
      afterRemoteChange();
    };
    card.appendChild(use);
  }

  const result = el('div', 'tiny faint');
  result.style.margin = '6px 0 2px';
  const s = store.status();
  if (s.error) {
    result.style.color = 'var(--warn)';
    result.textContent = s.error;
  } else if (s.configured) {
    result.textContent = `Last synced ${relativeTime(s.lastSyncAt)}`
      + (s.pending ? ` · ${s.pending} change${s.pending === 1 ? '' : 's'} waiting` : '');
  } else {
    result.textContent = 'Not set. This device is the only copy of your data.';
  }
  card.appendChild(result);

  const row = el('div', 'btn-row');
  row.style.marginTop = '10px';

  const test = el('button', 'btn ghost', 'Test');
  test.onclick = async () => {
    test.disabled = true;
    test.textContent = 'Testing…';
    try {
      const health = await store.testServer(input.value);
      test.textContent = `OK · ${health.docs} docs`;
    } catch (err) {
      test.textContent = 'Failed';
      result.style.color = 'var(--warn)';
      result.textContent = err.message;
    } finally {
      setTimeout(() => { test.disabled = false; test.textContent = 'Test'; }, 2200);
    }
  };
  row.appendChild(test);

  const saveBtn = el('button', 'btn primary', 'Save and sync');
  saveBtn.onclick = async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Syncing…';
    await store.setServerUrl(input.value);
    await store.sync();
    afterRemoteChange();
  };
  row.appendChild(saveBtn);
  if (s.needsSignIn) {
    const signInBtn = el('button', 'btn primary', 'Sign in');
    signInBtn.onclick = signIn;
    row.appendChild(signInBtn);
  }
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
      ? 'Rest suggestions get sharper with the H10 connected.'
      : availability.reason);
    bar.appendChild(text);
  }

  const btn = el('button', 'btn ghost');
  btn.style.cssText = 'min-height:38px;padding:0 12px;font-size:0.82rem;flex:0 0 auto';
  btn.textContent = hr.connected ? 'Manage' : 'Connect';
  btn.onclick = openHrSheet;
  bar.appendChild(btn);
}

/* ---------- Rest bar ---------------------------------------------------- */

function renderRestBar(verdict) {
  const bar = $('#restbar');
  if (!rest.active) {
    bar.classList.remove('open');
    return;
  }
  bar.classList.add('open');
  const v = verdict || restVerdict();
  const elapsed = restElapsed();
  const remaining = Math.max(0, v.targetSec - elapsed);

  const clock = $('#rest-clock');
  clock.textContent = v.ready ? 'GO' : H.formatSec(Math.ceil(remaining));
  clock.classList.toggle('ready', !!v.ready);

  $('#rest-label').textContent = rest.context
    ? `Rest · ${rest.context.liftName} set ${rest.context.setNo}`
    : 'Rest';
  $('#rest-reason').textContent = v.reason;

  const pct = v.ready ? 100 : Math.min(100, (elapsed / Math.max(1, v.targetSec)) * 100);
  $('#rest-fill').style.width = `${pct}%`;
  $('#rest-progress').classList.toggle('ready', !!v.ready);

  $('#rest-mode').textContent = v.mode === 'hr' && v.resumeAt ? `HR → ${v.resumeAt}` : 'Timer';
}

function wireRestBar() {
  $('#rest-minus').onclick = () => {
    rest.manualTarget = Math.max(15, (rest.manualTarget || restVerdict().targetSec) - 15);
    rest.announced = false;
    renderRestBar();
  };
  $('#rest-plus').onclick = () => {
    rest.manualTarget = (rest.manualTarget || restVerdict().targetSec) + 15;
    rest.announced = false;
    renderRestBar();
  };
  $('#rest-skip').onclick = () => stopRest();
}

/* ==========================================================================
   Sheets
   ========================================================================== */

function openSheet(title, build) {
  const sheet = $('#sheet');
  const panel = $('#sheet-panel');
  panel.innerHTML = '';
  const head = el('div', 'sheet-head');
  head.appendChild(el('h2', null, title));
  const close = el('button', 'icon-btn');
  close.innerHTML = ICONS.close;
  close.setAttribute('aria-label', 'Close');
  close.onclick = closeSheet;
  head.appendChild(close);
  panel.appendChild(head);
  build(panel);
  sheet.classList.add('open');
}
function closeSheet() { $('#sheet').classList.remove('open'); }

function alertSheet(title, message) {
  openSheet(title, (panel) => {
    panel.appendChild(el('div', 'small muted', message));
    const ok = el('button', 'btn primary block', 'OK');
    ok.style.marginTop = '14px';
    ok.onclick = closeSheet;
    panel.appendChild(ok);
  });
}

function openConfirmSheet(title, message, onConfirm) {
  openSheet(title, (panel) => {
    panel.appendChild(el('div', 'small muted', message));
    const row = el('div', 'btn-row');
    row.style.marginTop = '14px';
    const cancel = el('button', 'btn ghost', 'Cancel');
    cancel.onclick = closeSheet;
    row.appendChild(cancel);
    const go = el('button', 'btn danger', 'Confirm');
    go.onclick = () => { closeSheet(); onConfirm(); };
    row.appendChild(go);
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
    panel.appendChild(el('div', 'tiny faint', 'Tap to select all, then copy.')).style.marginTop = '8px';
  });
}

function openRestoreSheet() {
  openSheet('Restore data', (panel) => {
    panel.appendChild(el('div', 'small muted', 'Paste data you copied out earlier. This replaces everything currently stored.'));
    const ta = el('textarea', 'text-input');
    ta.style.cssText = 'min-height:180px;margin-top:10px';
    ta.placeholder = '{ ... }';
    panel.appendChild(ta);
    const go = el('button', 'btn primary block', 'Restore');
    go.style.marginTop = '12px';
    go.onclick = async () => {
      try {
        const parsed = JSON.parse(ta.value);
        if (!parsed || typeof parsed !== 'object') throw new Error('Not an object');
        // Accept an export from this version, or the old single-blob format.
        const payload = parsed.docs
          ? parsed
          : { docs: window.SBSStore.stateToDocs({ ...defaultState(), ...parsed }) };
        await store.importAll(payload);
        afterRemoteChange();
        closeSheet();
        store.sync().then(afterRemoteChange).catch(() => {});
      } catch (err) {
        alertSheet('Could not restore', 'That does not look like data from this app. Nothing was changed.');
      }
    };
    panel.appendChild(go);
  });
}

function openPlateSheet(weight, liftName) {
  openSheet(`Plates · ${liftName}`, (panel) => {
    const result = E.platesFor(weight, state.profile.barWeight, state.profile.plates);
    panel.appendChild(el('div', 'eyebrow', `${fmtWeight(weight)} total · ${fmtWeight(state.profile.barWeight)} bar`));
    const per = el('div', 'small muted');
    per.style.margin = '6px 0 10px';
    per.textContent = 'Per side:';
    panel.appendChild(per);
    const box = el('div', 'plates');
    if (!result.plates.length) {
      box.appendChild(el('div', 'small faint', 'Bar only.'));
    }
    for (const p of result.plates) box.appendChild(el('span', 'plate', String(p)));
    panel.appendChild(box);
    if (!result.ok) {
      const warn = el('div', 'notice warn');
      warn.style.marginTop = '12px';
      warn.textContent = `${result.leftover} ${state.profile.units} per side cannot be made with your plates. `
        + 'Round to the nearest loadable weight.';
      panel.appendChild(warn);
    }
  });
}

function openSingleSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  openSheet('Heavy single at RPE 8', (panel) => {
    panel.appendChild(el('div', 'small muted',
      'Optional. Work up to a single leaving about 2 reps in reserve, enter it here, and this week\'s '
      + 'training max and working weights update to match how you are actually moving today.'));
    const input = el('input', 'text-input');
    input.type = 'number';
    input.inputMode = 'decimal';
    input.style.cssText = 'margin-top:12px;text-align:right;font-family:var(--mono)';
    input.placeholder = `Single in ${state.profile.units}`;
    input.value = entry.single8 ?? '';
    panel.appendChild(input);

    const preview = el('div', 'small faint');
    preview.style.marginTop = '8px';
    const updatePreview = () => {
      const v = Number(input.value);
      preview.textContent = v > 0
        ? `New training max: ${fmtWeight(E.trainingMaxFromSingleAt8(v, state.config.singleAt8Pct))}`
        : 'Leave blank to use your running training max.';
    };
    input.oninput = updatePreview;
    updatePreview();
    panel.appendChild(preview);

    const row = el('div', 'btn-row');
    row.style.marginTop = '14px';
    const clear = el('button', 'btn ghost', 'Clear');
    clear.onclick = () => {
      entry.single8 = null;
      invalidateTm();
      save();
      closeSheet();
      render();
    };
    row.appendChild(clear);
    const apply = el('button', 'btn primary', 'Apply');
    apply.onclick = () => {
      const v = Number(input.value);
      entry.single8 = v > 0 ? v : null;
      invalidateTm();
      save();
      closeSheet();
      render();
    };
    row.appendChild(apply);
    panel.appendChild(row);
  });
}

function openNoteSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  openSheet(`Note · ${state.config.lifts[liftId].name}`, (panel) => {
    const ta = el('textarea', 'text-input');
    ta.style.minHeight = '120px';
    ta.value = entry.notes || '';
    ta.placeholder = 'Cues, niggles, bar speed, anything worth remembering.';
    panel.appendChild(ta);
    const go = el('button', 'btn primary block', 'Save');
    go.style.marginTop = '12px';
    go.onclick = () => { entry.notes = ta.value; save(); closeSheet(); render(); };
    panel.appendChild(go);
  });
}

function openEstimator() {
  openSheet('Estimate a max', (panel) => {
    panel.appendChild(el('div', 'small muted',
      'Enter a set you have actually done. This uses the Epley estimate; SBS advises rounding down.'));
    const wrap = el('div');
    wrap.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px';
    const w = el('input', 'text-input');
    w.type = 'number';
    w.placeholder = `Weight ${state.profile.units}`;
    w.style.textAlign = 'right';
    const r = el('input', 'text-input');
    r.type = 'number';
    r.placeholder = 'Reps';
    r.style.textAlign = 'right';
    wrap.appendChild(w);
    wrap.appendChild(r);
    panel.appendChild(wrap);
    const out = el('div', 'notice info');
    out.style.marginTop = '12px';
    out.textContent = 'Fill both fields.';
    panel.appendChild(out);
    const recalc = () => {
      const est = E.estimateOneRepMax(Number(w.value), Number(r.value));
      out.innerHTML = est
        ? `Estimated 1RM <b>${fmtWeight(E.mround(est, state.profile.rounding))}</b><br>`
          + `Conservative starting TM <b>${fmtWeight(E.mround(est * 0.9, state.profile.rounding))}</b>`
        : 'Fill both fields.';
    };
    w.oninput = recalc;
    r.oninput = recalc;
  });
}

function openHrSheet() {
  const availability = H.bluetoothAvailability();
  openSheet('Heart-rate strap', (panel) => {
    if (!availability.usable) {
      const warn = el('div', 'notice warn');
      warn.innerHTML = `<b>No Bluetooth in this browser.</b><br>${availability.reason}`;
      panel.appendChild(warn);
      if (availability.iOSish) {
        const how = el('div', 'small muted');
        how.innerHTML = 'To use the Polar H10 on your iPhone, open this same page in <b>Bluefy</b> '
          + '(free on the App Store), which adds Web Bluetooth to iOS. Everything else — logging, '
          + 'rest timers, progress — works normally in Safari.';
        panel.appendChild(how);

        const pods = el('div', 'small muted');
        pods.style.marginTop = '10px';
        pods.innerHTML = '<b>AirPods Pro 3 and Apple Watch cannot feed this app.</b> '
          + 'The AirPods do measure heart rate, but it goes into Apple Health, which no web page '
          + 'can read. Run the Fitness app alongside if you want to watch it — the chest strap is '
          + 'the only source this app can read directly.';
        panel.appendChild(pods);
      }
      const manual = el('div');
      manual.style.marginTop = '14px';
      manual.appendChild(el('div', 'eyebrow', 'Without a strap'));
      manual.appendChild(el('div', 'small muted', 'Rest falls back to fixed targets.'));
      // Read the real policy rather than restating it, so the two cannot drift.
      for (const [key, label] of [['repout', 'After a rep-out set'], ['mainCompound', 'Main lifts'], ['auxiliary', 'Auxiliaries'], ['accessory', 'Accessories']]) {
        const row = el('div', 'histrow');
        row.appendChild(el('div', 'nm small', label));
        row.appendChild(el('div'));
        row.appendChild(el('div', 'num small muted', H.formatSec(H.REST_POLICY[key].defaultSec)));
        manual.appendChild(row);
      }
      panel.appendChild(manual);
      return;
    }

    if (!hr.connected) {
      panel.appendChild(el('div', 'small muted',
        'Wet the electrodes, put the strap on, then connect. Rest suggestions will wait for your heart '
        + 'rate to come back down instead of counting a fixed clock.'));
      if (hr.error) {
        const e = el('div', 'notice warn');
        e.style.marginTop = '10px';
        e.textContent = hr.error;
        panel.appendChild(e);
      }
      const go = el('button', 'btn primary block', 'Connect strap');
      go.style.marginTop = '14px';
      go.onclick = async () => { await connectStrap(); closeSheet(); render(); };
      panel.appendChild(go);
      return;
    }

    const status = el('div', 'notice info');
    status.innerHTML = `<b>${esc(hr.name || 'Strap')} connected.</b>`
      + (hr.battery != null ? ` Battery ${hr.battery}%.` : '')
      + (hr.bpm ? ` Currently ${hr.bpm} bpm.` : '');
    panel.appendChild(status);

    panel.appendChild(el('div', 'eyebrow', 'Rest thresholds in use')).style.marginTop = '12px';
    for (const [key, label] of [['repout', 'After a rep-out set'], ['mainCompound', 'Main lifts'], ['auxiliary', 'Auxiliaries'], ['accessory', 'Accessories']]) {
      const p = H.REST_POLICY[key];
      const row = el('div', 'histrow');
      row.appendChild(el('div', 'nm small', label));
      row.appendChild(el('div', 'num tiny faint', `${Math.round((1 - p.recoverTo) * 100)}% recovered`));
      row.appendChild(el('div', 'num small muted', `${H.formatSec(p.minSec)}–${H.formatSec(p.maxSec)}`));
      panel.appendChild(row);
    }

    const readyBtn = el('button', 'btn ghost block');
    readyBtn.style.marginTop = '14px';
    readyBtn.textContent = hr.readiness ? `Re-measure readiness (RMSSD ${hr.readiness.rmssd} ms)` : 'Measure readiness (60s still)';
    readyBtn.onclick = async () => {
      readyBtn.disabled = true;
      try {
        await measureReadiness((i, total) => { readyBtn.textContent = `Stay still… ${total - i}s`; });
        readyBtn.textContent = `RMSSD ${hr.readiness.rmssd} ms`;
        renderHrBar();
      } catch (err) {
        readyBtn.textContent = 'Measure readiness (60s still)';
        alertSheet('Readiness', err.message);
      } finally {
        readyBtn.disabled = false;
      }
    };
    panel.appendChild(readyBtn);

    const dis = el('button', 'btn danger block', 'Disconnect');
    dis.style.marginTop = '8px';
    dis.onclick = async () => { await monitor.disconnect(); closeSheet(); render(); };
    panel.appendChild(dis);
  });
}

/* ==========================================================================
   Helpers
   ========================================================================== */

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

  wireRestBar();
  $('#sheet').addEventListener('click', (ev) => {
    if (ev.target.id === 'sheet') closeSheet();
  });
  document.addEventListener('pointerdown', primeAudio, { once: true });

  // Load before the first render: everything downstream reads `state`
  // synchronously. A failure here must not leave a blank screen, so fall back
  // to an empty state and let the user carry on.
  // Back from the SSO login (see signIn): tidy the address.
  if (new URLSearchParams(location.search).has('signin')) {
    history.replaceState(null, '', location.pathname);
  }

  try {
    state = seedLifts(await store.init(defaultState()));
  } catch (err) {
    console.error('Could not open local storage, running in memory only.', err);
  }

  render();

  // Rest timing is wall-clock based, so returning to the tab recovers cleanly.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (rest.active) renderRestBar();
    store.sync().then((s) => { if (s) renderSyncIndicator(); }).catch(() => {});
  });

  // Catch up the moment the network comes back - the walk out of the gym.
  window.addEventListener('online', () => store.sync().then(afterRemoteChange).catch(() => {}));
  window.addEventListener('offline', renderSyncIndicator);

  store.onChange((type) => {
    if (type === 'remote') afterRemoteChange();
    else renderSyncIndicator();
  });

  // First sync, then a slow poll so a desktop left open picks up phone edits.
  store.sync().then(afterRemoteChange).catch(() => {});
  setInterval(() => store.sync().catch(() => {}), 60_000);

  // Service workers are unavailable inside the Claude artifact frame; this is
  // intentionally best-effort so the same files work in both places.
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

/** Update just the sync pill, so a background sync does not redraw the page
 *  under someone's thumb mid-set. */
function renderSyncIndicator() {
  const pill = $('.topbar .pill');
  if (!pill) return;
  const sum = syncSummary();
  pill.className = `pill ${sum.cls}`;
  pill.style.cssText = 'cursor:pointer;height:34px;flex:0 0 auto';
  pill.textContent = sum.text;
  pill.setAttribute('aria-label', `Sync: ${sum.text}`);
}

document.addEventListener('DOMContentLoaded', boot);
