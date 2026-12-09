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

/** Set count for one lift in one session. The sets dropdown on the workout
 *  screen stores an override on that session's entry, so changing today's
 *  count never moves the rep-out set of weeks already logged. */
function setCountFor(liftId, week) {
  const entry = state.sessions[sessionKey(week, dayIndexFor(liftId))]?.lifts?.[liftId];
  const n = Number(entry?.setCount);
  return n >= 1 ? n : setsFor(liftId);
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
  const count = setCountFor(liftId, week);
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
    sets: setCountFor(liftId, week),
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
   Phone-first: every number the user logs is a tap target that opens a
   stepper sheet, never a text field, so the keyboard stays away while lifting
   and a fat-fingered value cannot slip in. Ticking a set logs the plan as-is.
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
const btn = (cls, text, onClick) => {
  const b = el('button', cls, text);
  b.type = 'button';
  if (onClick) b.onclick = onClick;
  return b;
};

const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6.5 7v10M17.5 7v10M3.5 9.5v5M20.5 9.5v5M6.5 12h11"/></svg>',
  program: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="3"/><path d="M8 3v4M16 3v4M4 10h16"/></svg>',
  progress: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19h16M5 15l4.5-4.5 3.5 3 6-6.5"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.3-9A5.2 5.2 0 0 1 12 6.1 5.2 5.2 0 0 1 21.3 12c-1.8 4.4-9.3 9-9.3 9Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>'
};

const chevron = (label) => `${esc(label)}<span class="chev">${ICONS.chevron}</span>`;

function render() {
  invalidateTm();
  const root = $('#app');
  root.innerHTML = '';

  // Setup stays up until "Start week 1", so setting the first max does not
  // whisk the screen away mid-entry.
  if (!isConfigured() || !state.cycle.startedOn) {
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
    ['today', 'Workout', ICONS.today],
    ['program', 'Program', ICONS.program],
    ['progress', 'Progress', ICONS.progress],
    ['settings', 'Settings', ICONS.settings]
  ];
  for (const [id, label, icon] of items) {
    const b = btn(null, null, () => { view = id; primeAudio(); render(); window.scrollTo(0, 0); });
    b.innerHTML = icon + `<span>${label}</span>`;
    b.setAttribute('aria-current', view === id ? 'page' : 'false');
    nav.appendChild(b);
  }
}

/* ---------- Header ------------------------------------------------------- */

function currentWeek() {
  return viewWeek || Number(state.cycle.currentWeek) || 1;
}

function weekLabel(w) {
  const block = Math.floor((w - 1) / E.BLOCK_WEEKS) + 1;
  return E.isDeloadWeek(w) ? `Block ${block} · Deload` : `Block ${block}`;
}

/** Top row: week picker, sync state, strap; then the screen's big title. */
function header(root, { title, sub, weekPicker }) {
  const bar = el('div', 'topbar');
  if (weekPicker) {
    const w = currentWeek();
    const wk = btn('chip-btn', null, openWeekPicker);
    wk.innerHTML = chevron(`Week ${w}`);
    wk.setAttribute('aria-label', `Week ${w}, change week`);
    bar.appendChild(wk);
    bar.appendChild(el('span', 'topbar-note', weekLabel(w) + rampNote(w)));
  }
  bar.appendChild(el('span', 'spacer'));

  // Sync state is worth seeing without going looking for it: a session logged
  // with no signal should visibly still be waiting to go up.
  const sum = syncSummary();
  const syncPill = btn(`sync-pill ${sum.cls}`, null, () => {
    if (store.status().needsSignIn) { signIn(); return; }
    if (store.status().configured) store.sync().then(afterRemoteChange).catch(() => {});
    view = 'settings';
    render();
  });
  syncPill.innerHTML = `<i></i>${esc(sum.text)}`;
  syncPill.setAttribute('aria-label', `Sync: ${sum.text}`);
  bar.appendChild(syncPill);

  const hrBtn = btn('round-btn', null, openHrSheet);
  hrBtn.innerHTML = ICONS.heart;
  if (hr.connected) hrBtn.classList.add('hr-on');
  hrBtn.setAttribute('aria-label', 'Heart-rate strap');
  bar.appendChild(hrBtn);
  root.appendChild(bar);

  const head = el('div', 'page-head');
  head.appendChild(el('h1', null, title));
  if (sub) head.appendChild(el('div', 'page-sub', sub));
  root.appendChild(head);
}

function rampNote(w) {
  if (E.isDeloadWeek(w)) return '';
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

function renderToday(root) {
  const week = currentWeek();
  if (activeDay >= days().length) activeDay = 0;
  const day = days()[activeDay];
  const names = day.lifts.map((id) => state.config.lifts[id]?.name).filter(Boolean);
  header(root, {
    title: day.name,
    sub: [state.config.schedule[activeDay], names.join(', ')].filter(Boolean).join(' · '),
    weekPicker: true
  });

  // Day switcher
  const seg = el('div', 'segmented');
  days().forEach((d, i) => {
    const sched = state.config.schedule[i];
    const b = btn(null, null, () => { activeDay = i; render(); window.scrollTo(0, 0); });
    b.innerHTML = `${esc(d.name)}${isDayComplete(week, i) ? ` <span class="ok">${ICONS.check}</span>` : ''}`
      + (sched ? `<small>${esc(sched)}</small>` : '');
    b.setAttribute('aria-pressed', i === activeDay ? 'true' : 'false');
    seg.appendChild(b);
  });
  root.appendChild(seg);

  if (E.isDeloadWeek(week)) {
    const n = el('div', 'notice deload');
    n.innerHTML = '<b>Deload week.</b> Every set is a normal set at 60% of your training max, '
      + 'nothing to failure, and training maxes hold. Go easy on upper back and accessories too.';
    root.appendChild(n);
  }

  // The strap bar only earns its space when a strap can actually connect.
  if (hr.connected || H.bluetoothAvailability().usable) renderHrBar(root);

  root.appendChild(renderSummary(week, activeDay));

  // The first set not yet ticked gets a highlight: where you are in the session.
  let nextFound = false;
  for (const liftId of day.lifts) {
    const card = renderExercise(week, activeDay, liftId, () => {
      if (nextFound) return false;
      nextFound = true;
      return true;
    });
    root.appendChild(card);
  }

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
    const want = setCountFor(liftId, week);
    return sets.length >= want && sets.slice(0, want).every((s) => s.done);
  });
}

function renderSummary(week, dayIndex) {
  const stats = summariseSession(week, dayIndex);
  let planned = 0;
  for (const liftId of days()[dayIndex].lifts) planned += setCountFor(liftId, week);
  const session = state.sessions[sessionKey(week, dayIndex)];
  planned += session?.upperBack?.name ? session.upperBack.sets.length : 0;
  for (const acc of session?.accessories || []) planned += acc.sets.length;
  const total = Math.max(planned, stats.setsDone);
  const pct = total ? stats.setsDone / total : 0;

  const card = el('div', 'card summary');
  const ring = el('div', 'ring');
  ring.style.setProperty('--p', String(pct));
  ring.innerHTML = `<span>${Math.round(pct * 100)}%</span>`;
  ring.setAttribute('role', 'img');
  ring.setAttribute('aria-label', `${stats.setsDone} of ${total} sets done`);
  card.appendChild(ring);
  const grid = el('div', 'stat-grid');
  const vol = stats.volume >= 10000 ? `${(stats.volume / 1000).toFixed(1)}<small> t</small>` : `${Math.round(stats.volume)}<small> ${state.profile.units}</small>`;
  grid.innerHTML =
    `<div><b>${stats.setsDone}<small>/${total}</small></b><span>Sets</span></div>`
    + `<div><b>${vol}</b><span>Volume</span></div>`
    + `<div><b>${stats.duration}</b><span>Time</span></div>`;
  card.appendChild(grid);
  return card;
}

function renderExercise(week, dayIndex, liftId, claimNext) {
  const plan = liftPlan(liftId, week);
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const card = el('section', 'card exercise');

  // Head
  const head = el('div', 'ex-head');
  const title = el('div', 'ex-title');
  const h = el('h2', null, plan.liftName);
  title.appendChild(h);
  title.appendChild(el('span', `tag ${plan.isAux ? 'aux' : 'main'}`, plan.isAux ? 'AUX' : 'MAIN'));
  head.appendChild(title);
  const normalCount = plan.deload ? plan.sets.length : plan.sets.length - 1;
  const scheme = plan.deload
    ? `${plan.sets.length} × ${plan.normalReps}`
    : `${normalCount} × ${plan.normalReps} + ${plan.effectiveRepOut}+`;
  head.appendChild(el('div', 'ex-meta',
    `TM ${fmtWeight(trainingMax(liftId, week))} · ${Math.round(plan.intensity * 1000) / 10}% · ${scheme}`));
  card.appendChild(head);

  if (!plan.deload) {
    const hint = el('div', 'ex-hint');
    hint.innerHTML = plan.cap
      ? `<b>Last set:</b> stop ${plan.cap} short of failure. Hit ${plan.effectiveRepOut} to hold your TM, beat it to raise it.`
      : `<b>Last set:</b> to failure. Hit ${plan.effectiveRepOut} to hold your TM, beat it to raise it.`;
    card.appendChild(hint);
  }

  // Tools: set count, plates, single, note
  const tools = el('div', 'chip-row');
  const setsBtn = btn('chip-btn', null, () => openSetCountPicker(week, dayIndex, liftId));
  setsBtn.innerHTML = chevron(`${setCountFor(liftId, week)} sets`);
  tools.appendChild(setsBtn);
  tools.appendChild(btn('chip-btn', 'Plates', () => openPlateSheet(plan.weight, plan.liftName)));
  const single = btn(`chip-btn${entry.single8 ? ' on' : ''}`,
    entry.single8 ? `Single ${fmtWeight(entry.single8)}` : 'Single @8',
    () => openSingleSheet(week, dayIndex, liftId));
  tools.appendChild(single);
  tools.appendChild(btn(`chip-btn${entry.notes ? ' on' : ''}`, entry.notes ? 'Note •' : 'Note',
    () => openNoteSheet(week, dayIndex, liftId)));
  card.appendChild(tools);

  if (entry.notes) card.appendChild(el('div', 'ex-note', entry.notes));

  // Sets table
  const table = el('div', 'sets');
  table.appendChild(setHeader());
  plan.sets.forEach((prescribed, i) => {
    table.appendChild(renderSetRow({ week, dayIndex, liftId, entry, prescribed, index: i, plan, claimNext }));
  });
  // Extra sets beyond the prescription (the workbook lets you add sets).
  entry.sets.slice(plan.sets.length).forEach((_, j) => {
    const i = plan.sets.length + j;
    table.appendChild(renderSetRow({
      week, dayIndex, liftId, entry, index: i, plan, claimNext,
      prescribed: { index: i + 1, kind: 'extra', weight: plan.weight, targetReps: plan.normalReps }
    }));
  });
  card.appendChild(table);

  const add = btn('add-row', null, () => {
    entry.sets.push({ weight: null, reps: null, done: false, at: null });
    save();
    render();
  });
  add.innerHTML = `${ICONS.plus} Add set`;
  card.appendChild(add);
  return card;
}

function setHeader() {
  const head = el('div', 'set-head');
  head.innerHTML = `<span>Set</span><span>Previous</span><span>${esc(state.profile.units)}</span><span>Reps</span><span></span>`;
  return head;
}

/** The same set of the same lift in the most recent earlier week it was done. */
function previousSet(liftId, week, index) {
  const dIdx = dayIndexFor(liftId);
  for (let w = week - 1; w >= 1; w--) {
    const s = state.sessions[sessionKey(w, dIdx)]?.lifts?.[liftId]?.sets?.[index];
    if (s?.done && s.weight != null && s.reps != null) return { weight: Number(s.weight), reps: Number(s.reps), week: w };
  }
  return null;
}

function renderSetRow(o) {
  const { entry, prescribed, index, plan, liftId, week } = o;
  const logged = entry.sets[index] || (entry.sets[index] = { weight: null, reps: null, done: false, at: null });
  const isRepOut = prescribed.kind === 'repout';
  const row = el('div', 'set-row');
  if (isRepOut) row.classList.add('is-repout');
  if (logged.done) row.classList.add('is-done');
  else if (o.claimNext()) row.classList.add('is-next');

  const no = el('span', 'set-no', prescribed.kind === 'extra' ? '+' : String(prescribed.index));
  if (isRepOut) no.title = 'Last set';
  row.appendChild(no);

  const prev = previousSet(liftId, week, index);
  row.appendChild(el('span', 'set-prev', prev ? `${fmtNum(prev.weight)} × ${prev.reps}` : '—'));

  const target = isRepOut ? `${prescribed.targetReps}+` : String(prescribed.targetReps ?? '—');
  const wVal = btn('val', fmtNum(logged.weight ?? prescribed.weight), () => openLiftSetSheet(o));
  const rVal = btn('val', logged.reps != null ? String(logged.reps) : target, () => openLiftSetSheet(o));
  if (logged.weight == null) wVal.classList.add('planned');
  if (logged.reps == null) rVal.classList.add('planned');
  wVal.setAttribute('aria-label', `Set ${prescribed.index} weight`);
  rVal.setAttribute('aria-label', `Set ${prescribed.index} reps`);
  row.appendChild(wVal);
  row.appendChild(rVal);

  const tick = btn('tick', null, () => {
    primeAudio();
    if (logged.done) {
      logged.done = false;
      save();
      invalidateTm();
      render();
      return;
    }
    // The last set's reps move the training max, so they are never guessed:
    // ticking it asks for the count instead of assuming the target.
    if (isRepOut && logged.reps == null) { openLiftSetSheet(o); return; }
    completeLiftSet(o, logged.weight ?? prescribed.weight, logged.reps ?? prescribed.targetReps ?? null);
  });
  tick.innerHTML = ICONS.check;
  tick.setAttribute('aria-label', logged.done ? `Set ${prescribed.index} done, tap to undo` : `Log set ${prescribed.index}`);
  row.appendChild(tick);
  return row;
}

function completeLiftSet(o, weight, reps) {
  const { entry, index, prescribed, plan, liftId } = o;
  const logged = entry.sets[index];
  logged.weight = weight;
  logged.reps = reps;
  logged.done = true;
  logged.at = Date.now();
  const session = ensureSession(o.week, o.dayIndex);
  if (!session.startedAt) session.startedAt = Date.now();
  startRest({
    exerciseKind: plan.isAux ? 'aux' : (E.isMainLift(liftId) ? 'main' : 'accessory'),
    setKind: prescribed.kind === 'repout' ? 'repout' : 'normal',
    liftName: plan.liftName,
    setNo: prescribed.index
  });
  save();
  invalidateTm();
  render();
}

/** Weight and reps for a programmed lift's set. */
function openLiftSetSheet(o) {
  const { entry, index, prescribed, plan, liftId, week } = o;
  const logged = entry.sets[index];
  const isRepOut = prescribed.kind === 'repout';
  const prev = previousSet(liftId, week, index);
  const count = setCountFor(liftId, week);
  const step = Number(state.profile.rounding) || 2.5;

  openSetEditor({
    eyebrow: isRepOut ? 'Last set' : (prescribed.kind === 'extra' ? 'Extra set' : `Set ${prescribed.index} of ${count}`),
    title: plan.liftName,
    lead: isRepOut
      ? (plan.cap
        ? `Stop ${plan.cap} short of failure, target ${prescribed.targetReps}+`
        : `To failure, target ${prescribed.targetReps}+`)
      : `Plan ${fmtWeight(prescribed.weight)} × ${prescribed.targetReps ?? '—'}`,
    weight: logged.weight ?? prescribed.weight,
    step,
    chips: [
      { label: `−${fmtNum(step * 2)}`, delta: -step * 2 },
      { label: 'Plan', value: prescribed.weight, accent: true },
      prev ? { label: `Last ${fmtNum(prev.weight)}`, value: prev.weight } : null,
      { label: `+${fmtNum(step * 2)}`, delta: step * 2 }
    ].filter(Boolean),
    plates: true,
    reps: logged.reps ?? (isRepOut ? null : prescribed.targetReps ?? null),
    targetReps: prescribed.targetReps,
    repOut: isRepOut ? { liftId, week, target: plan.effectiveRepOut } : null,
    done: logged.done,
    removable: prescribed.kind === 'extra',
    onLog: (w, r) => {
      if (logged.done) {
        logged.weight = w;
        logged.reps = r;
        save();
        invalidateTm();
        render();
      } else {
        completeLiftSet(o, w, r);
      }
    },
    onClear: () => {
      Object.assign(logged, { weight: null, reps: null, done: false, at: null });
      save();
      invalidateTm();
      render();
    },
    onRemove: () => {
      entry.sets.splice(index, 1);
      save();
      render();
    }
  });
}

function openSetCountPicker(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const current = setCountFor(liftId, week);
  const base = setsFor(liftId);
  const items = [];
  for (let n = 2; n <= 8; n++) {
    items.push({ value: n, label: `${n} sets`, sub: n === base ? 'Program default' : `${n - 1} normal + last set` });
  }
  pickerSheet(`${state.config.lifts[liftId].name} · sets`, items, current, (n) => {
    entry.setCount = n === base ? null : n;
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

function renderUpperBack(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  if (!session.upperBack) session.upperBack = { name: '', sets: [] };
  const ub = session.upperBack;

  const card = el('section', 'card exercise');
  const head = el('div', 'ex-head');
  const title = el('div', 'ex-title');
  title.appendChild(el('h2', null, 'Upper back'));
  head.appendChild(title);
  head.appendChild(el('div', 'ex-meta', 'No set progression. Beat last time.'));
  card.appendChild(head);

  const row = el('div', 'chip-row');
  const pick = btn(`chip-btn wide${ub.name ? ' on' : ''}`, null, () => {
    const items = [{ value: '', label: 'None this session' }]
      .concat(E.UPPER_BACK_OPTIONS.map((n) => ({ value: n, label: n })));
    pickerSheet('Upper back', items, ub.name, (name) => {
      ub.name = name;
      if (ub.name && !ub.sets.length) ub.sets = carryForward(week, dayIndex, 'upperBack', ub.name, 3);
      save();
      render();
    });
  });
  pick.innerHTML = chevron(ub.name || 'Choose exercise');
  row.appendChild(pick);
  card.appendChild(row);

  if (ub.name) card.appendChild(freeSets(ub, week, dayIndex));
  return card;
}

function accessoryNames() {
  const names = new Set();
  for (const s of Object.values(state.sessions)) for (const a of s.accessories || []) if (a.name) names.add(a.name);
  return [...names].sort((a, b) => a.localeCompare(b));
}

function renderAccessories(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const wrap = el('div', 'stack');

  session.accessories.forEach((acc, i) => {
    const card = el('section', 'card exercise');
    const head = el('div', 'ex-head');
    const title = el('div', 'ex-title');
    const nameBtn = btn('name-btn', null, () => openAccessoryNameSheet(acc.name, (name) => {
      acc.name = name;
      save();
      render();
    }));
    nameBtn.innerHTML = chevron(acc.name || 'Name this exercise');
    title.appendChild(nameBtn);
    title.appendChild(el('span', 'tag acc', 'ACC'));
    head.appendChild(title);
    const del = btn('round-btn small danger', null, () => openConfirmSheet(
      `Remove ${acc.name || 'this accessory'}?`,
      'Its sets for this session go too.',
      () => { session.accessories.splice(i, 1); save(); render(); },
      'Remove'
    ));
    del.innerHTML = ICONS.trash;
    del.setAttribute('aria-label', 'Remove accessory');
    head.appendChild(del);
    card.appendChild(head);
    card.appendChild(freeSets(acc, week, dayIndex));
    wrap.appendChild(card);
  });

  const add = btn('add-card', null, () => openAccessoryNameSheet('', (name) => {
    session.accessories.push({ name, sets: carryForward(week, dayIndex, 'accessory', name, 3) });
    save();
    render();
  }));
  add.innerHTML = `${ICONS.plus} Add accessory`;
  wrap.appendChild(add);
  return wrap;
}

/** Choose a previously used accessory with one tap, or type a new one. */
function openAccessoryNameSheet(current, onPick) {
  openSheet(current ? 'Rename exercise' : 'Add accessory', (panel) => {
    const input = el('input', 'text-input');
    input.placeholder = 'Exercise name';
    input.value = current || '';
    input.autocapitalize = 'words';
    const go = btn('btn primary block', current ? 'Save' : 'Add', () => {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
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

/** Set rows for work with no prescribed progression. */
function freeSets(holder, week, dayIndex) {
  const box = el('div');
  const table = el('div', 'sets');
  table.appendChild(setHeader());
  const label = holder.name || 'Accessory';
  holder.sets.forEach((s, i) => {
    const row = el('div', 'set-row');
    if (s.done) row.classList.add('is-done');
    row.appendChild(el('span', 'set-no', String(i + 1)));
    row.appendChild(el('span', 'set-prev', s.prevWeight != null || s.prevReps != null
      ? `${s.prevWeight != null ? fmtNum(s.prevWeight) : '—'} × ${s.prevReps ?? '—'}` : '—'));

    const open = () => openFreeSetSheet(holder, i, label);
    const wVal = btn('val', s.weight != null ? fmtNum(s.weight) : (s.prevWeight != null ? fmtNum(s.prevWeight) : '—'), open);
    const rVal = btn('val', s.reps != null ? String(s.reps) : (s.prevReps != null ? String(s.prevReps) : '—'), open);
    if (s.weight == null) wVal.classList.add('planned');
    if (s.reps == null) rVal.classList.add('planned');
    wVal.setAttribute('aria-label', `Set ${i + 1} weight`);
    rVal.setAttribute('aria-label', `Set ${i + 1} reps`);
    row.appendChild(wVal);
    row.appendChild(rVal);

    const tick = btn('tick', null, () => {
      primeAudio();
      if (s.done) { s.done = false; save(); render(); return; }
      const w = s.weight ?? s.prevWeight;
      const r = s.reps ?? s.prevReps;
      // Nothing to go on yet: ask rather than log an empty set.
      if (w == null || r == null) { open(); return; }
      completeFreeSet(holder, i, w, r, label);
    });
    tick.innerHTML = ICONS.check;
    tick.setAttribute('aria-label', s.done ? `Set ${i + 1} done, tap to undo` : `Log set ${i + 1}`);
    row.appendChild(tick);
    table.appendChild(row);
  });
  box.appendChild(table);

  const add = btn('add-row', null, () => {
    const last = holder.sets[holder.sets.length - 1];
    holder.sets.push({
      weight: null, reps: null, done: false,
      prevWeight: last?.weight ?? last?.prevWeight ?? null,
      prevReps: last?.reps ?? last?.prevReps ?? null
    });
    save();
    render();
  });
  add.innerHTML = `${ICONS.plus} Add set`;
  box.appendChild(add);
  return box;
}

function completeFreeSet(holder, i, weight, reps, label) {
  const s = holder.sets[i];
  s.weight = weight;
  s.reps = reps;
  s.done = true;
  s.at = Date.now();
  startRest({ exerciseKind: 'accessory', setKind: 'normal', liftName: label, setNo: i + 1 });
  save();
  render();
}

function openFreeSetSheet(holder, i, label) {
  const s = holder.sets[i];
  const unitStep = state.profile.units === 'kg' ? 1 : 2.5;
  const start = s.weight ?? s.prevWeight ?? 0;
  openSetEditor({
    eyebrow: `Set ${i + 1}`,
    title: label,
    lead: s.prevWeight != null || s.prevReps != null
      ? `Last time ${s.prevWeight != null ? fmtWeight(s.prevWeight) : '—'} × ${s.prevReps ?? '—'}`
      : 'No previous numbers yet.',
    weight: start,
    step: unitStep,
    chips: [
      { label: '−5', delta: -5 },
      s.prevWeight != null ? { label: `Last ${fmtNum(s.prevWeight)}`, value: s.prevWeight, accent: true } : null,
      { label: '+5', delta: 5 }
    ].filter(Boolean),
    reps: s.reps ?? s.prevReps ?? null,
    targetReps: s.prevReps ?? null,
    done: s.done,
    removable: holder.sets.length > 1,
    onLog: (w, r) => {
      if (s.done) { s.weight = w; s.reps = r; save(); render(); }
      else completeFreeSet(holder, i, w, r, label);
    },
    onClear: () => { Object.assign(s, { weight: null, reps: null, done: false }); save(); render(); },
    onRemove: () => { holder.sets.splice(i, 1); save(); render(); }
  });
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

  openSheet(cfg.title, (panel) => {
    const lead = el('div', 'sheet-lead');
    lead.innerHTML = `<span class="tag ${cfg.repOut ? 'repout' : 'main'}">${esc(cfg.eyebrow.toUpperCase())}</span> ${esc(cfg.lead)}`;
    panel.appendChild(lead);

    // Weight. On a last set the weight is almost always the plan and the reps
    // are what matter, so it shrinks to one row to keep everything on screen.
    const wBox = el('div', `editor-box${cfg.repOut ? ' compact' : ''}`);
    wBox.appendChild(el('div', 'eyebrow', 'Weight'));
    const wRow = el('div', 'big-stepper');
    const wOut = el('div', 'big-value');
    const minus = btn('step-btn', '−', () => setW(weight - cfg.step));
    const plus = btn('step-btn', '+', () => setW(weight + cfg.step));
    minus.setAttribute('aria-label', `Weight down ${fmtNum(cfg.step)}`);
    plus.setAttribute('aria-label', `Weight up ${fmtNum(cfg.step)}`);
    wRow.append(minus, wOut, plus);
    wBox.appendChild(wRow);
    const chips = el('div', 'jump-row');
    for (const c of cfg.chips || []) {
      chips.appendChild(btn(`jump${c.accent ? ' accent' : ''}`, c.label,
        () => setW(c.value != null ? Number(c.value) : weight + c.delta)));
    }
    if (!cfg.repOut) wBox.appendChild(chips);
    const platesLine = el('div', 'editor-foot');
    if (cfg.plates && !cfg.repOut) wBox.appendChild(platesLine);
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
    let last = first + 14;
    if (reps != null && reps > last) { last = reps + 2; first = Math.max(1, last - 14); }
    const repBtns = [];
    for (let n = first; n <= last; n++) {
      const b = btn('rep', String(n), () => { reps = n; paint(); });
      if (n === target) b.classList.add('target');
      repBtns.push(b);
      grid.appendChild(b);
    }
    rBox.appendChild(grid);
    const preview = el('div', 'tm-preview');
    if (cfg.repOut) rBox.appendChild(preview);
    panel.appendChild(rBox);

    // Actions
    const logBtn = btn(`btn ${cfg.repOut ? 'repout' : 'primary'} block big sticky`, '', () => {
      if (reps == null) return;
      closeSheet();
      cfg.onLog(weight, reps);
    });
    panel.appendChild(logBtn);

    const hasValues = cfg.done || cfg.reps != null;
    if (hasValues || cfg.removable) {
      const row = el('div', 'btn-row');
      if (hasValues) row.appendChild(btn('btn ghost', 'Clear set', () => { closeSheet(); cfg.onClear(); }));
      if (cfg.removable) row.appendChild(btn('btn ghost danger', 'Remove set', () => { closeSheet(); cfg.onRemove(); }));
      panel.appendChild(row);
    }

    function setW(v) {
      weight = Math.max(0, Math.round(v * 100) / 100);
      paint();
    }

    function paint() {
      wOut.innerHTML = `${fmtNum(weight)}<small> ${esc(state.profile.units)}</small>`;
      if (cfg.plates) {
        const p = E.platesFor(weight, state.profile.barWeight, state.profile.plates);
        platesLine.textContent = weight <= state.profile.barWeight
          ? 'Bar only'
          : `Per side: ${p.plates.join(' + ') || '—'}${p.ok ? '' : ` (+${p.leftover} unloadable)`}`;
      }
      repBtns.forEach((b, i) => b.setAttribute('aria-pressed', reps === first + i ? 'true' : 'false'));
      if (cfg.repOut) {
        if (reps == null) {
          preview.innerHTML = '<span class="delta flat">?</span><div><b>Pick the reps you got</b><span>It sets next week\'s training max.</span></div>';
        } else {
          const tm = trainingMax(cfg.repOut.liftId, cfg.repOut.week);
          const next = E.nextTrainingMax({
            trainingMax: tm, week: cfg.repOut.week, repsAchieved: reps,
            repOutTarget: cfg.repOut.target, rounding: state.profile.rounding
          });
          const d = reps - cfg.repOut.target;
          const verdict = d > 0 ? `Beat target by ${d}` : d === 0 ? 'Hit target' : `Missed target by ${-d}`;
          const cls = next.factor > 0 ? 'up' : next.factor < 0 ? 'down' : 'flat';
          preview.innerHTML = `<span class="delta ${cls}">${next.factor > 0 ? '+' : ''}${(next.factor * 100).toFixed(1)}%</span>`
            + `<div><b>${verdict}</b><span>Training max ${fmtWeight(tm)} → ${fmtWeight(next.trainingMax)}</span></div>`;
        }
      }
      const action = cfg.done ? 'Save' : 'Log';
      logBtn.textContent = reps == null ? 'Pick reps' : `${action} ${fmtNum(weight)} × ${reps}`;
      logBtn.disabled = reps == null;
    }
    paint();
  });
}

/* ---------- Session footer ---------------------------------------------- */

function renderSessionFooter(week, dayIndex) {
  const session = ensureSession(week, dayIndex);
  const card = el('section', 'card');
  card.appendChild(el('h2', 'card-title', 'Session'));

  const notes = el('textarea', 'text-input');
  notes.placeholder = 'Session notes';
  notes.rows = 2;
  notes.value = session.notes || '';
  notes.onchange = () => { session.notes = notes.value; save(); };
  card.appendChild(notes);

  const finish = btn(`btn block big ${session.finishedAt ? 'done' : 'primary'}`,
    session.finishedAt ? 'Session finished ✓' : 'Finish session', () => {
      session.finishedAt = session.finishedAt ? null : Date.now();
      if (session.finishedAt) {
        captureSessionHr(week, dayIndex);
        stopRest();
      }
      save();
      render();
    });
  finish.style.marginTop = '12px';
  card.appendChild(finish);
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
  header(root, { title: 'Program', sub: '21 weeks · 3 blocks · SBS Hypertrophy', weekPicker: true });

  days().forEach((day, i) => {
    const card = el('section', 'card');
    const head = el('div', 'card-title-row');
    head.appendChild(el('h2', 'card-title', `${day.name}${state.config.schedule[i] ? ` · ${state.config.schedule[i]}` : ''}`));
    if (isDayComplete(week, i)) head.appendChild(el('span', 'tag done', 'DONE'));
    const go = btn('chip-btn', 'Open', () => { activeDay = i; view = 'today'; render(); window.scrollTo(0, 0); });
    head.appendChild(go);
    card.appendChild(head);

    for (const liftId of day.lifts) {
      const plan = liftPlan(liftId, week);
      const row = el('div', 'list-row');
      const nm = el('div', 'grow');
      nm.innerHTML = `<b>${esc(plan.liftName)}</b><span>${Math.round(plan.intensity * 1000) / 10}% of ${fmtWeight(trainingMax(liftId, week))}</span>`;
      row.appendChild(nm);
      const normalCount = plan.deload ? plan.sets.length : plan.sets.length - 1;
      row.appendChild(el('div', 'list-mid', plan.deload
        ? `${normalCount} × ${plan.normalReps}`
        : `${normalCount} × ${plan.normalReps} + ${plan.effectiveRepOut}+`));
      row.appendChild(el('div', 'list-end', fmtWeight(plan.weight)));
      card.appendChild(row);
    }
    root.appendChild(card);
  });

  const info = el('div', 'notice info');
  info.innerHTML = '<b>How this progresses.</b> Intensity climbs 2.5 points a week in three-week waves, '
    + 'and each block starts 2.5 points above the last. Weeks 7, 14 and 21 are deloads at 60%. '
    + 'Your training max moves only on the last set of each lift.';
  root.appendChild(info);

  const ref = el('section', 'card');
  ref.appendChild(el('h2', 'card-title', 'Training max response'));
  for (const row of E.TM_ADJUSTMENTS) {
    const r = el('div', 'list-row');
    r.appendChild(el('div', 'grow', row.label));
    const pct = el('span', `delta ${row.factor > 0 ? 'up' : row.factor < 0 ? 'down' : 'flat'}`);
    pct.textContent = `${row.factor > 0 ? '+' : ''}${(row.factor * 100).toFixed(1)}%`;
    r.appendChild(pct);
    ref.appendChild(r);
  }
  root.appendChild(ref);
}

/* ---------- Progress ---------------------------------------------------- */

function renderProgress(root) {
  header(root, { title: 'Progress', sub: 'Training max by week' });

  const anyData = Object.keys(state.sessions).length > 0;
  if (!anyData) {
    const card = el('section', 'card');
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
    // The number that matters is the training max you will lift with next,
    // which is the week after the last one you logged a rep-out set in.
    const nowWeek = Math.min(E.TOTAL_WEEKS, (latestWeek || 0) + 1);
    const start = series[0];
    const now = series[nowWeek - 1];
    const changePct = start ? ((now - start) / start) * 100 : 0;

    const card = el('section', 'card');
    const head = el('div', 'card-title-row');
    head.appendChild(el('h2', 'card-title', lift.name));
    head.appendChild(el('span', `tag ${E.isMainLift(slot.id) ? 'main' : 'aux'}`, E.isMainLift(slot.id) ? 'MAIN' : 'AUX'));
    card.appendChild(head);

    const line = el('div', 'hero-stat');
    line.innerHTML = `<b>${fmtNum(now)}<small> ${esc(state.profile.units)}</small></b>`
      + `<span class="delta ${changePct > 0.05 ? 'up' : changePct < -0.05 ? 'down' : 'flat'}">`
      + `${changePct >= 0 ? '+' : ''}${changePct.toFixed(1)}%</span>`
      + `<span class="muted">from ${fmtNum(start)} · week ${nowWeek}</span>`;
    card.appendChild(line);

    card.appendChild(areaChart(series.slice(0, Math.max(2, nowWeek))));

    const logged = [];
    for (let w = 1; w <= E.TOTAL_WEEKS; w++) {
      const r = repOutResult(slot.id, w);
      if (r) logged.push({ week: w, ...r });
    }
    for (const r of logged.slice(-5).reverse()) {
      const row = el('div', 'list-row');
      row.appendChild(el('div', 'grow', `Week ${r.week}`));
      row.appendChild(el('div', 'list-mid', `${r.reps} / ${r.effectiveTarget} reps`));
      const adj = E.trainingMaxAdjustment(r.reps, r.effectiveTarget);
      const d = el('span', `delta ${adj.factor > 0 ? 'up' : adj.factor < 0 ? 'down' : 'flat'}`);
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

function areaChart(values) {
  const w = 320;
  const h = 96;
  const padY = 10;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => {
    const x = 4 + (i / Math.max(1, values.length - 1)) * (w - 8);
    const y = h - padY - ((v - min) / span) * (h - padY * 2);
    return [x, y];
  });
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [lx, ly] = pts[pts.length - 1];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'chart');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    `<line x1="0" y1="${padY}" x2="${w}" y2="${padY}" class="grid"/>`
    + `<line x1="0" y1="${h - padY}" x2="${w}" y2="${h - padY}" class="grid"/>`
    + `<polygon class="area" points="4,${h} ${line} ${lx.toFixed(1)},${h}"/>`
    + `<polyline class="line" points="${line}"/>`
    + `<circle class="dot" cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4"/>`;
  return svg;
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
function liftEditor(card) {
  const group = (label, slots) => {
    card.appendChild(el('div', 'eyebrow', label));
    for (const slot of slots) {
      const lift = state.config.lifts[slot.id];
      const row = el('div', 'lift-row');
      const name = el('input', 'text-input');
      name.value = lift.name;
      name.setAttribute('aria-label', `${slot.slot} exercise name`);
      name.onchange = () => { lift.name = name.value.trim() || slot.defaultName; save(); };
      row.appendChild(name);
      const tm = btn(`val tm${lift.startTm ? '' : ' planned'}`, lift.startTm ? fmtWeight(lift.startTm) : 'Set TM', () => {
        openNumberSheet({
          title: `${lift.name} · training max`,
          note: 'Start low. The program corrects it within a couple of weeks.',
          value: lift.startTm || (E.isMainLift(slot.id) ? 60 : 40),
          step: Number(state.profile.rounding) || 2.5,
          jumps: [-10, -5, 5, 10],
          unit: state.profile.units,
          clearLabel: lift.startTm ? 'Drop this lift' : null,
          onSave: (v) => { lift.startTm = v > 0 ? v : null; invalidateTm(); save(); render(); },
          onClear: () => { lift.startTm = null; invalidateTm(); save(); render(); }
        });
      });
      tm.setAttribute('aria-label', `${lift.name} training max`);
      row.appendChild(tm);
      card.appendChild(row);
    }
  };
  group('Main lifts', E.MAIN_SLOTS);
  group('Auxiliaries · 5 points lower', E.AUX_SLOTS);
}

/* ---------- Setup ------------------------------------------------------- */

function frequencyItems() {
  return Object.keys(E.SPLITS).map((k) => ({ value: k, label: `${k.replace('x', '')} days a week`, sub: E.SPLITS[k].map((d) => d.name).join(', ') }));
}

function setFrequency(v) {
  state.config.frequency = v;
  const n = days().length;
  const defaults = { 2: ['Mon', 'Thu'], 3: ['Mon', 'Wed', 'Fri'], 4: ['Mon', 'Tue', 'Thu', 'Fri'], 5: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], 6: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] };
  state.config.schedule = defaults[n] || Array(n).fill('');
  if (activeDay >= n) activeDay = 0;
  save();
  render();
}

function setUnits(v) {
  if (v === state.profile.units) return;
  state.profile.units = v;
  state.profile.rounding = v === 'kg' ? 2.5 : 5;
  state.profile.barWeight = v === 'kg' ? 20 : 45;
  state.profile.plates = v === 'kg' ? [25, 20, 15, 10, 5, 2.5, 1.25] : [45, 35, 25, 10, 5, 2.5];
  save();
  render();
}

function renderSetup(root) {
  const head = el('div', 'page-head setup');
  head.appendChild(el('div', 'page-sub', 'Stronger By Science · Hypertrophy'));
  head.appendChild(el('h1', null, 'Set up your cycle'));
  root.appendChild(head);

  const intro = el('div', 'notice info');
  intro.innerHTML = '<b>Set a training max for each lift you will use.</b> '
    + 'An estimate is fine: the program autoregulates it within a couple of weeks, and SBS advises '
    + 'estimating low. A lift with no max is left out of the program.';
  root.appendChild(intro);

  const basics = settingsCard('Basics');
  basics.appendChild(formRow('Training days', pickerButton('Training days per week', frequencyItems(), state.config.frequency, setFrequency)));
  basics.appendChild(formRow('Units', segmentedControl([{ label: 'kg', value: 'kg' }, { label: 'lb', value: 'lb' }], state.profile.units, setUnits)));
  basics.appendChild(formRow('Rounding', stepper(state.profile.rounding, {
    step: state.profile.units === 'kg' ? 1.25 : 2.5, min: 0.5, max: 10,
    fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
    onChange: (v) => { state.profile.rounding = v; save(); }
  }), 'Smallest jump you can load'));
  basics.appendChild(formRow('Sets per exercise', stepper(state.config.sets, {
    step: 1, min: 2, max: 8,
    onChange: (v) => { state.config.sets = v; save(); }
  }), 'SBS default 4: three plus a last set'));
  root.appendChild(basics);

  const ramp = settingsCard('Return-to-lifting ramp');
  ramp.appendChild(switchRow('Use the ramp', 'Weeks 1–4 at 4 / 3 / 3 / 2 RIR', state.config.ramp.enabled, (v) => {
    state.config.ramp.enabled = v; save(); render();
  }));
  ramp.appendChild(switchRow('Main lifts never to failure', 'Squat, bench, deadlift and OHP stay at 2 RIR',
    Number(state.config.mainLiftFloorRir) > 0, (v) => { state.config.mainLiftFloorRir = v ? 2 : 0; save(); render(); }));
  root.appendChild(ramp);

  const lifts = settingsCard('Lifts and training maxes');
  liftEditor(lifts);
  lifts.appendChild(btn('btn ghost block', 'Estimate a max from a set I have done', openEstimator));
  root.appendChild(lifts);

  root.appendChild(btn('btn primary block big', 'Start week 1', () => {
    if (!isConfigured()) {
      alertSheet('Set at least one training max', 'Give any lift above a training max and it will appear in your program.');
      return;
    }
    state.cycle.startedOn = state.cycle.startedOn || new Date().toISOString().slice(0, 10);
    save();
    view = 'today';
    render();
  }));
}

/* ---------- Settings ---------------------------------------------------- */

function renderSettings(root) {
  header(root, { title: 'Settings', sub: 'Cycle, lifts, strap and sync' });

  const cycle = settingsCard('Cycle');
  const weekItems = [];
  for (let w = 1; w <= E.TOTAL_WEEKS; w++) weekItems.push({ value: w, label: `Week ${w}`, sub: weekLabel(w) });
  cycle.appendChild(formRow('Current week', pickerButton('Current week', weekItems, Number(state.cycle.currentWeek) || 1, (w) => {
    state.cycle.currentWeek = w; viewWeek = null; save(); render();
  })));
  cycle.appendChild(formRow('Training days', pickerButton('Training days per week', frequencyItems(), state.config.frequency, setFrequency)));
  cycle.appendChild(formRow('Sets per exercise', stepper(state.config.sets, {
    step: 1, min: 2, max: 8, onChange: (v) => { state.config.sets = v; save(); }
  }), 'Program default. Each session can override it.'));
  cycle.appendChild(formRow('Single @8 percentage', stepper(Math.round(state.config.singleAt8Pct * 100), {
    step: 1, min: 70, max: 100, fmt: (v) => `${v}%`,
    onChange: (v) => { state.config.singleAt8Pct = v / 100; invalidateTm(); save(); }
  }), 'A single at RPE 8 is about 90% of a true 1RM.'));
  root.appendChild(cycle);

  const ramp = settingsCard('Proximity to failure');
  ramp.appendChild(switchRow('Return-to-lifting ramp', 'Weeks 1–4 capped at 4 / 3 / 3 / 2 RIR',
    state.config.ramp.enabled, (v) => { state.config.ramp.enabled = v; save(); render(); }));
  ramp.appendChild(switchRow('Main lifts never to failure', 'Squat, bench, deadlift and OHP stay at 2 RIR',
    Number(state.config.mainLiftFloorRir) > 0, (v) => { state.config.mainLiftFloorRir = v ? 2 : 0; save(); render(); }));
  ramp.appendChild(el('div', 'card-note', 'With a cap on, the rep target drops by the same number of reps, so hitting it keeps '
    + 'your training max flat rather than pushing it down.'));
  root.appendChild(ramp);

  const lifts = settingsCard('Lifts and starting maxes');
  lifts.appendChild(el('div', 'card-note', 'These are week 1 maxes. Later weeks are worked out from them and your logged last sets, '
    + 'so changing one here re-flows every week after it.'));
  liftEditor(lifts);
  lifts.appendChild(btn('btn ghost block', 'Estimate a max from a set', openEstimator));
  root.appendChild(lifts);

  const gear = settingsCard('Bar and plates');
  gear.appendChild(formRow('Units', segmentedControl([{ label: 'kg', value: 'kg' }, { label: 'lb', value: 'lb' }], state.profile.units, setUnits)));
  gear.appendChild(formRow('Rounding', stepper(state.profile.rounding, {
    step: state.profile.units === 'kg' ? 1.25 : 2.5, min: 0.5, max: 10,
    fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
    onChange: (v) => { state.profile.rounding = v; invalidateTm(); save(); }
  })));
  gear.appendChild(formRow('Bar weight', stepper(state.profile.barWeight, {
    step: state.profile.units === 'kg' ? 2.5 : 5, min: 0, max: 50,
    fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
    onChange: (v) => { state.profile.barWeight = v; save(); }
  })));
  gear.appendChild(el('div', 'eyebrow', 'Plate pairs you have'));
  const plateRow = el('div', 'chip-row wrap');
  const sizes = state.profile.units === 'kg' ? [25, 20, 15, 10, 5, 2.5, 1.25, 0.5] : [45, 35, 25, 10, 5, 2.5, 1.25];
  for (const p of sizes) {
    const on = state.profile.plates.includes(p);
    const b = btn(`chip-btn${on ? ' on' : ''}`, fmtNum(p), () => {
      const set = new Set(state.profile.plates);
      if (on) set.delete(p); else set.add(p);
      if (!set.size) return;
      state.profile.plates = [...set].sort((a, b2) => b2 - a);
      save();
      render();
    });
    b.setAttribute('aria-pressed', String(on));
    plateRow.appendChild(b);
  }
  gear.appendChild(plateRow);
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
  cues.appendChild(switchRow('Beep when rest is up', null, state.profile.audioCue, (v) => {
    state.profile.audioCue = v; if (v) primeAudio(); save(); render();
  }));
  cues.appendChild(switchRow('Vibrate when rest is up', 'Android only. iOS gives web pages no vibration.',
    state.profile.vibrateCue, (v) => { state.profile.vibrateCue = v; save(); render(); }));
  cues.appendChild(switchRow('Keep screen awake while resting', null, state.profile.keepAwake, (v) => {
    state.profile.keepAwake = v; save(); render();
  }));
  root.appendChild(cues);

  root.appendChild(renderSyncCard());

  const data = settingsCard('Data');
  data.appendChild(el('div', 'card-note', store.serverUrl
    ? 'Your server holds the master copy. This device keeps an offline cache. '
      + 'An export is still worth taking now and then.'
    : 'No server set, so this device is the only copy. Export regularly, or set a '
      + 'server above so the data lives somewhere that gets backed up.'));
  const row = el('div', 'btn-row');
  const copy = btn('btn ghost', 'Copy export', async () => {
    const text = JSON.stringify(store.exportAll());
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied ✓';
      setTimeout(() => { copy.textContent = 'Copy export'; }, 1600);
    } catch {
      openTextSheet('Your data', text);
    }
  });
  row.appendChild(copy);
  row.appendChild(btn('btn ghost', 'Restore', openRestoreSheet));
  data.appendChild(row);

  const reset = btn('btn ghost danger block', 'Reset this device', () => {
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
      },
      'Reset'
    );
  });
  reset.style.marginTop = '8px';
  data.appendChild(reset);
  root.appendChild(data);

  const about = settingsCard('About');
  const aboutText = el('div', 'card-note');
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
  if (s.syncing) return { text: 'Syncing…', cls: 'busy' };
  if (!s.online) return { text: s.pending ? `Offline · ${s.pending}` : 'Offline', cls: 'warn' };
  if (s.needsSignIn) return { text: 'Sign in', cls: 'warn' };
  if (s.error) return { text: 'Sync failed', cls: 'warn' };
  if (s.pending) return { text: `${s.pending} pending`, cls: 'busy' };
  return { text: 'Synced', cls: 'ok' };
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
  // Never redraw under an open sheet: the user is mid-entry.
  if ($('#sheet').classList.contains('open')) { renderSyncIndicator(); return; }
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
  clock.textContent = v.ready ? 'Go' : H.formatSec(Math.ceil(remaining));
  bar.classList.toggle('ready', !!v.ready);

  $('#rest-label').textContent = rest.context
    ? `${rest.context.liftName} · set ${rest.context.setNo}`
    : 'Rest';
  $('#rest-reason').textContent = v.reason;

  const pct = v.ready ? 1 : Math.min(1, elapsed / Math.max(1, v.targetSec));
  $('#rest-progress').style.setProperty('--p', String(pct));

  const mode = $('#rest-mode');
  const hrMode = v.mode === 'hr' && v.resumeAt;
  mode.textContent = hrMode ? `HR → ${v.resumeAt}` : '';
  mode.hidden = !hrMode;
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
  panel.scrollTop = 0;
  panel.appendChild(el('div', 'grabber'));
  const head = el('div', 'sheet-head');
  head.appendChild(el('h2', null, title));
  const close = btn('round-btn', null, closeSheet);
  close.innerHTML = ICONS.close;
  close.setAttribute('aria-label', 'Close');
  head.appendChild(close);
  panel.appendChild(head);
  build(panel);
  sheet.classList.add('open');
  document.body.classList.add('sheet-open');
}
function closeSheet() {
  $('#sheet').classList.remove('open');
  document.body.classList.remove('sheet-open');
}

/** A list of choices, one tap to pick. Replaces native selects. */
function pickerSheet(title, items, current, onPick, note) {
  openSheet(title, (panel) => {
    if (note) panel.appendChild(el('div', 'sheet-lead', note));
    const list = el('div', 'pick-list');
    for (const item of items) {
      const b = btn(`pick${item.tone ? ` ${item.tone}` : ''}`, null, () => { closeSheet(); onPick(item.value); });
      b.innerHTML = `<span><b>${esc(item.label)}</b>${item.sub ? `<small>${esc(item.sub)}</small>` : ''}</span>`
        + (item.value === current ? `<i>${ICONS.check}</i>` : '');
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
    const out = el('div', 'big-value');
    const set = (n) => {
      v = Math.max(cfg.min ?? 0, Math.round(n * 100) / 100);
      out.innerHTML = `${fmtNum(v)}<small> ${esc(cfg.unit || '')}</small>`;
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
    row.appendChild(btn('btn danger', confirmLabel, () => { closeSheet(); onConfirm(); }));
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

function openRestoreSheet() {
  openSheet('Restore data', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', 'Paste data you copied out earlier. This replaces everything currently stored.'));
    const ta = el('textarea', 'text-input');
    ta.style.minHeight = '180px';
    ta.placeholder = '{ ... }';
    panel.appendChild(ta);
    const go = btn('btn primary block', 'Restore', async () => {
      try {
        const parsed = JSON.parse(ta.value);
        if (!parsed || typeof parsed !== 'object') throw new Error('Not an object');
        // Accept an export from this version, or the old single-blob format.
        const payload = parsed.docs
          ? parsed
          : { docs: window.SBSStore.stateToDocs({ ...defaultState(), ...parsed }) };
        await store.importAll(payload);
        closeSheet();
        afterRemoteChange();
        store.sync().then(afterRemoteChange).catch(() => {});
      } catch (err) {
        alertSheet('Could not restore', 'That does not look like data from this app. Nothing was changed.');
      }
    });
    go.style.marginTop = '12px';
    panel.appendChild(go);
  });
}

function openPlateSheet(weight, liftName) {
  openSheet(`Plates · ${liftName}`, (panel) => {
    const result = E.platesFor(weight, state.profile.barWeight, state.profile.plates);
    panel.appendChild(el('div', 'sheet-lead', `${fmtWeight(weight)} total on a ${fmtWeight(state.profile.barWeight)} bar. Per side:`));
    const box = el('div', 'plates');
    if (!result.plates.length) box.appendChild(el('div', 'card-note', 'Bar only.'));
    for (const p of result.plates) {
      const plate = el('span', 'plate', fmtNum(p));
      plate.style.setProperty('--h', `${Math.max(34, Math.min(96, 30 + p * 2.6))}px`);
      box.appendChild(plate);
    }
    panel.appendChild(box);
    if (!result.ok) {
      const warn = el('div', 'notice warn');
      warn.textContent = `${result.leftover} ${state.profile.units} per side cannot be made with your plates. `
        + 'Round to the nearest loadable weight.';
      panel.appendChild(warn);
    }
  });
}

function openSingleSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  const preview = el('div', 'editor-foot');
  openNumberSheet({
    title: 'Heavy single at RPE 8',
    note: 'Optional. Work up to a single with about 2 reps left in the tank. This week\'s training max '
      + 'and working weights then follow how you are moving today.',
    value: entry.single8 || mroundSafe(trainingMax(liftId, week) * (Number(state.config.singleAt8Pct) || 0.9)),
    step: Number(state.profile.rounding) || 2.5,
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

function mroundSafe(v) {
  return E.mround(v, Number(state.profile.rounding) || 2.5);
}

function openNoteSheet(week, dayIndex, liftId) {
  const entry = ensureLiftEntry(week, dayIndex, liftId);
  openSheet(`Note · ${state.config.lifts[liftId].name}`, (panel) => {
    const ta = el('textarea', 'text-input');
    ta.style.minHeight = '120px';
    ta.value = entry.notes || '';
    ta.placeholder = 'Cues, niggles, bar speed, anything worth remembering.';
    panel.appendChild(ta);
    const go = btn('btn primary block', 'Save', () => { entry.notes = ta.value; save(); closeSheet(); render(); });
    go.style.marginTop = '12px';
    panel.appendChild(go);
  });
}

function openEstimator() {
  let weight = state.profile.units === 'kg' ? 60 : 135;
  let reps = 5;
  openSheet('Estimate a max', (panel) => {
    panel.appendChild(el('div', 'sheet-lead', 'Enter a set you have actually done. This uses the Epley estimate; SBS advises rounding down.'));
    const wBox = el('div', 'editor-box');
    wBox.appendChild(el('div', 'eyebrow', 'Weight'));
    wBox.appendChild(stepper(weight, {
      step: Number(state.profile.rounding) || 2.5, min: 0,
      fmt: (v) => `${fmtNum(v)} ${state.profile.units}`,
      onChange: (v) => { weight = v; recalc(); }
    }));
    wBox.appendChild(el('div', 'eyebrow', 'Reps'));
    wBox.appendChild(stepper(reps, { step: 1, min: 1, max: 20, onChange: (v) => { reps = v; recalc(); } }));
    panel.appendChild(wBox);
    const out = el('div', 'notice info');
    panel.appendChild(out);
    function recalc() {
      const est = E.estimateOneRepMax(weight, reps);
      out.innerHTML = est
        ? `Estimated 1RM <b>${fmtWeight(E.mround(est, state.profile.rounding))}</b><br>`
          + `Conservative starting TM <b>${fmtWeight(E.mround(est * 0.9, state.profile.rounding))}</b>`
        : 'Set a weight and reps.';
    }
    recalc();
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

  wireRestBar();
  $('#sheet').addEventListener('click', (ev) => {
    if (ev.target.id === 'sheet') closeSheet();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && $('#sheet').classList.contains('open')) closeSheet();
  });
  document.addEventListener('pointerdown', primeAudio, { once: true });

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
  const pill = $('.topbar .sync-pill');
  if (!pill) return;
  const sum = syncSummary();
  pill.className = `sync-pill ${sum.cls}`;
  pill.innerHTML = `<i></i>${esc(sum.text)}`;
  pill.setAttribute('aria-label', `Sync: ${sum.text}`);
}

document.addEventListener('DOMContentLoaded', boot);
