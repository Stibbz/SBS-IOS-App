/* ============================================================================
   New design (trial) - runs next to the current one, off by default.

   Settings -> New design (trial) turns it on for this device only, and every
   change below has its own switch. Nothing here touches the training log's
   format, the engine or sync: it wraps the app's own render and sheet
   functions, lets them do their work, then dresses the result. The choice
   lives in localStorage, never in the log.

   When a change is accepted it should move into app.js/styles.css and leave
   this file; when one is rejected its block here can simply go.
   ========================================================================= */
(function () {
  'use strict';

  const CHANGES = [
    ['look', 'Rack steel and oak', 'Calm grey-green surfaces, one accent colour kept for actions, sentence case'],
    ['hero', 'Your first lift, loaded', 'Home opens on the day and a drawing of what to load first'],
    ['dock', 'Pinned log button', 'The next set stays under your thumb, with workout progress above it'],
    ['back', 'Back means back', 'Same page, same scroll position, also after a swipe or refresh'],
    ['desktop', 'Desktop layout', 'Side menu and columns on wide screens'],
    ['find', 'Find a workout', 'Search and filter logged workouts by exercise, typos allowed'],
    ['hold', 'Safer deletes', 'Clear, remove and reset need a hold or two taps'],
    ['motion', 'Motion that explains', 'Cards grow into pages, sheets drag down, the tab line slides'],
    ['forms', 'Kinder forms', 'Notes save while you type, exercise names fix their typos'],
    ['access', 'Easier to read and tap', '44 px targets, stronger grey text, plain words, full keyboard use']
  ];
  const IDS = CHANGES.map((c) => c[0]);
  const KEY = 'sbs.ux';
  const ROOT = document.documentElement;

  let cfg = { on: false, off: [], accent: 'oak', del: 'hold' };
  const read = (area, key) => { try { return JSON.parse(window[area].getItem(key)); } catch { return null; } };
  const write = (area, key, value) => {
    try { if (value == null) window[area].removeItem(key); else window[area].setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  };
  Object.assign(cfg, read('localStorage', KEY) || {});

  const on = (id) => cfg.on && !cfg.off.includes(id);
  const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const moving = () => on('motion') && !calm();
  const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

  function applyFlags() {
    ROOT.dataset.ux = IDS.filter(on).join(' ');
    ROOT.dataset.uxAccent = cfg.accent;
    const sheet = $('#sheet');
    if (sheet) sheet.inert = on('access') && !sheet.classList.contains('open');
    if (!on('access')) setBackgroundInert(false);
    if (!on('dock')) hideDock();
  }

  /* ---------- Where you are, and the way back ---------------------------- */

  const stack = [];
  let tabTap = false;
  let ignorePop = 0;
  const ownsHistory = window.top === window && location.protocol.startsWith('http');

  function signature() {
    if (view === 'today') return `today:${currentWeek()}-${activeDay}`;
    if (view === 'exercise') return `exercise:${currentWeek()}-${activeDay}:${activeItem}`;
    if (view === 'lift') return `lift:${activeLift}`;
    if (view === 'summary') return `summary:${summaryKey?.week}-${summaryKey?.dayIndex}`;
    if (view === 'review') return `review:${reviewOf}`;
    return view;
  }
  const snapshot = () => ({ view, activeDay, viewWeek, activeItem, activeLift, summaryKey, summaryReturn, reviewOf });
  function restoreSnapshot(s) {
    ({ view, activeDay, viewWeek, activeItem, activeLift, summaryKey, summaryReturn, reviewOf } = s);
    // The week on screen is also the week a set is logged into.
    if (viewWeek) state.cycle.currentWeek = viewWeek;
  }

  /** Follow the page the app just drew. Returns the scroll position to put back, if any. */
  function track(leftAt) {
    const sig = signature();
    const top = stack[stack.length - 1];
    const tapped = tabTap;
    tabTap = false;
    if (!top) { stack.push({ sig, snap: snapshot(), y: 0 }); return null; }
    if (top.sig === sig) { top.snap = snapshot(); return null; }
    top.y = leftAt;
    let i = stack.length - 1;
    while (i >= 0 && stack[i].sig !== sig) i--;
    if (i >= 0) {
      const steps = stack.length - 1 - i;
      stack.length = i + 1;
      stack[i].snap = snapshot();
      if (ownsHistory && on('back')) { ignorePop++; history.go(-steps); }
      return tapped ? 0 : stack[i].y;
    }
    stack.push({ sig, snap: snapshot(), y: 0 });
    if (ownsHistory && on('back')) history.pushState({ ux: stack.length }, '');
    return null;
  }

  function goBack(to = stack.length - 1) {
    if (to < 1 || stack.length < 2) return false;
    restoreSnapshot(stack[to - 1].snap);
    render();
    return true;
  }

  window.addEventListener('popstate', (ev) => {
    if (!on('back')) return;
    if (ignorePop) { ignorePop--; return; }
    const at = ev.state?.ux || 1;
    if (at > stack.length) { ignorePop++; history.go(stack.length - at); return; }
    if (at === stack.length) return;
    if ($('#sheet').classList.contains('open')) {
      closeSheet();
      history.pushState({ ux: stack.length }, '');
      return;
    }
    // The browser has already moved, so take the entries off without a second go().
    const target = stack[at - 1];
    const y = target.y;
    stack.length = at;
    restoreSnapshot(target.snap);
    render();
    queueMicrotask(() => window.scrollTo(0, y));
  });

  // The page's own back arrows go to a fixed place at the top. Send them where you came from.
  document.addEventListener('click', (ev) => {
    if (!cfg.on) return;
    if (ev.target.closest('#nav button:not(.nav-go)')) tabTap = true;
    if (!on('back')) return;
    if (ev.target.closest('.topbar .round-btn[aria-label^="Back"]') && goBack()) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, true);

  // A refresh, or iOS dropping the app mid-workout, reopens the same page.
  const PLACE = 'sbs.ux.place';
  function rememberPlace() {
    if (!on('back') || !stack.length) return;
    const place = { snap: snapshot(), y: window.scrollY, at: Date.now() };
    write('sessionStorage', PLACE, place);
    const live = view === 'today' && state.sessions[sessionKey(currentWeek(), activeDay)];
    write('localStorage', PLACE, live && live.startedAt && !live.finishedAt ? place : null);
  }
  window.addEventListener('pagehide', rememberPlace);
  document.addEventListener('visibilitychange', () => { if (document.hidden) rememberPlace(); });

  let resumed = false;
  function resume() {
    if (resumed) return null;
    resumed = true;
    if (!on('back')) return null;
    if (ownsHistory) history.replaceState({ ux: 1 }, '');
    const fresh = read('sessionStorage', PLACE);
    const live = read('localStorage', PLACE);
    const place = fresh || (live && Date.now() - live.at < 3 * 3600000 ? live : null);
    if (!place?.snap?.view || place.snap.view === 'home') return null;
    if (place.snap.view === 'lift' && !state.config.lifts[place.snap.activeLift]) return null;
    stack.push({ sig: 'home', snap: snapshot(), y: 0 });
    restoreSnapshot(place.snap);
    return place.y;
  }

  /* ---------- Drawing the page ------------------------------------------- */

  const baseRender = render;
  let lastView = null;

  render = function renderWithTrial() {
    if (!cfg.on) {
      baseRender();
      if (view === 'settings') trialCard();
      return;
    }
    let before = null;
    let resumeAt = null;
    try {
      if (!stack.length && state.cycle.startedOn) resumeAt = resume();
      before = capture();
    } catch (err) { console.error('New design: could not read the page.', err); }
    baseRender();
    // Dressing the page must never stand between you and logging a set.
    try { dress(before, resumeAt); } catch (err) { console.error('New design: could not dress the page.', err); }
  };

  function capture() {
    const app = $('#app');
    const rects = new Map();
    for (const n of app.querySelectorAll('[data-item], [data-shared]')) rects.set(n.dataset.item || n.dataset.shared, n.getBoundingClientRect());
    const switches = new Map();
    for (const n of app.querySelectorAll('.switch')) switches.set(n.getAttribute('aria-label'), n.getAttribute('aria-checked'));
    const a = document.activeElement;
    const focus = a && a !== document.body && (app.contains(a) || $('#nav').contains(a) || dock?.contains(a))
      ? { label: a.getAttribute('aria-label'), text: a.textContent, item: a.closest('[data-item]')?.dataset.item, set: a.matches('.set-circle, .set-body'), dock: !!dock?.contains(a) }
      : null;
    return {
      y: window.scrollY, rects, switches, focus, view: lastView,
      open: app.querySelector('.ex-card.open')?.dataset.item,
      done: app.querySelectorAll('.set.is-done').length,
      tab: tabRect()
    };
  }

  function dress(before, resumeAt) {
    const app = $('#app');
    ROOT.dataset.view = isConfigured() && state.cycle.startedOn ? view : 'setup';
    if (ROOT.dataset.view === 'setup') { hideDock(); return; }
    let y = track(before ? before.y : 0);
    if (resumeAt != null) y = resumeAt;

    tagShared(app);
    if (on('look')) dressLook(app);
    if (on('hero') && view === 'home') dressHome(app);
    if (on('find') && view === 'history') dressHistory(app);
    if (on('forms')) dressNotes(app);
    if (on('access')) plainWords(app);
    dressNav();
    if (on('desktop') && WIDE.matches) columns(app);
    if (on('dock')) drawDock(); else hideDock();
    if (view === 'settings') trialCard();

    const changed = before && before.view !== null && before.view !== signature();
    lastView = signature();
    // The app's own handlers scroll to the top right after drawing. This runs
    // when they are finished and before the screen is painted.
    queueMicrotask(() => {
      if (on('back') && y != null) window.scrollTo(0, y);
      if (before) {
        if (on('access')) keepFocus(before.focus);
        if (moving()) animate(before, changed);
      }
    });
  }

  /* ---------- Look -------------------------------------------------------- */

  function dressLook(app) {
    // A change that rounds to nothing is no change: not "-0.0%" with a red bar.
    for (const v of app.querySelectorAll('.change-val')) {
      if (/^[+-]?0\.0%$/.test(v.textContent)) {
        v.textContent = '0.0%';
        v.parentNode.querySelector('.change-track i')?.classList.remove('neg');
      }
    }
  }

  function plainWords(app) {
    const spots = app.querySelectorAll('.ex-meta, .page-sub, .hero-stat .eyebrow, .change-item-foot, .stat-row span, .sbs-prev');
    for (const spot of spots) {
      for (const n of spot.childNodes) {
        if (n.nodeType === 3 && /\bTM\b/.test(n.data)) n.data = n.data.replace(/^TM\b/, 'Training max').replace(/\bTM\b/g, 'training max');
      }
    }
  }

  /* ---------- Home: the day, and what to load first ----------------------- */

  function dressHome(app) {
    const next = nextWorkout();
    const card = app.querySelector('.next-card');
    const title = card?.querySelector('.next-title');
    if (!next || !title) return;
    const day = days()[next.dayIndex];
    const when = whenLabel(scheduleDate(next.week, next.dayIndex));
    const head = app.querySelector('.page-head');
    const tag = when.tag.charAt(0) + when.tag.slice(1).toLowerCase();
    head.querySelector('h1').textContent = day.name;
    head.querySelector('.page-eyebrow')?.remove();
    const about = card.querySelector('.next-top .small')?.textContent.split(' · ').pop() || '';
    head.appendChild(el('div', 'page-sub', [next.inProgress ? 'In progress' : tag, `week ${next.week} of ${E.TOTAL_WEEKS}`, about].filter(Boolean).join(', ')));
    card.querySelector('.next-top').remove();
    title.remove();

    for (const id of day.lifts) {
      const weight = liftPlan(id, next.week).weight;
      const pic = loadPicture(implementOf(id), weight);
      if (!pic) continue;
      const box = el('div', 'ux-load');
      box.setAttribute('role', 'img');
      const line = loadLine(implementOf(id), weight);
      box.setAttribute('aria-label', `Load first: ${liftPlan(id, next.week).liftName}, ${fmtWeight(weight)}, ${line}`);
      box.innerHTML = `${pic}<span class="ux-load-text">Load first <b>${esc(line)}</b></span>`;
      card.prepend(box);
      break;
    }
  }

  function loadLine(implement, weight) {
    if (implement !== 'barbell') return loadingNote(weight, implement);
    const { plates } = E.platesFor(weight, state.profile.barWeight, state.profile.plates);
    const kinds = [...new Set(plates)].map((p) => [plates.filter((x) => x === p).length, p]);
    return plates.length ? `${kinds.map(([n, p]) => (n > 1 ? `${n} × ${p}` : p)).join(' + ')} per side` : 'empty bar';
  }

  /* Drawn to scale-ish on a 720 x 170 scene whose right edge is the one that
     always shows. Vector throughout, so it is as sharp as the text on it. */
  function loadPicture(implement, weight) {
    const w = Number(weight) || 0;
    const defs = '<defs>'
      + '<linearGradient id="uxWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c3734"/><stop offset="1" stop-color="#1a211f"/></linearGradient>'
      + '<linearGradient id="uxSteel" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8d9694"/><stop offset=".22" stop-color="#eef2f0"/><stop offset=".5" stop-color="#9aa3a0"/><stop offset="1" stop-color="#3f4745"/></linearGradient>'
      + '<linearGradient id="uxRound" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".12"/><stop offset=".16" stop-color="#fff" stop-opacity=".38"/><stop offset=".42" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".58"/></linearGradient>'
      + '<linearGradient id="uxPost" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#4a5753"/><stop offset=".3" stop-color="#3a4541"/><stop offset="1" stop-color="#222a28"/></linearGradient>'
      + '<linearGradient id="uxOak" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d9ac74"/><stop offset=".18" stop-color="#b98a55"/><stop offset="1" stop-color="#7d5a35"/></linearGradient>'
      + '<pattern id="uxKnurl" width="3" height="3" patternUnits="userSpaceOnUse"><path d="M0 0 3 3M3 0 0 3" stroke="#20282a" stroke-opacity=".6" stroke-width=".55"/></pattern>'
      + '</defs>';
    let thing = '';
    if (implement === 'barbell') thing = barScene(w);
    else if (implement === 'dumbbell') thing = dumbbellScene(w);
    else if (implement === 'machine' || implement === 'cable') thing = stackScene(w);
    if (!thing) return '';
    return `<svg viewBox="0 0 720 170" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">${defs}`
      + `<rect width="720" height="170" fill="url(#uxWall)"/>${thing}</svg>`;
  }

  /** The oak platform: boards with a grain that repeats nowhere you can see. */
  function oak(y, h) {
    let s = `<rect y="${y}" width="720" height="${h}" fill="url(#uxOak)"/>`;
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 26; i++) {
      const gy = y + 3 + rnd() * (h - 4);
      const x = rnd() * 640 - 40;
      const len = 90 + rnd() * 240;
      const bend = (rnd() - 0.5) * 5;
      s += `<path d="M${x.toFixed(0)} ${gy.toFixed(1)}q${(len / 2).toFixed(0)} ${bend.toFixed(1)} ${len.toFixed(0)} 0" fill="none" stroke="#4f3518" stroke-opacity="${(0.18 + rnd() * 0.3).toFixed(2)}" stroke-width="${(0.5 + rnd() * 0.7).toFixed(1)}"/>`;
    }
    for (const x of [96, 268, 431, 612]) s += `<path d="M${x} ${y}v${h}" stroke="#3a2610" stroke-opacity=".65" stroke-width="1.2"/>`;
    return s + `<path d="M0 ${y + 0.6}h720" stroke="#f6d7ab" stroke-opacity=".55"/>`;
  }

  // Edge-on: colour by size as on the set rows, then half height and thickness.
  const PLATE = { 25: [57, 27], 20: [57, 24], 15: [57, 21], 10: [50, 17], 5: [36, 12], 2.5: [29, 9], 1.25: [22, 7], 0.5: [17, 5] };
  const ENAMEL = { 25: '#b9473f', 20: '#3f68b5', 15: '#c9a63f', 10: '#3f8a63', 5: '#d9dcd8', 2.5: '#4d5654', 1.25: '#a9afac', 0.5: '#828a87' };

  function barScene(weight) {
    const kg = state.profile.units === 'kg';
    const list = E.platesFor(weight, state.profile.barWeight, state.profile.plates).plates.slice(0, 7);
    const cy = 88;
    let s = oak(148, 22);
    s += '<ellipse cx="560" cy="150" rx="150" ry="4" fill="#000" opacity=".35"/>';
    // Rack upright and the hook the bar rests in
    s += '<rect x="384" y="0" width="30" height="148" fill="url(#uxPost)"/>';
    for (let y = 10; y < 146; y += 21) s += `<circle cx="399" cy="${y}" r="4" fill="#121716"/><path d="M395.4 ${y + 1.5}a4 4 0 0 0 7.2 0" fill="none" stroke="#6b7a75" stroke-width=".8"/>`;
    // Shaft, knurling, shoulder, sleeve
    s += `<rect x="-10" y="${cy - 4}" width="470" height="8" fill="url(#uxSteel)"/><rect x="60" y="${cy - 4}" width="290" height="8" fill="url(#uxKnurl)"/>`;
    s += `<path d="M380 ${cy + 4}h38v12h-38z" fill="#1b2220"/><path d="M412 ${cy - 9}h6v25h-6z" fill="#2b3431"/>`;
    s += `<rect x="456" y="${cy - 7}" width="230" height="14" rx="1.5" fill="url(#uxSteel)"/><rect x="450" y="${cy - 13}" width="11" height="26" rx="2" fill="url(#uxSteel)"/>`;
    let x = 463;
    list.forEach((p, i) => {
      const k = kg ? p : ({ 45: 20, 35: 15, 25: 10, 10: 5, 5: 2.5, 2.5: 1.25 }[p] ?? 1.25);
      const [r, t] = PLATE[k] || [18, 6];
      const ink = k === 5 || k === 15 ? '#1c2321' : '#fff';
      s += `<g class="ux-plate" style="--i:${i}"><rect x="${x}" y="${cy - r}" width="${t}" height="${r * 2}" rx="${Math.min(4, t / 3)}" fill="${ENAMEL[k] || '#828a87'}"/>`
        + `<rect x="${x}" y="${cy - r}" width="${t}" height="${r * 2}" rx="${Math.min(4, t / 3)}" fill="url(#uxRound)"/>`
        + `<path d="M${x + 1.2} ${cy - r + 4}v${r * 2 - 8}M${x + t - 1.2} ${cy - r + 4}v${r * 2 - 8}" stroke="#fff" stroke-opacity=".2" stroke-width=".9"/>`
        + (t >= 17 ? `<text transform="translate(${x + t / 2 + 4.4} ${cy + 1}) rotate(-90)" text-anchor="middle" fill="${ink}" font-size="13" font-weight="700">${p}</text>` : '')
        + '</g>';
      x += t + 1.5;
    });
    if (list.length) s += `<g class="ux-plate" style="--i:${list.length}"><rect x="${x + 1}" y="${cy - 12}" width="13" height="24" rx="3" fill="#2b3431"/><rect x="${x + 1}" y="${cy - 12}" width="13" height="24" rx="3" fill="url(#uxRound)"/><path d="M${x + 7} ${cy - 12}l7-11" stroke="#59655f" stroke-width="3.4" stroke-linecap="round"/></g>`;
    return s;
  }

  function dumbbellScene(weight) {
    const unit = state.profile.units === 'kg' ? 1 : 0.45;
    const r = Math.max(22, Math.min(46, 16 + Math.sqrt(weight * unit) * 5));
    const head = r * 1.05;
    const one = (cx, i) => {
      const cy = 138 - r;
      const hex = (x) => `<path d="M${x + 5} ${cy - r}h${head - 10}l5 ${r * 0.45}v${r * 1.1}l-5 ${r * 0.45}h-${head - 10}l-5-${r * 0.45}v-${r * 1.1}z" fill="#39423f"/>`
        + `<path d="M${x + 5} ${cy - r}h${head - 10}l5 ${r * 0.45}v${r * 1.1}l-5 ${r * 0.45}h-${head - 10}l-5-${r * 0.45}v-${r * 1.1}z" fill="url(#uxRound)"/>`
        + `<path d="M${x} ${cy - r * 0.55}h${head}" stroke="#fff" stroke-opacity=".16"/>`
        + `<text x="${x + head / 2}" y="${cy + 6}" text-anchor="middle" fill="#eef2f0" font-size="${r > 32 ? 18 : 15}" font-weight="700">${esc(fmtNum(weight))}</text>`;
      return `<g class="ux-plate" style="--i:${i}"><ellipse cx="${cx}" cy="140" rx="${head + 34}" ry="4" fill="#000" opacity=".4"/>`
        + `<rect x="${cx - 32}" y="${cy - 6}" width="64" height="12" fill="url(#uxSteel)"/><rect x="${cx - 26}" y="${cy - 6}" width="52" height="12" fill="url(#uxKnurl)"/>`
        + hex(cx - 28 - head) + hex(cx + 28) + '</g>';
    };
    return oak(138, 32) + one(624, 1) + one(624 - (head * 2 + 74), 0);
  }

  function stackScene(weight) {
    const step = state.profile.stackStep;
    const plan = E.stackPlan(weight, step);
    if (!plan.pin) return '';
    const from = Math.max(1, plan.pin - 3);
    let s = '<rect x="470" y="0" width="10" height="170" fill="url(#uxPost)"/><rect x="640" y="0" width="10" height="170" fill="url(#uxPost)"/>';
    for (let i = 0; i < 6; i++) {
      const n = from + i;
      const y = 6 + i * 27;
      const lit = n <= plan.pin;
      s += `<g${lit ? ` class="ux-plate" style="--i:${plan.pin - n}"` : ''}><rect x="492" y="${y}" width="136" height="24" rx="3" fill="${lit ? '#7d8985' : '#2d3633'}"/><rect x="492" y="${y}" width="136" height="24" rx="3" fill="url(#uxRound)"/>`
        + `<text x="510" y="${y + 17}" fill="${lit ? '#141a18' : '#8e9a95'}" font-size="13" font-weight="700">${n}</text>`
        + `<circle cx="560" cy="${y + 12}" r="4.5" fill="#121716"/>`;
      if (n === plan.pin) s += `<rect x="556" y="${y + 9}" width="92" height="6" rx="3" fill="url(#uxSteel)"/><circle cx="654" cy="${y + 12}" r="10" fill="#b9473f"/><circle cx="654" cy="${y + 12}" r="10" fill="url(#uxRound)"/>`;
      s += '</g>';
    }
    return s;
  }

  /* ---------- Workout: the next set, pinned ------------------------------- */

  let dock = null;
  let dockBusyUntil = 0;
  let dockSegs = [];

  function hideDock() {
    if (dock) dock.hidden = true;
    document.body.classList.remove('ux-docked');
  }

  function drawDock() {
    if (view !== 'today') { dockSegs = []; hideDock(); return; }
    const week = currentWeek();
    const session = ensureSession(week, activeDay);
    const items = dayItems(week, activeDay);
    if (session.finishedAt || !items.some((it) => it.total)) { hideDock(); return; }
    if (!dock) {
      dock = el('section', 'ux-dock');
      dock.id = 'ux-dock';
      dock.setAttribute('aria-label', 'Next set');
      dock.innerHTML = '<div class="ux-segs" aria-hidden="true"></div><div class="ux-dock-row"><div class="ux-dock-text"><b></b><span></span></div></div>';
      const go = btn('btn ux-log', null, pressDock);
      dock.querySelector('.ux-dock-row').appendChild(go);
      document.body.appendChild(dock);
    }
    dock.hidden = false;
    document.body.classList.add('ux-docked');

    // One segment per exercise, in its own colour, as long as its share of the sets.
    const segs = dock.querySelector('.ux-segs');
    segs.innerHTML = '';
    const was = dockSegs;
    dockSegs = items.filter((it) => it.total).map((it) => ({ key: it.key, p: it.done / it.total }));
    for (const it of items.filter((x) => x.total)) {
      const seg = el('span', `c-${it.color}`);
      seg.style.flexGrow = it.total;
      const fill = el('i');
      const p = it.done / it.total;
      fill.style.transform = `scaleX(${p})`;
      seg.appendChild(fill);
      segs.appendChild(seg);
      const old = was.find((x) => x.key === it.key);
      if (old && old.p !== p && !calm()) fill.animate([{ transform: `scaleX(${old.p})` }, { transform: `scaleX(${p})` }], { duration: 300, easing: EASE });
    }

    const act = dockAction(week, items);
    const total = items.reduce((a, it) => a + it.total, 0);
    const done = items.reduce((a, it) => a + it.done, 0);
    dock.querySelector('b').textContent = act.title;
    dock.querySelector('.ux-dock-text span').textContent = act.sub || `${done} of ${total} sets done`;
    const go = dock.querySelector('.ux-log');
    go.textContent = act.label;
    go.setAttribute('aria-label', act.aria || act.label);
    go.classList.remove('is-ok');
  }

  function dockAction(week, items) {
    const row = $('#app .set.is-next');
    if (row) {
      const open = items.find((it) => it.key === activeItem);
      const label = row.querySelector('.set-label').textContent;
      const [reps, weight] = [...row.querySelectorAll('.set-main b')].map((b) => b.textContent);
      const load = weight === 'BW' ? 'bodyweight' : `${weight} ${state.profile.units}`;
      const asks = /\+$/.test(reps);
      return {
        title: open?.name || 'Next set',
        sub: row.classList.contains('is-warmup') || asks ? `${label}, ${reps} × ${load}` : label,
        label: row.classList.contains('is-warmup') ? 'Done' : asks ? 'Log last set' : `Log ${reps} × ${weight === 'BW' ? 'BW' : weight}`,
        aria: `Log ${label.toLowerCase()}: ${reps} reps, ${load}`,
        run: () => row.querySelector('.set-circle').click()
      };
    }
    const next = nextItem(items);
    if (next) return { title: next.name, sub: `Up next, ${next.total - next.done} sets to go`, label: 'Go to it', run: () => openItem(next.key) };
    return { title: 'All sets done', label: 'Finish workout', run: () => toggleFinish(week, activeDay) };
  }

  function pressDock() {
    // The button stays put while its meaning moves to the next set, so a
    // double tap must not log two.
    if (Date.now() < dockBusyUntil) return;
    primeAudio();
    const items = dayItems(currentWeek(), activeDay);
    const before = items.reduce((a, it) => a + it.done, 0);
    const act = dockAction(currentWeek(), items);
    act.run();
    if (view !== 'today' || $('#sheet').classList.contains('open')) return;
    const after = dayItems(currentWeek(), activeDay).reduce((a, it) => a + it.done, 0);
    if (after <= before) { dockBusyUntil = Date.now() + 350; return; }
    dockBusyUntil = Date.now() + 700;
    say(`${act.title}, ${act.sub} logged`);
    const go = dock.querySelector('.ux-log');
    const label = go.textContent;
    go.classList.add('is-ok');
    go.textContent = 'Logged ✓';
    setTimeout(() => { if (go.classList.contains('is-ok')) { go.classList.remove('is-ok'); go.textContent = label; } }, 700);
  }

  let live = null;
  function say(text) {
    if (!live) {
      live = el('div', 'ux-sr');
      live.setAttribute('role', 'status');
      document.body.appendChild(live);
    }
    live.textContent = text;
  }

  /* ---------- Navigation -------------------------------------------------- */

  function dressNav() {
    const nav = $('#nav');
    const go = nav.querySelector('.nav-go');
    if (on('access') || on('desktop')) {
      go.innerHTML = `<i>${ICONS.play}</i><span>Workout</span>`;
      go.classList.add('ux-go');
    }
    if (on('desktop')) {
      const brand = btn('ux-brand', 'SBS', () => { tabTap = true; view = 'home'; render(); window.scrollTo(0, 0); });
      brand.setAttribute('aria-label', 'SBS, go to home');
      nav.prepend(brand);
    }
    if (on('motion')) nav.appendChild(el('i', 'ux-tabline'));
    placeTabline(nav);
  }

  function tabRect() {
    const n = $('#nav [aria-current="page"]');
    const r = n && n.getBoundingClientRect();
    return r && r.width ? r : null;
  }
  function placeTabline(nav = $('#nav')) {
    const line = nav.querySelector('.ux-tabline');
    const r = tabRect();
    if (!line) return;
    line.hidden = !r;
    if (!r) return;
    const box = nav.getBoundingClientRect();
    const side = box.height > box.width;
    line.style.cssText = side
      ? `left:0;top:${r.top - box.top + 12}px;width:3px;height:${r.height - 24}px`
      : `left:${r.left - box.left + r.width / 2 - 14}px;top:0;width:28px;height:3px`;
  }
  window.addEventListener('resize', () => { if (cfg.on) placeTabline(); });

  /* ---------- Wide screens: the same blocks in columns -------------------- */

  const WIDE = window.matchMedia('(min-width: 1000px)');
  WIDE.addEventListener('change', () => { if (on('desktop') && !$('#sheet').classList.contains('open')) render(); });

  function wrap(cls, nodes) {
    const list = nodes.filter(Boolean);
    if (!list.length) return null;
    const box = el('div', cls);
    list[0].before(box);
    box.append(...list);
    return box;
  }

  function columns(app) {
    const kids = () => [...app.children];
    const after = (node, stop) => {
      const out = [];
      for (let n = node; n && n !== stop; n = n.nextElementSibling) out.push(n);
      return out;
    };
    if (view === 'home') {
      const card = app.querySelector('.next-card');
      const week = app.querySelector('.week-tiles')?.previousElementSibling;
      const recent = app.querySelector('.wk-list');
      if (!card || !week) return;
      const past = recent ? [recent.previousElementSibling, recent] : [];
      const a = wrap('ux-col', after(card, week).concat(past));
      const b = wrap('ux-col', after(week, null));
      wrap('ux-cols', [a, b]);
    } else if (view === 'today') {
      const card = app.querySelector('.session-card');
      const list = app.querySelector('.ex-stack');
      if (!card || !list) return;
      const notes = app.querySelector('textarea')?.closest('.card');
      const b = wrap('ux-col', after(list, null).filter((n) => n !== notes));
      const a = wrap('ux-col sticky', [card, notes]);
      wrap('ux-cols work', [a, b]);
    } else if (view === 'progress') {
      const card = app.querySelector('.change-card');
      if (!card) return;
      const b = wrap('ux-col', after(card.nextElementSibling, null));
      wrap('ux-cols', [wrap('ux-col sticky', [card]), b]);
    } else if (view === 'program') {
      const rows = kids().filter((n) => n.classList.contains('section-row'));
      const groups = rows.map((r) => wrap('ux-col', [r, r.nextElementSibling]));
      wrap('ux-cols days', groups);
    } else if (view === 'lift') {
      const heads = kids().filter((n) => n.classList.contains('section-title'));
      const chart = app.querySelector('.chart.proj')?.closest('.card');
      const groups = [wrap('ux-col', [chart])].concat(heads.map((h) => wrap('ux-col', [h, h.nextElementSibling])));
      wrap('ux-cols', groups);
    } else if (view === 'settings') {
      wrap('ux-masonry', kids().filter((n) => n.classList.contains('card')));
    }
  }

  /* ---------- Find a workout ---------------------------------------------- */

  const find = { q: '', pick: '' };
  const plain = (s) => String(s).toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

  /** Edits between two words, a swapped pair of letters counting as one. */
  function distance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    return d[a.length][b.length];
  }

  /** 0 = contains what was typed, 1 = close enough to be a typo, null = no match. */
  function match(query, name) {
    const q = plain(query);
    const n = plain(name);
    if (!q || n.includes(q)) return 0;
    const words = n.split(' ');
    const close = q.split(' ').every((w) => words.some((x) => {
      if (x.startsWith(w)) return true;
      if (w.length < 4) return false;
      const slack = w.length < 7 ? 1 : 2;
      // Compare with the start of the word too, so a half-typed name can hold a typo.
      return Math.min(distance(w, x), distance(w, x.slice(0, w.length))) <= slack;
    }));
    return close ? 1 : null;
  }

  function dressHistory(app) {
    const rows = loggedWorkouts();
    const head = app.querySelector('.page-head');
    if (!rows.length) {
      const empty = app.querySelector('.empty');
      const next = nextWorkout();
      if (empty && next) {
        empty.textContent = 'Nothing logged yet. Your first set shows up here.';
        empty.after(btn('btn cta', `Go to ${days()[next.dayIndex].name}`, () => goToDay(next.week, next.dayIndex)));
      }
      return;
    }
    const nodes = [...app.querySelectorAll('.wk')];
    const names = rows.map((r) => sessionExercises(r.week, r.dayIndex).map((x) => x.name));
    const count = new Map();
    for (const list of names) for (const n of new Set(list)) count.set(n, (count.get(n) || 0) + 1);

    const box = el('div', 'ux-find');
    const label = el('label', 'ux-label', 'Find an exercise');
    label.htmlFor = 'ux-find';
    const input = el('input', 'text-input');
    input.id = 'ux-find';
    input.type = 'search';
    input.enterKeyHint = 'search';
    input.autocomplete = 'off';
    input.value = find.q;
    const chips = el('div', 'chip-row ux-chips');
    const status = el('div', 'ux-count');
    status.setAttribute('role', 'status');
    box.append(label, input, chips, status);
    head.after(box);
    const none = el('div', 'empty ux-none');
    box.after(none);

    const hit = (n) => (find.pick ? n === find.pick : match(find.q, n) != null);
    function draw(glide) {
      const active = !!(find.pick || plain(find.q));
      const from = glide && moving() ? new Map(nodes.filter((n) => !n.hidden).map((n) => [n, n.getBoundingClientRect().top])) : null;
      let shown = 0;
      nodes.forEach((n, i) => {
        n.hidden = active && !names[i].some(hit);
        if (!n.hidden) shown++;
      });
      for (const list of app.querySelectorAll('.wk-list')) {
        list.hidden = ![...list.children].some((n) => !n.hidden);
        const t = list.previousElementSibling;
        if (t?.classList.contains('section-title')) t.hidden = list.hidden;
      }
      if (from) {
        for (const n of nodes) {
          if (n.hidden) continue;
          const old = from.get(n);
          const now = n.getBoundingClientRect().top;
          if (old == null) n.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
          else if (old !== now && now < innerHeight) n.animate([{ transform: `translateY(${old - now}px)` }, { transform: 'none' }], { duration: 260, easing: EASE });
        }
      }

      chips.innerHTML = '';
      if (find.pick) {
        const b = btn('chip-btn on', null, () => { find.pick = ''; draw(true); input.focus({ preventScroll: true }); });
        b.innerHTML = `${esc(find.pick)}<span class="ux-x">${ICONS.close}</span>`;
        b.setAttribute('aria-label', `Remove filter ${find.pick}`);
        chips.appendChild(b);
      } else {
        const list = [...count].map(([n, c]) => [n, c, match(find.q, n)]).filter((x) => x[2] != null)
          .sort((a, b) => a[2] - b[2] || b[1] - a[1] || a[0].localeCompare(b[0]));
        for (const [n, c] of list) {
          const b = btn('chip-btn', null, () => { find.pick = n; find.q = ''; input.value = ''; draw(true); chips.querySelector('button')?.focus({ preventScroll: true }); });
          b.innerHTML = `${esc(n)} <small>${c}</small>`;
          b.setAttribute('aria-label', `Show the ${c} workout${c === 1 ? '' : 's'} with ${n}`);
          chips.appendChild(b);
        }
      }
      const q = find.q.trim();
      const guesses = q && !find.pick ? [...count.keys()].filter((n) => match(q, n) === 1) : [];
      const exact = q && !find.pick ? [...count.keys()].some((n) => match(q, n) === 0) : true;
      status.textContent = active
        ? `${shown} of ${rows.length} workouts${!exact && guesses.length ? `, showing ${guesses.slice(0, 2).join(' and ')}` : ''}`
        : `${rows.length} workouts`;
      none.innerHTML = '';
      none.hidden = shown > 0;
      if (!shown) {
        none.appendChild(el('p', null, `No workout has “${q}”. Check the spelling, or look through all of them.`));
        none.appendChild(btn('chip-btn', 'Show all workouts', () => { find.q = ''; input.value = ''; draw(true); input.focus(); }));
      }
    }
    input.oninput = () => { find.q = input.value; find.pick = ''; draw(true); };
    draw(false);
  }

  /* ---------- Deletes: hold, or tap twice (or: act now, offer undo) ------- */

  const DELETES = /^(Remove|Reset|Clear set|Remove set)$/;
  const HOLD_MS = 800;

  function holdify(b, act) {
    const label = b.textContent;
    b.onclick = null;
    b.classList.add('ux-hold');
    b.textContent = '';
    const fill = el('i');
    const text = el('span', null, `Hold to ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
    b.append(fill, text);
    let timer = null;
    let anim = null;
    let started = 0;
    let armed = null;
    let swallow = false;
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
    // A short tap, Enter or Space arms it; the second one within 3 s acts.
    b.addEventListener('click', () => {
      if (swallow) { swallow = false; return; }
      if (armed) { go(); return; }
      text.textContent = 'Tap again';
      say(`Press again to ${label.toLowerCase()}`);
      b.classList.add('armed');
      armed = setTimeout(() => {
        armed = null;
        b.classList.remove('armed');
        text.textContent = `Hold to ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
      }, 3000);
    });
  }

  /** Alternative to holding: do it, and keep the way back open for a few seconds. */
  function withUndo(what, act) {
    const key = sessionKey(currentWeek(), activeDay);
    const kept = JSON.stringify(state.sessions[key] ?? null);
    act();
    document.querySelector('.toast')?.remove();
    const t = el('div', 'toast ux-undo');
    t.setAttribute('role', 'status');
    t.appendChild(el('span', null, what));
    const gone = setTimeout(() => t.remove(), 6000);
    t.appendChild(btn(null, 'Undo', () => {
      clearTimeout(gone);
      t.remove();
      state.sessions[key] = JSON.parse(kept);
      save();
      invalidateTm();
      render();
    }));
    document.body.appendChild(t);
  }

  const baseConfirm = openConfirmSheet;
  openConfirmSheet = function confirmWithTrial(title, message, onConfirm, label) {
    if (!on('hold') || !DELETES.test(label || '')) return baseConfirm(title, message, onConfirm, label);
    // Resetting the device cannot be taken back, so it is held in both variants.
    if (cfg.del === 'undo' && label === 'Remove') return withUndo('Exercise removed', onConfirm);
    baseConfirm(title, message, onConfirm, label);
    const b = $('#sheet-panel .btn.danger');
    if (b) holdify(b, () => { closeSheet(); onConfirm(); });
    return undefined;
  };

  const baseEditor = openSetEditor;
  openSetEditor = function editorWithTrial(cfgSet) {
    baseEditor(cfgSet);
    if (!on('hold')) return;
    for (const b of $('#sheet-panel').querySelectorAll('.btn-row .btn')) {
      const label = b.textContent;
      if (!DELETES.test(label)) continue;
      const act = b.onclick;
      // Editing an old workout: its session is not the one on screen, so undo does not apply.
      if (cfg.del === 'undo' && view === 'today') b.onclick = () => withUndo(label === 'Clear set' ? 'Set cleared' : 'Set removed', act);
      else holdify(b, act);
    }
  };

  /* ---------- Forms ------------------------------------------------------- */

  function dressNotes(app) {
    for (const ta of app.querySelectorAll('textarea.text-input')) {
      if (!ta.onchange) continue;
      const heading = ta.parentNode.querySelector('.card-title');
      if (heading && ta.parentNode !== app) {
        heading.id = 'ux-notes-title';
        ta.setAttribute('aria-labelledby', heading.id);
      } else {
        ta.id = ta.id || 'ux-notes';
        const label = el('label', 'ux-label', 'Notes');
        label.htmlFor = ta.id;
        ta.before(label);
      }
      let t = null;
      ta.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => ta.onchange?.(), 400); });
    }
  }

  function knownExercises() {
    const names = new Set(accessoryNames());
    for (const d of dayExtras()) for (const a of d?.accessories || []) names.add(a.name);
    for (const list of Object.values(SUGGEST)) for (const n of list) names.add(n);
    for (const n of E.UPPER_BACK_OPTIONS) names.add(n);
    return [...names].filter(Boolean);
  }

  const baseNameSheet = openAccessoryNameSheet;
  openAccessoryNameSheet = function nameSheetWithTrial(current, onPick) {
    baseNameSheet(current, onPick);
    if (!on('forms')) return;
    const panel = $('#sheet-panel');
    const input = panel.querySelector('input.text-input');
    const go = panel.querySelector('.btn.primary');
    if (!input || !go) return;
    const label = el('label', 'ux-label', 'Exercise name');
    label.htmlFor = input.id = 'ux-name';
    input.placeholder = '';
    input.autocomplete = 'off';
    const old = input.previousElementSibling;
    if (old?.classList.contains('eyebrow')) old.replaceWith(label); else input.before(label);
    const msg = el('div', 'ux-msg');
    msg.id = 'ux-name-msg';
    msg.setAttribute('role', 'status');
    input.setAttribute('aria-describedby', msg.id);
    const tips = el('div', 'chip-row wrap ux-tips');
    input.after(msg, tips);
    const known = knownExercises().filter((n) => n !== current);
    const suggest = () => {
      const q = input.value.trim();
      input.classList.remove('bad');
      msg.className = 'ux-msg';
      msg.textContent = '';
      tips.innerHTML = '';
      if (q.length < 2) return;
      if (known.some((n) => plain(n) === plain(q))) { msg.textContent = '✓ In your list'; msg.classList.add('good'); return; }
      const hits = known.map((n) => [n, match(q, n)]).filter((x) => x[1] != null).sort((a, b) => a[1] - b[1]).slice(0, 4);
      if (!hits.length) return;
      msg.textContent = hits[0][1] === 1 ? 'Did you mean' : 'Pick one, or keep typing';
      for (const [n] of hits) tips.appendChild(btn('chip-btn', n, () => { input.value = n; go.click(); }));
    };
    input.addEventListener('input', suggest);
    const add = go.onclick;
    go.onclick = () => {
      if (input.value.trim()) { add(); return; }
      input.classList.add('bad');
      msg.className = 'ux-msg bad';
      msg.textContent = 'Type a name, or pick a recent one above.';
      if (!calm()) input.animate([0, -7, 6, -4, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 260 });
      input.focus();
    };
  };

  /* ---------- Sheets ------------------------------------------------------ */

  function setBackgroundInert(v) {
    for (const s of ['#app', '#nav', '#restbar', '#ux-dock']) { const n = $(s); if (n) n.inert = v; }
  }

  const baseOpenSheet = openSheet;
  openSheet = function openSheetWithTrial(title, build) {
    const sheet = $('#sheet');
    const from = document.activeElement;
    if (cfg.on) {
      sheet.inert = false;
      const r = from && from !== document.body ? from.getBoundingClientRect() : null;
      sheet.style.setProperty('--ux-ox', r ? `${r.left + r.width / 2 - innerWidth / 2}px` : '0px');
      sheet.style.setProperty('--ux-oy', r ? `${r.top + r.height / 2 - innerHeight / 2}px` : '0px');
    }
    baseOpenSheet(title, build);
    if (!cfg.on) return;
    sheet.setAttribute('aria-label', title);
    if (on('access')) setBackgroundInert(true);
    if (on('motion')) dragToClose(sheet, $('#sheet-panel'));
  };

  const baseCloseSheet = closeSheet;
  closeSheet = function closeSheetWithTrial() {
    setBackgroundInert(false);           // before the app hands focus back
    baseCloseSheet();
    if (on('access')) $('#sheet').inert = true;
  };

  /** The grabber says "drag me", so it should drag. */
  function dragToClose(sheet, panel) {
    for (const zone of [panel.querySelector('.grabber'), panel.querySelector('.sheet-head')]) {
      zone.onpointerdown = (ev) => {
        if (ev.target.closest('button') || innerWidth >= 1000) return;
        const y0 = ev.clientY;
        const t0 = Date.now();
        let dy = 0;
        const move = (e) => {
          dy = Math.max(0, e.clientY - y0);
          panel.style.transition = 'none';
          panel.style.transform = `translateY(${dy}px)`;
        };
        const up = () => {
          zone.removeEventListener('pointermove', move);
          zone.removeEventListener('pointerup', up);
          zone.removeEventListener('pointercancel', up);
          panel.style.transition = '';
          panel.style.transform = '';
          if (dy > 110 || (dy > 30 && dy / (Date.now() - t0) > 0.6)) closeSheet();
        };
        try { zone.setPointerCapture(ev.pointerId); } catch { /* synthetic event */ }
        zone.addEventListener('pointermove', move);
        zone.addEventListener('pointerup', up);
        zone.addEventListener('pointercancel', up);
      };
    }
  }

  /* ---------- Focus and motion after a redraw ----------------------------- */

  /** Every tap redraws the page, which used to drop the keyboard back at the top. */
  function keepFocus(f) {
    if (!f || (document.activeElement && document.activeElement !== document.body)) return;
    if (f.dock) { dock?.querySelector('.ux-log')?.focus({ preventScroll: true }); return; }
    const all = [...document.querySelectorAll('#app button, #app input, #app textarea, #nav button')];
    const inItem = (n) => !f.item || n.closest('[data-item]')?.dataset.item === f.item;
    const target = (f.set && $('#app .set.is-next .set-circle'))
      || (f.label && all.find((n) => n.getAttribute('aria-label') === f.label && inItem(n)))
      || (f.text && all.find((n) => n.textContent === f.text && inItem(n)))
      || (f.item && document.querySelector(`[data-item="${CSS.escape(f.item)}"] button`));
    target?.focus({ preventScroll: true });
  }

  /** Name the blocks that are the same thing on two pages, so one can grow into the other. */
  function tagShared(app) {
    for (const c of app.querySelectorAll('.insight')) c.dataset.shared = `lift:${c.querySelector('.insight-title').textContent}`;
    if (view === 'lift') {
      const chart = app.querySelector('.chart.proj')?.closest('.card');
      if (chart) chart.dataset.shared = `lift:${state.config.lifts[activeLift]?.name}`;
    }
    const next = view === 'home' ? nextWorkout() : null;
    const card = app.querySelector('.next-card');
    if (next && card) card.dataset.shared = `day:${next.week}-${next.dayIndex}`;
    if (view === 'today') {
      const s = app.querySelector('.session-card');
      if (s) s.dataset.shared = `day:${currentWeek()}-${activeDay}`;
    }
  }

  let platesPlayed = false;
  function animate(before, changed) {
    const app = $('#app');
    const line = $('.ux-tabline');
    const tab = tabRect();
    if (line && tab && before.tab && (tab.left !== before.tab.left || tab.top !== before.tab.top)) {
      line.animate([{ transform: `translate(${before.tab.left - tab.left}px, ${before.tab.top - tab.top}px)` }, { transform: 'none' }], { duration: 260, easing: EASE });
    }

    if (changed) {
      const grown = [];
      for (const n of app.querySelectorAll('[data-shared]')) {
        const a = before.rects.get(n.dataset.shared);
        const b = n.getBoundingClientRect();
        if (!a || !b.width || a.bottom < 0 || a.top > innerHeight) continue;
        n.animate([
          { transformOrigin: '0 0', transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`, opacity: 0.5 },
          { transformOrigin: '0 0', transform: 'none', opacity: 1 }
        ], { duration: 280, easing: EASE });
        grown.push(n);
      }
      const fade = (n) => {
        if (grown.includes(n) || n.classList.contains('topbar')) return;
        if (grown.some((g) => n.contains(g))) { [...n.children].forEach(fade); return; }
        n.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
      };
      [...app.children].forEach(fade);
    } else {
      // Same page: what stayed glides to its new spot, what opened is revealed.
      for (const n of app.querySelectorAll('[data-item]')) {
        const a = before.rects.get(n.dataset.item);
        if (!a) continue;
        const dy = a.top - n.getBoundingClientRect().top;
        if (Math.abs(dy) > 1) n.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 240, easing: EASE });
      }
      const open = app.querySelector('.ex-card.open');
      if (open && open.dataset.item !== before.open) {
        open.querySelector('.ex-card-body').animate([{ clipPath: 'inset(0 0 100% 0)', opacity: 0 }, { clipPath: 'inset(0)', opacity: 1 }], { duration: 240, easing: EASE });
      }
      const done = app.querySelectorAll('.set.is-done');
      if (done.length > before.done && open?.dataset.item === before.open) {
        done[done.length - 1].querySelector('.set-circle').animate([{ transform: 'scale(0.82)' }, { transform: 'scale(1.06)' }, { transform: 'none' }], { duration: 220 });
      }
      for (const n of app.querySelectorAll('.switch')) {
        const was = before.switches.get(n.getAttribute('aria-label'));
        if (was && was !== n.getAttribute('aria-checked')) n.classList.add(was === 'true' ? 'ux-turned-off' : 'ux-turned-on');
      }
    }

    // The one star of Home: the plates slide onto the bar, once per launch.
    if (!platesPlayed && view === 'home') playPlates();
  }

  function playPlates() {
    const plates = document.querySelectorAll('.ux-load .ux-plate');
    if (!plates.length || !moving()) return;
    platesPlayed = true;
    plates.forEach((p) => p.animate([{ transform: 'translateX(90px)', opacity: 0 }, { transform: 'none', opacity: 1 }],
      { duration: 280, delay: 60 * Number(p.style.getPropertyValue('--i')), easing: EASE, fill: 'backwards' }));
  }

  /* ---------- Settings: turn it on, and each change off -------------------- */

  function trialCard() {
    const app = $('#app');
    const card = settingsCard('New design (trial)');
    card.id = 'ux-trial';
    const swap = (next) => { api.set(next); };
    card.appendChild(switchRow('Use the new design', 'On this device only. Your log stays the same either way.', cfg.on, (v) => swap({ on: v })));
    if (cfg.on) {
      for (const [id, name, what] of CHANGES) {
        card.appendChild(switchRow(name, what, on(id), (v) => swap({ off: v ? cfg.off.filter((x) => x !== id) : cfg.off.concat(id) })));
      }
      if (on('look')) card.appendChild(formRow('Accent colour', segmentedControl([{ label: 'Oak', value: 'oak' }, { label: 'Chalk', value: 'chalk' }], cfg.accent, (v) => swap({ accent: v }))));
      if (on('hold')) card.appendChild(formRow('Deletes', segmentedControl([{ label: 'Hold', value: 'hold' }, { label: 'Undo', value: 'undo' }], cfg.del, (v) => swap({ del: v }))));
    }
    const cards = [...app.querySelectorAll('.card')];
    const about = cards.reverse().find((c) => c.querySelector('.card-title')?.textContent === 'About');
    if (about) about.before(card); else app.appendChild(card);
  }

  const api = {
    CHANGES,
    get: () => ({ ...cfg, off: cfg.off.slice() }),
    match,
    set(next) {
      const wasOn = cfg.on;
      cfg = { ...cfg, ...next };
      write('localStorage', KEY, cfg);
      if (!cfg.on) {
        for (const k of ['ux', 'uxAccent', 'view']) delete ROOT.dataset[k];
        $('#sheet').inert = false;
        hideDock();
        write('localStorage', PLACE, null);
        write('sessionStorage', PLACE, null);
      } else {
        if (!wasOn) { stack.length = 0; resumed = true; lastView = null; }
        applyFlags();
      }
      render();
    }
  };
  window.SBSUx = api;
  if (cfg.on) applyFlags();
}());
