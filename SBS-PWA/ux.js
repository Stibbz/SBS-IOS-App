/* ============================================================================
   Presentation: navigation, layout and motion around the app's own pages.

   app.js draws each page and owns the training log. This file wraps its
   render and sheet functions, lets them do their work, then dresses the
   result: the pinned log button, the way back, wide-screen columns, search,
   forms and transitions. It never touches the log's format, the engine or
   sync, and a mistake here must never stand between you and logging a set.
   ========================================================================= */
(function () {
  'use strict';

  const ROOT = document.documentElement;

  const read = (area, key) => { try { return JSON.parse(window[area].getItem(key)); } catch { return null; } };
  const write = (area, key, value) => {
    try { if (value == null) window[area].removeItem(key); else window[area].setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  };
  const moving = () => !calm();
  const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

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
      if (ownsHistory) { ignorePop++; history.go(-steps); }
      return tapped ? 0 : stack[i].y;
    }
    stack.push({ sig, snap: snapshot(), y: 0 });
    if (ownsHistory) history.pushState({ ux: stack.length }, '');
    return null;
  }

  function goBack(to = stack.length - 1) {
    if (to < 1 || stack.length < 2) return false;
    restoreSnapshot(stack[to - 1].snap);
    render();
    return true;
  }

  window.addEventListener('popstate', (ev) => {
    if (ignorePop) { ignorePop--; return; }
    const at = ev.state?.ux || 1;
    if (at > stack.length) { ignorePop++; history.go(stack.length - at); return; }
    if (at === stack.length) return;
    if ($('#sheet').classList.contains('open')) {
      dismissSheet();
      history.pushState({ ux: stack.length }, '');
      return;
    }
    const target = stack[at - 1];
    const here = snapshot();
    restoreSnapshot(target.snap);
    const list = pastLeaving();
    restoreSnapshot(here);
    if (list.length) {
      history.pushState({ ux: stack.length }, '');
      openPastSheet(list, () => goBack(at));
      return;
    }
    // The browser has already moved, so take the entries off without a second go().
    const y = target.y;
    stack.length = at;
    restoreSnapshot(target.snap);
    render();
    queueMicrotask(() => window.scrollTo(0, y));
  });

  // The page's own back arrows go to a fixed place at the top. Send them where you came from.
  document.addEventListener('click', (ev) => {
    if (ev.target.closest('#nav button:not(.nav-go)')) tabTap = true;
    if (ev.target.closest('.topbar .round-btn[aria-label^="Back"]') && goBack()) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, true);

  // A refresh, or iOS dropping the app mid-workout, reopens the same page.
  const PLACE = 'sbs.ux.place';
  function rememberPlace() {
    if (!stack.length) return;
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

  render = function renderDressed() {
    // Leaving a past workout with changes: stay on it and ask first.
    try {
      const from = stack[stack.length - 1];
      const list = from && from.sig !== signature() ? pastLeaving() : [];
      if (list.length) {
        const target = snapshot();
        const y = window.scrollY;
        restoreSnapshot(from.snap);
        tabTap = false;
        openPastSheet(list, () => { restoreSnapshot(target); render(); window.scrollTo(0, 0); });
        queueMicrotask(() => window.scrollTo(0, y));
        return;
      }
    } catch (err) { console.error('Presentation: could not check for changes.', err); }
    let before = null;
    let resumeAt = null;
    try {
      if (!stack.length && state.cycle.startedOn) resumeAt = resume();
      before = capture();
    } catch (err) { console.error('Presentation: could not read the page.', err); }
    baseRender();
    // Dressing the page must never stand between you and logging a set.
    try { dress(before, resumeAt); } catch (err) { console.error('Presentation: could not dress the page.', err); }
  };

  function capture() {
    const app = $('#app');
    const rects = new Map();
    for (const n of app.querySelectorAll('[data-item], [data-shared]')) rects.set(n.dataset.item || n.dataset.shared, n.getBoundingClientRect());
    const switches = new Map();
    for (const n of app.querySelectorAll('.switch')) switches.set(n.getAttribute('aria-label'), n.getAttribute('aria-checked'));
    const a = document.activeElement;
    const focus = a && a !== document.body && (app.contains(a) || $('#nav').contains(a) || dock?.contains(a))
      ? { label: a.getAttribute('aria-label'), text: a.textContent, item: a.closest('[data-item]')?.dataset.item, set: a.closest('.set')?.dataset.set, next: !!a.closest('.set.is-next'), part: a.classList[0], dock: !!dock?.contains(a) }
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
    if (ROOT.dataset.view === 'setup') { hideDock(); drawLive(); return; }
    let y = track(before ? before.y : 0);
    if (resumeAt != null) y = resumeAt;

    tagShared(app);
    dressLook(app);
    if (view === 'home') dressHome(app);
    if (view === 'history') dressHistory(app);
    dressNotes(app);
    plainWords(app);
    dressNav();
    if (WIDE.matches) columns(app);
    drawDock();
    drawLive();
    ROOT.toggleAttribute('data-past', ['today', 'exercise'].includes(view) && isPast(currentWeek(), activeDay));

    const changed = before && before.view !== null && before.view !== signature();
    lastView = signature();
    // The app's own handlers scroll to the top right after drawing. This runs
    // when they are finished and before the screen is painted.
    queueMicrotask(() => {
      if (y != null) window.scrollTo(0, y);
      if (before) {
        keepFocus(before.focus);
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

    // The first lift you load something for. Bodyweight has nothing to show.
    for (const id of day.lifts) {
      const { weight, liftName } = liftPlan(id, next.week);
      const implement = implementOf(id);
      const pic = G.large(implement, weight, state.profile, liftName);
      if (!pic) continue;
      const line = loadLine(implement, weight, liftName);
      const box = btn('ux-load', null, () => openLoadSheet(weight, implement, liftName));
      box.setAttribute('aria-label', `Load first: ${liftName}, ${fmtWeight(weight)}, ${line}. Show how`);
      box.innerHTML = `${pic}<span class="ux-load-text"><span class="grow"><b>${esc(liftName)}</b><span>${esc(line)}</span></span><b class="ux-load-kg">${esc(fmtWeight(weight))}</b></span>`;
      card.prepend(box);
      break;
    }
  }

  function loadLine(implement, weight, name) {
    if (implement !== 'barbell') return loadingNote(weight, implement, false, name);
    const { plates } = G.platesOn(name, weight, state.profile);
    const kinds = [...new Set(plates)].map((p) => [plates.filter((x) => x === p).length, p]);
    return plates.length ? `${kinds.map(([n, p]) => (n > 1 ? `${n} × ${p}` : p)).join(' + ')} ${G.isTbar(name) ? 'on the end' : 'per side'}` : 'empty bar';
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
    // While another workout is under way, its green bar has this spot.
    const live = activeWorkout();
    if (live && !(live.week === week && live.dayIndex === activeDay)) { hideDock(); return; }
    if (session.finishedAt || isPast(week, activeDay) || !items.some((it) => it.total)) { hideDock(); return; }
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

  /* ---------- A workout is under way, and you are somewhere else ---------- */

  let liveBar = null;
  function drawLive() {
    const a = ROOT.dataset.view === 'setup' ? null : activeWorkout();
    const inIt = a && ['today', 'exercise'].includes(view) && a.week === currentWeek() && a.dayIndex === activeDay;
    const show = !!a && !inIt;
    document.body.classList.toggle('ux-live', show);
    if (!show) { if (liveBar) liveBar.hidden = true; return; }
    if (!liveBar) {
      liveBar = btn('ux-live-bar', null, () => {
        primeAudio();
        const w = activeWorkout();
        if (w) goToDay(w.week, w.dayIndex);
      });
      liveBar.innerHTML = '<i></i><span class="grow"><b></b><span></span></span><span class="ux-live-go">Resume</span>';
      document.body.appendChild(liveBar);
    }
    liveBar.hidden = false;
    liveBar.classList.toggle('is-old', !a.recent);
    const items = dayItems(a.week, a.dayIndex);
    const total = items.reduce((n, it) => n + it.total, 0);
    const done = items.reduce((n, it) => n + it.done, 0);
    const title = a.recent ? 'Workout active' : 'Unfinished workout';
    const mins = Math.floor((Date.now() - (state.sessions[sessionKey(a.week, a.dayIndex)].startedAt || a.at)) / 60000);
    const line = [days()[a.dayIndex].name, `${done} of ${total} sets`,
      a.recent ? (mins < 600 ? `${mins} min` : '') : a.at ? fmtDate(new Date(a.at), { weekday: 'short', day: 'numeric', month: 'short' }) : ''].filter(Boolean).join(', ');
    liveBar.querySelector('b').textContent = title;
    liveBar.querySelector('.grow > span').textContent = line;
    liveBar.setAttribute('aria-label', `${title}: ${line}. Resume`);
  }
  setInterval(() => { if (liveBar && !liveBar.hidden && !document.hidden) drawLive(); }, 30000);

  function dockAction(week, items) {
    const row = $('#app .set.is-next');
    if (row) {
      const open = items.find((it) => it.key === activeItem);
      const label = row.querySelector('.set-label').textContent;
      const [reps, weight] = [...row.querySelectorAll('.set-main b')].map((b) => b.textContent);
      const load = weight === 'BW' ? 'bodyweight' : weight === '—' ? 'no weight yet' : `${weight} ${state.profile.units}`;
      const asks = /\+$/.test(reps);
      return {
        title: open?.name || 'Next set',
        sub: row.classList.contains('is-warmup') || asks ? `${label}, ${reps} × ${load}` : label,
        label: row.classList.contains('is-warmup') ? 'Done' : weight === '—' ? 'Set the weight' : asks ? 'Log last set' : `Log ${reps} × ${weight === 'BW' ? 'BW' : weight}`,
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

  /* ---------- Navigation -------------------------------------------------- */

  function dressNav() {
    const nav = $('#nav');
    const go = nav.querySelector('.nav-go');
    go.innerHTML = `<i>${ICONS.play}</i><span>Workout</span>`;
    go.classList.add('ux-go');
    const brand = btn('ux-brand', 'SBS', () => { tabTap = true; view = 'home'; render(); window.scrollTo(0, 0); });
    brand.setAttribute('aria-label', 'SBS, go to home');
    nav.prepend(brand);
    nav.appendChild(el('i', 'ux-tabline'));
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
  window.addEventListener('resize', () => { placeTabline(); });

  /* ---------- Wide screens: the same blocks in columns -------------------- */

  const WIDE = window.matchMedia('(min-width: 1000px)');
  WIDE.addEventListener('change', () => { if (!$('#sheet').classList.contains('open')) render(); });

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
    const look = new Map();      // exercise name -> how its tile is drawn
    const names = rows.map((r) => sessionExercises(r.week, r.dayIndex).map((x) => {
      if (!look.has(x.name)) look.set(x.name, [x.color, itemImplement(x)]);
      return x.name;
    }));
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
    const chips = el('div', 'ux-tiles');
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
      chips.classList.toggle('picked', !!find.pick);
      if (find.pick) {
        const b = btn('chip-btn on', null, () => { find.pick = ''; draw(true); input.focus({ preventScroll: true }); });
        b.innerHTML = `${esc(find.pick)}<span class="ux-x">${ICONS.close}</span>`;
        b.setAttribute('aria-label', `Remove filter ${find.pick}`);
        chips.appendChild(b);
      } else {
        const list = [...count].map(([n, c]) => [n, c, match(find.q, n)]).filter((x) => x[2] != null)
          .sort((a, b) => a[2] - b[2] || b[1] - a[1] || a[0].localeCompare(b[0]));
        for (const [n, c] of list) {
          const [color, implement] = look.get(n);
          const b = btn('ux-tile', null, () => { find.pick = n; find.q = ''; input.value = ''; draw(true); chips.querySelector('button')?.focus({ preventScroll: true }); });
          b.appendChild(avatar(n, color, 1, null, implement));
          b.appendChild(el('span', null, n));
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
  openAccessoryNameSheet = function nameSheetDressed(current, onPick) {
    baseNameSheet(current, onPick);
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
      msg.textContent = panel.querySelector('.chip-row:not(.ux-tips)') ? 'Type a name, or pick a recent one above.' : 'Type a name first.';
      if (!calm()) input.animate([0, -7, 6, -4, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 260 });
      input.focus();
    };
  };

  /* ---------- Sheets ------------------------------------------------------ */

  function setBackgroundInert(v) {
    for (const s of ['#app', '#nav', '#restbar', '#ux-dock', '.ux-live-bar']) { const n = $(s); if (n) n.inert = v; }
  }

  const baseOpenSheet = openSheet;
  openSheet = function openSheetDressed(title, build) {
    const sheet = $('#sheet');
    const from = document.activeElement;
    sheet.inert = false;
    const r = from && from !== document.body ? from.getBoundingClientRect() : null;
    sheet.style.setProperty('--ux-ox', r ? `${r.left + r.width / 2 - innerWidth / 2}px` : '0px');
    sheet.style.setProperty('--ux-oy', r ? `${r.top + r.height / 2 - innerHeight / 2}px` : '0px');
    baseOpenSheet(title, build);
    sheet.setAttribute('aria-label', title);
    setBackgroundInert(true);
    dragToClose(sheet, $('#sheet-panel'));
  };

  const baseCloseSheet = closeSheet;
  closeSheet = function closeSheetDressed() {
    setBackgroundInert(false);           // before the app hands focus back
    baseCloseSheet();
    $('#sheet').inert = true;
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
          if (dy > 110 || (dy > 30 && dy / (Date.now() - t0) > 0.6)) dismissSheet();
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
    const target = (f.set && f.next && $('#app .set.is-next .set-circle'))
      || (f.set && $(`#app .set[data-set="${CSS.escape(f.set)}"] .${f.part}`))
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

  // What the trial version stored on this device.
  write('localStorage', 'sbs.ux', null);
  $('#sheet').inert = true;
  window.SBSUx = { match };
}());
