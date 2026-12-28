/* ============================================================================
   Week 0: one getting-started workout before the program begins.

   For a first day back. Every lift climbs in small jumps until a set ends with
   about three reps left. That gauge set is the last one, and it can seed the
   starting max of the lift.

   It is filed as session "0-0" (later cycles "cN:0-0"), with its exercises as
   accessories. Everything that works out weights reads weeks 1 and up, so it
   never moves a training max on its own, and the server needs no change.

   Sources (Stronger By Science):
   - "Strategies for returning to training": a smaller "week zero" before the
     block, with fewer sets and a lower RPE; after a long break even one set.
   - "Risks of returning": 5 to 8 reps, adjust the weight to about 3 reps in
     reserve, and do not test maxes right away.
   The choice of exercises, the weights and the rest times are this app's own.

   Loaded before app.js, whose globals it only uses when called.
   ========================================================================= */
'use strict';

const WEEK0_LEFT = 3;
const WEEK0_SRC = [
  ['Strategies for returning to training', 'https://www.strongerbyscience.com/strategies-returning-to-training/'],
  ['Risks of returning', 'https://www.strongerbyscience.com/risks-of-returning/']
];
// Weights in kg; `up` is the jump after the last one. `slot` is the lift whose
// starting max the gauge set can fill in, if the plan has that same exercise.
const WEEK0_PLAN = [
  { name: 'Bench press', does: 'Chest', color: 'blue', reps: 8, rest: 120, ladder: [20, 30, 40, 50], up: 5, slot: 'bench', same: /^(barbell )?bench( press)?$/i },
  { name: 'Seated cable row', does: 'Back', color: 'purple', reps: 8, rest: 120, ladder: [20, 30, 40], up: 5 },
  { name: 'Overhead press', does: 'Shoulders', color: 'yellow', reps: 8, rest: 120, ladder: [20, 25, 30], up: 2.5, slot: 'ohp', same: /^(ohp|(barbell )?overhead press)$/i },
  { name: 'Lat pulldown', does: 'Lats', color: 'purple', reps: 8, rest: 120, ladder: [25, 35, 45], up: 5 },
  { name: 'Dumbbell curl', does: 'Biceps, per hand', color: 'teal', reps: 12, rest: 60, ladder: [6, 8], up: 2, max: 2 },
  { name: 'Cable pushdown', does: 'Triceps', color: 'teal', reps: 12, rest: 60, ladder: [10, 15], up: 5, max: 2 },
  { name: 'Plank', does: 'Core', color: 'teal', hold: [20, 25, 30], rest: 60, max: 2 }
];

let week0Open = null;       // name of the open exercise; '' = all folded

const week0Session = () => state.sessions[sessionKey(0, 0)] || null;
const week0Holder = (x) => week0Session()?.accessories?.find((a) => a.name === x.name) || null;
const week0Sets = (x) => (week0Holder(x)?.sets || []).filter((s) => s.done);
const week0Started = () => WEEK0_PLAN.some((x) => week0Sets(x).length);
const week0Active = () => week0Started() && !week0Session().finishedAt
  && Date.now() - lastLogged(week0Session()) < RECENT_MS;
/** Once the program has begun, starting maxes are no longer week 0's to set. */
const programBegun = () => cycleSessions().some((c) => c.week > 0 && sessionStarted(c.week, c.dayIndex));

function week0Ensure(x) {
  const session = ensureSession(0, 0);
  let h = session.accessories.find((a) => a.name === x.name);
  if (!h) { h = { name: x.name, sets: [] }; session.accessories.push(h); }
  return h;
}

const week0Unit = (kg) => (state.profile.units === 'lb' ? E.mround(kg * 2.2046, 5) : kg);

/** The next weight: the first planned one above the last set, else one more jump.
    On a machine whose weights were entered, the one it has nearest to that. */
function week0Next(x) {
  if (x.hold) return 0;
  const sets = week0Sets(x);
  const last = sets.length ? Number(sets[sets.length - 1].weight) : null;
  const step = Math.max(week0Unit(x.up), 1);
  const plan = x.ladder.map(week0Unit).find((w) => last == null || w > last) ?? last + step;
  const own = stackOf(x.name, freeImplement(x.name));
  if (!own) return plan;
  if (last == null) return E.stackNearest(plan, own) ?? (plan < own[0] ? own[0] : plan);
  const near = E.stackNearest(plan, own) ?? plan;
  return near > last ? near : E.stackMove(last, own, 1, step);
}

const week0Gauge = (x) => (x.hold ? null : week0Sets(x).find((s) => s.rir != null && s.rir <= WEEK0_LEFT) || null);
const week0Done = (x) => !!week0Holder(x)?.skipped || !!week0Gauge(x) || (!!x.max && week0Sets(x).length >= x.max);

/** Same estimate as "Estimate a max": Epley, then 90%, from the reps really done. */
const week0Max = (s) => E.mround(E.estimateOneRepMax(Number(s.weight), Number(s.reps)) * 0.9, state.profile.rounding);

function openWeek0() {
  primeAudio();
  week0Open = null;
  view = 'week0';
  render();
  window.scrollTo(0, 0);
}

/** The way in, on Home and in setup, until the program begins. */
function week0Card() {
  if (programBegun()) return null;
  const finished = !!week0Session()?.finishedAt;
  const started = week0Started();
  const card = el('section', 'card week0-card');
  card.appendChild(el('h2', 'card-title', 'Week 0: getting started'));
  card.appendChild(el('div', 'card-note', finished
    ? 'Done. Your gauge sets can fill in your starting maxes.'
    : started ? `${WEEK0_PLAN.filter(week0Done).length} of ${WEEK0_PLAN.length} exercises done.`
      : 'First day back? One easy upper body workout that finds your starting weights. No max testing.'));
  card.appendChild(btn('btn ghost block', finished ? 'See results' : started ? 'Continue week 0' : 'Open week 0', openWeek0));
  return card;
}

function renderWeek0(root) {
  const session = week0Session();
  const finished = !!session?.finishedAt;
  const next = finished ? null : WEEK0_PLAN.find((x) => !week0Done(x));
  if (week0Open == null) week0Open = next ? next.name : '';

  const bar = el('div', 'topbar');
  const back = btn('round-btn', null, () => { view = 'home'; render(); window.scrollTo(0, 0); });
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back');
  bar.append(back, el('span', `topbar-note ${finished ? 'past' : week0Active() ? 'live' : 'idle'}`,
    finished ? 'Finished' : week0Active() ? 'Active' : week0Started() ? 'Not finished' : 'Not started'),
  el('span', 'spacer'), syncPillButton());
  root.appendChild(bar);

  const head = el('div', 'page-head');
  head.appendChild(el('h1', null, 'Getting started'));
  head.appendChild(el('div', 'page-sub', 'Week 0, upper body'));
  root.appendChild(head);

  if (finished) root.appendChild(week0Results());
  root.appendChild(week0Rules());

  const list = el('div', 'ex-stack');
  for (const x of WEEK0_PLAN) list.appendChild(week0Exercise(x));
  root.appendChild(list);

  if (!finished && week0Started()) {
    root.appendChild(btn(next ? 'btn ghost block' : 'btn cta', next ? 'Finish early' : 'Finish week 0', () => {
      week0Session().finishedAt = Date.now();
      week0Open = '';
      stopRest();
      save();
      render();
      window.scrollTo(0, 0);
    }));
  } else if (finished) {
    root.appendChild(btn('btn ghost block', 'Continue this workout', () => {
      week0Session().finishedAt = null;
      week0Open = null;
      save();
      render();
    }));
  }
}

function week0Rules() {
  const card = el('section', 'card week0-rules');
  card.appendChild(el('h2', 'card-title', `Stop at ${WEEK0_LEFT} reps left`));
  card.appendChild(el('p', null, `After each set, ask how many more you could have done. More than ${WEEK0_LEFT}: go up to the next weight. `
    + `About ${WEEK0_LEFT}: that is your gauge set, and the exercise is done.`));
  const more = el('details');
  more.open = !week0Started();
  more.appendChild(el('summary', null, 'More instructions'));
  const ul = el('ul');
  for (const t of [
    'Lower the weight slowly. Never go to failure.',
    'Do no extra sets after the gauge set..',
    'The weights are guesses. Change one before you log it if it looks wrong for you. On a machine, tap the stack to choose the weights it has.',
    'Rest 2 minutes on the first four exercises and 1 minute on the rest. The timer starts by itself.',
    'Curls, pushdowns and planks: 2 sets at most.',
    'Short on time or tired? Stop after the first four.',
    'Overhead press comes after bench, so expect a slightly low number. That is fine.',
    'Sharp pain: stop that exercise.',
    'Start week 1 in 2 or 3 days, once the soreness has eased.'
  ]) ul.appendChild(el('li', null, t));
  more.appendChild(ul);
  const src = el('p', 'muted small');
  src.innerHTML = `The easy first week, the ${WEEK0_LEFT} reps in reserve and not testing maxes come from Stronger By Science: `
    + `${WEEK0_SRC.map(([t, u]) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`).join(' and ')}. The exercises, weights and rest times are this app's own.`;
  more.appendChild(src);
  card.appendChild(more);
  return card;
}

function week0Sub(x) {
  const sets = week0Sets(x);
  const gauge = week0Gauge(x);
  if (gauge) return `Gauge set: ${gauge.reps} × ${fmtWeight(gauge.weight)}, ${gauge.rir} left`;
  if (week0Holder(x)?.skipped) return 'Skipped';
  if (week0Done(x)) return x.hold ? sets.map((s) => `${s.reps} s`).join(', ') : `${sets.length} sets, enough for today`;
  if (sets.length) return x.hold ? 'One more set' : `Next: ${x.reps} × ${fmtWeight(week0Next(x))}`;
  return `${x.does} · ${x.hold ? `2 × ${x.hold[0]} to ${x.hold[x.hold.length - 1]} s` : `sets of ${x.reps}, from ${fmtWeight(week0Next(x))}`}`;
}

function week0Exercise(x) {
  const open = week0Open === x.name;
  const done = week0Done(x);
  const sets = week0Sets(x);
  const card = el('section', `card ex-card${open ? ' open' : ''}${done ? ' is-done' : ''}`);
  card.dataset.item = `week0:${x.name}`;
  const head = btn('ex-card-head', null, () => { week0Open = open ? '' : x.name; render(); });
  head.setAttribute('aria-expanded', String(open));
  head.appendChild(avatar(x.name, x.color, done ? 1 : 0, null, freeImplement(x.name)));
  const text = el('span', 'grow');
  text.innerHTML = `<b>${esc(x.name)}</b><span>${esc(week0Sub(x))}</span>`;
  head.appendChild(text);
  if (done && !week0Holder(x)?.skipped) {
    const ok = el('span', 'ex-ok');
    ok.innerHTML = ICONS.check;
    head.appendChild(ok);
  }
  const chev = el('span', `chev${open ? ' up' : ''}`);
  chev.innerHTML = ICONS.chevron;
  head.appendChild(chev);
  card.appendChild(head);
  if (!open) return card;

  const body = el('div', 'ex-card-body');
  if (!x.hold) {
    const strip = loadStrip(x.name, freeImplement(x.name), done && sets.length ? sets[sets.length - 1].weight : week0Next(x));
    if (strip) body.appendChild(strip);
  }
  const list = el('section', `sets-list c-${x.color}`);
  sets.forEach((s, i) => list.appendChild(week0Row(x, s, i)));
  if (!done) list.appendChild(week0Row(x, null, sets.length));
  body.appendChild(list);

  if (week0Gauge(x)) body.appendChild(el('div', 'card-note', 'That is your gauge set. No more sets here.'));
  else if (!done) {
    body.appendChild(el('div', 'card-note', x.hold ? 'Stop well before you start shaking.'
      : `Stop at the first set with about ${WEEK0_LEFT} reps left${x.max ? `, ${x.max} sets at most` : ''}.`));
    if (!sets.length) {
      const row = el('div', 'ex-actions');
      row.appendChild(btn('chip-btn', 'Skip this exercise', () => {
        week0Ensure(x).skipped = true;
        week0Open = null;
        save();
        render();
      }));
      body.appendChild(row);
    }
  } else if (week0Holder(x)?.skipped) {
    body.appendChild(btn('chip-btn', 'Do it after all', () => { week0Ensure(x).skipped = false; save(); render(); }));
  }
  card.appendChild(body);
  return card;
}

/** One set. A logged one, or (s = null) the one to do now. */
function week0Row(x, s, i) {
  const edit = () => (x.hold ? week0HoldSheet(x, s) : week0SetSheet(x, s, i));
  const gauge = s && week0Gauge(x) === s;
  const reps = x.hold ? (s ? `${s.reps} s` : `${x.hold[0]}–${x.hold[x.hold.length - 1]} s`) : String(s ? s.reps : x.reps);
  const row = setRow({
    id: `week0:${x.name}:${i}`,
    label: gauge ? 'Gauge set' : `Set ${i + 1}`,
    reps: { circle: s ? String(s.reps) : x.hold ? 'Log' : String(x.reps), text: reps },
    weight: x.hold ? 'BW' : fmtNum(s ? s.weight : week0Next(x)),
    sub: x.hold ? '' : s ? `${s.rir === 8 ? '8+' : s.rir} reps left` : 'Then say how many reps were left',
    state: s ? 'done' : 'next',
    onTap: edit,
    onOptions: edit,
    onDelete: s ? () => week0Remove(x, s) : null
  });
  row.querySelector('.set-circle').setAttribute('aria-label', s ? `Set ${i + 1} of ${x.name}: change it` : `Log set ${i + 1} of ${x.name}`);
  return row;
}

function week0Log(x, s, values) {
  const h = week0Ensure(x);
  if (s) Object.assign(s, values);
  else {
    const session = week0Session();
    const at = Date.now();
    h.sets.push({ ...values, done: true, at });
    h.skipped = false;
    if (!session.startedAt) session.startedAt = at;
    if (!session.finishedAt) {
      startRest({ exerciseKind: 'accessory', setKind: 'normal', liftName: x.name, setNo: week0Sets(x).length });
      rest.manualTarget = x.rest;
      keepRest();
      renderRestBar();
    }
    // Finished: fold it and open the next one still to do.
    if (week0Done(x)) week0Open = null;
  }
  save();
  render();
}

function week0Remove(x, s) {
  const h = week0Ensure(x);
  h.sets = h.sets.filter((o) => o !== s);
  save();
  render();
}

function week0SetSheet(x, s, i) {
  openSetEditor({
    eyebrow: `Set ${i + 1}`,
    title: x.name,
    lead: `${x.does}. Stop at the first set with about ${WEEK0_LEFT} reps left.`,
    weight: s ? s.weight : week0Next(x),
    step: week0Unit(x.up),
    stack: stackOf(x.name, freeImplement(x.name)),
    reps: s ? s.reps : x.reps,
    targetReps: x.reps,
    done: !!s,
    review: true,
    rir: {
      target: WEEK0_LEFT,
      value: s ? s.rir : null,
      unit: 'left',
      preview: (left) => {
        if (left == null) return '<span class="delta flat">?</span><div><b>How many more could you have done?</b><span>It decides if you go up.</span></div>';
        if (left > WEEK0_LEFT) {
          const last = x.max && i + 1 >= x.max;
          return `<span class="delta up">${last ? '✓' : '↑'}</span><div><b>${last ? 'Enough for today' : 'Go up'}</b><span>${last ? `${x.max} sets is the most for this one.` : 'Still easy. Next set is heavier.'}</span></div>`;
        }
        return `<span class="delta flat">✓</span><div><b>${left === WEEK0_LEFT ? 'That is your gauge set' : 'Stop here'}</b><span>${left === WEEK0_LEFT ? 'No more sets of this exercise.' : 'Heavier than needed. No more sets of this exercise.'}</span></div>`;
      }
    },
    onLog: (weight, reps, rir) => week0Log(x, s, { weight, reps, rir }),
    onClear: () => week0Remove(x, s)
  });
}

function week0HoldSheet(x, s) {
  pickerSheet(`${x.name}: how long?`, x.hold.map((n) => ({ value: n, label: `${n} seconds` })), s ? s.reps : null,
    (n) => week0Log(x, s, { weight: 0, reps: n }), 'Stop well before you start shaking.');
}

/** What the gauge sets say, and one tap to use them. Never applied by itself. */
function week0Results() {
  const card = el('section', 'card week0-results');
  card.appendChild(el('h2', 'card-title', 'Your gauge sets'));
  const found = WEEK0_PLAN.filter(week0Gauge);
  if (!found.length) {
    card.appendChild(el('div', 'card-note', `No set ended with ${WEEK0_LEFT} reps left or fewer, so there is nothing to estimate from yet.`));
    return card;
  }
  let maxes = false;
  for (const x of found) {
    const s = week0Gauge(x);
    const lift = x.slot && !isNovice() ? state.config.lifts[x.slot] : null;
    const row = el('div', 'list-row static');
    const text = el('span', 'grow');
    const did = `${s.reps} × ${fmtWeight(s.weight)}, ${s.rir} left`;
    row.appendChild(text);
    if (lift && x.same.test(lift.name)) {
      const max = week0Max(s);
      const now = Number(lift.startTm) || 0;
      maxes = true;
      text.innerHTML = `<b>${esc(x.name)}</b><span>${esc(did)}</span><span>Starting max ${esc(fmtWeight(max))}${now && now !== max ? `, now ${esc(fmtWeight(now))}` : ''}</span>`;
      if (now === max) row.appendChild(el('span', 'list-count', 'In use ✓'));
      else if (!programBegun() && max > 0) {
        const use = btn('chip-btn on', `Use ${fmtNum(max)}`, () => {
          const before = lift.startTm;
          const put = (v) => { state.config.lifts[x.slot].startTm = v; invalidateTm(); save(); render(); };
          put(max);
          undoToast(`${x.name}: starting max ${fmtWeight(max)}`, () => put(before));
        });
        use.setAttribute('aria-label', `Use ${fmtWeight(max)} as starting max for ${x.name}`);
        row.appendChild(use);
      }
    } else {
      text.innerHTML = `<b>${esc(x.name)}</b><span>${esc(did)}</span>`;
    }
    card.appendChild(row);
  }
  card.appendChild(el('div', 'card-note', `${maxes ? 'Starting maxes are low on purpose: 90% of the estimate from the reps you did, not the ones you had left. The program raises them when you beat its rep targets. ' : ''}`
    + 'For exercises without a max, start from the gauge weight.'));
  return card;
}
