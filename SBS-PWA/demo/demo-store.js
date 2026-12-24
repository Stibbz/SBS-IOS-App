/* ============================================================================
   Demo store, for the design-review build only (see build-artifact.js).

   Replaces SBSStore.Store with one that keeps everything in memory and starts
   from five and a bit weeks of made-up training. Every number here is
   synthetic: round starting maxes and a fixed pattern of reps over target.
   It is never loaded by the real app.
   ========================================================================= */
(function () {
  'use strict';
  const E = window.SBSEngine;

  const START = {
    squat: 100, bench: 70, deadlift: 120, ohp: 45,
    squatAux1: 150, squatAux2: 90, benchAux1: 55, benchAux2: 25, deadliftAux: 90, ohpAux: 18
  };
  // Reps beyond the target on each week's last set, cycled per lift.
  const OVER = {
    squat: [2, 1, 3, 0, 2], bench: [1, 0, 2, -1, 1], deadlift: [3, 2, 2, 1, 4], ohp: [0, 1, -1, 0, 1],
    squatAux1: [2, 3, 1, 2, 2], squatAux2: [1, 1, 0, 2, 1], benchAux1: [1, 2, 1, 0, 2],
    benchAux2: [0, 1, 2, 1, 0], deadliftAux: [2, 1, 1, 3, 1], ohpAux: [1, 0, 1, 1, 2]
  };
  const DAYS_DONE_IN_LAST_WEEK = 1;
  const WEEKS_DONE = 5;
  const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

  function build(defaults) {
    const s = JSON.parse(JSON.stringify(defaults));
    s.config.frequency = '3x';
    s.config.sets = 4;
    // No on-ramp in the demo, so every target is the workbook's own.
    s.config.ramp.enabled = false;
    s.config.mainLiftFloorRir = 0;
    s.config.schedule = ['Mon', 'Wed', 'Fri'];
    for (const slot of E.ALL_SLOTS) {
      s.config.lifts[slot.id] = { name: slot.defaultName, startTm: START[slot.id], sets: null };
    }

    // Week 1 began on the Monday five weeks before this one.
    const monday = new Date();
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7) - 7 * WEEKS_DONE);
    s.cycle.startedOn = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
    s.cycle.currentWeek = WEEKS_DONE + 1;

    // A full plan: upper back and two isolation exercises a day (synthetic).
    const EXTRAS = [
      { upperBack: 'Chest supported rows', accessories: [
        { name: 'Cable curls', sets: 3, reps: '10–15', muscles: ['Biceps'], w: 15 },
        { name: 'Calf raises', sets: 3, reps: '10–15', muscles: ['Calves'], w: 60 }] },
      { upperBack: 'Pull-ups', accessories: [
        { name: 'Lateral raises', sets: 3, reps: '12–20', muscles: ['Shoulders'], w: 10 },
        { name: 'Triceps pushdowns', sets: 3, reps: '10–15', muscles: ['Triceps'], w: 25 }] },
      { upperBack: 'Barbell rows', accessories: [
        { name: 'Hammer curls', sets: 3, reps: '8–12', muscles: ['Biceps'], w: 14 },
        { name: 'Cable crunches', sets: 3, reps: '10–15', muscles: ['Core'], w: 30 }] }
    ];
    s.config.extras = EXTRAS.map((x) => ({ upperBack: x.upperBack, accessories: x.accessories.map(({ w, ...a }) => a) }));

    const split = E.SPLITS['3x'];
    const tm = { ...START };
    for (let w = 1; w <= WEEKS_DONE + 1; w++) {
      split.forEach((day, d) => {
        if (w === WEEKS_DONE + 1 && d >= DAYS_DONE_IN_LAST_WEEK) return;
        const t0 = new Date(monday);
        t0.setDate(t0.getDate() + (w - 1) * 7 + WD[s.config.schedule[d]]);
        t0.setHours(18, 0, 0, 0);
        let t = t0.getTime();
        const tick = () => (t += 3 * 60000);
        const session = { startedAt: t, finishedAt: null, lifts: {}, upperBack: null, accessories: [], notes: '' };
        for (const id of day.lifts) {
          const isAux = !E.isMainLift(id);
          const plan = E.prescribe({ trainingMax: tm[id], week: w, isAux, sets: 4, rounding: 2.5 });
          const sets = plan.sets.map((p) => {
            let reps = p.targetReps;
            if (p.kind === 'repout') reps = Math.max(1, p.targetReps + OVER[id][(w - 1) % 5]);
            return { weight: p.weight, reps, done: true, at: tick() };
          });
          session.lifts[id] = { sets, single8: null, notes: '' };
          const last = plan.sets[plan.sets.length - 1];
          if (last.kind === 'repout') {
            tm[id] = E.nextTrainingMax({ trainingMax: tm[id], week: w, repsAchieved: sets[sets.length - 1].reps, repOutTarget: last.targetReps }).trainingMax;
          }
        }
        const ubName = EXTRAS[d].upperBack;
        const ubWeight = ubName === 'Pull-ups' ? 0 : 50 + 2.5 * (w - 1);
        session.upperBack = {
          name: ubName,
          sets: [0, 1, 2].map((i) => ({ weight: ubWeight, reps: 10 - i + (w % 2), done: true, at: tick() }))
        };
        for (const a of EXTRAS[d].accessories) {
          session.accessories.push({
            name: a.name, target: a.reps, planned: true,
            sets: [0, 1, 2].map((i) => ({ weight: a.w + (w > 3 ? 2.5 : 0), reps: 12 - i + Math.min(3, w - 1), done: true, at: tick() }))
          });
        }
        session.planSig = JSON.stringify(s.config.extras[d]);
        session.finishedAt = tick();
        if (w === 3 && d === 2) session.notes = 'Grip went before the legs on the last set.';
        s.sessions[`${w}-${d}`] = session;
      });
    }
    return s;
  }

  class DemoStore {
    constructor() { this.serverUrl = ''; this.listeners = new Set(); this.state = null; }
    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    status() {
      return { configured: false, online: true, pending: 0, syncing: false, lastSyncAt: null, error: null, needsSignIn: false };
    }
    async init(defaults) {
      this.defaults = defaults;
      // #onboarding opens the demo as a brand-new user would see it.
      this.state = location.hash === '#onboarding' ? JSON.parse(JSON.stringify(defaults)) : build(defaults);
      return this.state;
    }
    async persist(state) { this.state = state; }
    async sync() { return null; }
    toState() { return this.state; }
    exportAll() { return { demo: true, state: this.state }; }
    async importAll() { throw new Error('Import is off in the demo.'); }
    // Reset starts from scratch, as on a new phone, so setup and every program can be tried.
    async wipeLocal() { this.state = JSON.parse(JSON.stringify(this.defaults)); }
    async setServerUrl(url) { this.serverUrl = ''; }
    async testServer() { throw new Error('The demo has no server.'); }
  }

  window.SBSStore.Store = DemoStore;

  /* A demo-only switch on Home: start setup from scratch, or bring the
     made-up log back. app.js's top-level bindings (state, view, render...)
     are shared script globals, so this needs no hook in the real app. */
  function demoSwitch() {
    const b = document.createElement('button');
    b.className = 'demo-switch';
    b.type = 'button';
    document.body.appendChild(b);
    const fresh = () => typeof state !== 'undefined' && !state.cycle.startedOn && !isConfigured();
    const sync = () => {
      const show = typeof view !== 'undefined' && view === 'home' && !document.body.classList.contains('dragging');
      b.hidden = !show;
      b.textContent = fresh() ? 'Demo · sample log' : 'Demo · start setup from scratch';
      // In setup it sits small at the top, clear of the content and of drag targets.
      b.classList.toggle('top', !state.cycle.startedOn);
    };
    b.addEventListener('click', async () => {
      if (fresh()) {
        state = seedLifts(build(store.defaults));
      } else {
        await store.wipeLocal();
        state = seedLifts(defaultState());
        setupStep = 0;
      }
      store.state = state;
      viewWeek = null; view = 'home';
      invalidateTm(); render(); window.scrollTo(0, 0); sync();
    });
    setInterval(sync, 400);
    sync();
  }
  // preview.html has this switch beside the phone, where it covers nothing.
  if (window.top !== window) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', demoSwitch);
  else demoSwitch();
})();
