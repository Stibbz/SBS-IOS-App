/* ============================================================================
   Gear: what each exercise is done with, drawn.

   One small drawing per station (leg press, pull-down, pull-up bar, ...) on a
   48 grid, used three ways: flat in an avatar, in steel on a set row, and
   large on Home. Next to it goes whatever tells you how to load it: plates on
   the bar, the number on a dumbbell, or the pin in a stack.

   Vector only, no network, no training maths. app.js passes in what it needs.
   ========================================================================= */
(function () {
  'use strict';
  const E = window.SBSEngine;

  /* f = frame, m = the part you move, p = pad or mat, h = your body.
     Each part is [role, path, width]. Drawn with round strokes. */
  const FIGURE_HANG = [['h', 'M17 9 24 21 31 9M24 21v11', 3.4], ['h', 'M24 14.6v.1', 7]];
  const STATIONS = {
    legpress: [['f', 'M4 44h40M12 44 43 13', 3], ['p', 'M5 24l8 15M13 39h9', 5], ['m', 'M27 12l15 15', 5], ['h', 'M14 34l11-7 7-7', 3.4], ['h', 'M9 18.5v.1', 7]],
    legcurl: [['f', 'M8 44h30M22 32v12', 3], ['p', 'M12 9l-2 21M10 31h18', 5], ['m', 'M28 31l9 9', 3.4], ['p', 'M39 41v.1', 8]],
    calf: [['f', 'M8 4v40M4 44h38', 3], ['m', 'M8 13h24', 3.4], ['p', 'M22 13h12', 6], ['p', 'M24 38h16', 6], ['h', 'M30 19v15', 3.4]],
    pecdeck: [['f', 'M24 44V5M14 44h20M9 7h30', 3], ['p', 'M24 17v15M17 34h14', 5], ['m', 'M9 7v20M39 7v20', 3.4], ['p', 'M9 19v8M39 19v8', 6]],
    pulldown: [['f', 'M6 44V5h24M6 44h34M32 36v8', 3], ['m', 'M28 5v11', 1.8], ['m', 'M13 21q3-5 8-5h14q5 0 8 5', 3.6], ['p', 'M24 35h16', 5]],
    row: [['f', 'M6 44V6M6 44h38M33 36v8', 3], ['m', 'M8 27h17', 1.8], ['m', 'M26 20v14', 4], ['p', 'M26 36h16', 5], ['f', 'M12 38l5-6', 3]],
    rope: [['f', 'M8 44V5h22M4 44h20', 3], ['m', 'M29 5v13', 1.8], ['m', 'M29 18l-7 15M29 18l7 15', 3.2], ['m', 'M22 33v.1M36 33v.1', 7]],
    cable: [['f', 'M8 44V5h22M4 44h20', 3], ['m', 'M29 5v15', 1.8], ['m', 'M29 20l-7 11h14z', 3.2]],
    pullup: [['f', 'M6 44V7M42 44V7', 3], ['m', 'M3 7h42', 4], ...FIGURE_HANG, ['h', 'M24 32l-4 5 2 6M24 32l4 5-2 6', 3.2]],
    legraise: [['f', 'M6 44V7M42 44V7', 3], ['m', 'M3 7h42', 4], ...FIGURE_HANG, ['h', 'M24 32h13', 3.6]],
    dip: [['f', 'M10 44V25M38 44V25', 3], ['m', 'M5 25h11M32 25h11', 4], ['h', 'M12 23l5-9h14l5 9M24 14v14', 3.4], ['h', 'M24 6.5v.1', 7], ['h', 'M24 28l-4 6 5 5M24 28l5 6-1 6', 3.2]],
    pushup: [['p', 'M4 43h40', 4], ['h', 'M34 24 8 38M33 25v14M24 29v10', 3.4], ['h', 'M40 20v.1', 7]],
    situp: [['p', 'M4 43h40', 4], ['h', 'M20 37l8-15M20 37l10-9 8 10M28 23l6 6', 3.4], ['h', 'M31 15v.1', 7]],
    backraise: [['f', 'M6 44h36M14 44l12-16M34 44l-8-16', 3], ['p', 'M22 24l9-3', 6], ['m', 'M10 38h8', 3.4], ['h', 'M12 35 26 20l14-4', 3.4], ['h', 'M43 11.5v.1', 6.5]]
  };

  /* First match wins. The exercise's name picks the station; how it is loaded
     (E.IMPLEMENTS, which the user can change) decides which list applies. */
  const BY_NAME = {
    machine: [[/leg press|hack/, 'legpress'], [/pull.?down/, 'pulldown'], [/\brows?\b/, 'row'], [/calf/, 'calf'], [/pec|fly|flye/, 'pecdeck'],
      [/leg (curl|ext)|ham|knee|quad/, 'legcurl']],
    cable: [[/pull.?down|pull.?up/, 'pulldown'], [/\brows?\b/, 'row'], [/crunch|push.?down|press.?down|rope|face|triceps|overhead/, 'rope'], [/./, 'cable']],
    bodyweight: [[/leg raise|knee raise|toes/, 'legraise'], [/pull.?up|chin.?up/, 'pullup'], [/\bdips?\b/, 'dip'], [/push.?up|plank/, 'pushup'],
      [/glute.?ham|back (raise|ext)|hyperext/, 'backraise'], [/./, 'situp']],
    barbell: [[/t.?bar/, 'tbar'], [/smith/, 'smith']]
  };
  function gearOf(name, implement) {
    const n = String(name || '').toLowerCase();
    const hit = (BY_NAME[implement] || []).find(([re]) => re.test(n));
    return hit ? hit[1] : implement;
  }

  // Plain colours: a gradient on a stroke disappears on a perfectly straight line.
  const FLAT = { f: '#66736e', m: '#d3dad7', p: '#a97c4c', h: '#93a09b' };
  const parts = (id, paint, scale = 1) => STATIONS[id].map(([role, d, w]) =>
    `<path d="${d}" fill="none" stroke="${paint ? paint[role] : 'currentColor'}"${!paint && role === 'f' ? ' opacity=".5"' : ''} stroke-width="${w * scale}" stroke-linecap="round" stroke-linejoin="round"/>`).join('');

  /** Shared gradients live once in the page, so every drawing can point at them. */
  function installDefs() {
    if (document.getElementById('gear-defs')) return;
    const box = document.createElement('div');
    box.id = 'gear-defs';
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    const stops = (list) => list.map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}"${a != null ? ` stop-opacity="${a}"` : ''}/>`).join('');
    const down = (id, list) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops(list)}</linearGradient>`;
    box.innerHTML = '<svg width="0" height="0"><defs>'
      + down('gWall', [[0, '#2c3734'], [1, '#1a211f']])
      + down('gSteel', [[0, '#8d9694'], [0.22, '#eef2f0'], [0.5, '#9aa3a0'], [1, '#3f4745']])
      + down('gRound', [[0, '#fff', 0.12], [0.16, '#fff', 0.38], [0.42, '#fff', 0], [1, '#000', 0.58]])
      + `<linearGradient id="gPost" x1="0" y1="0" x2="1" y2="0">${stops([[0, '#4a5753'], [0.3, '#3a4541'], [1, '#222a28']])}</linearGradient>`
      + down('gOak', [[0, '#d9ac74'], [0.18, '#b98a55'], [1, '#7d5a35']])
      + '<pattern id="gKnurl" width="3" height="3" patternUnits="userSpaceOnUse"><path d="M0 0 3 3M3 0 0 3" stroke="#20282a" stroke-opacity=".6" stroke-width=".55"/></pattern>'
      + '</defs></svg>';
    document.body.prepend(box);
  }

  /* ---------- Avatar: one colour, 24 px ----------------------------------- */

  const GLYPH = {
    barbell: '<path d="M1.5 11h21v2h-21z"/><rect x="4" y="6" width="2.6" height="12" rx="1"/><rect x="7.2" y="8" width="2" height="8" rx="0.8"/>'
      + '<rect x="17.4" y="6" width="2.6" height="12" rx="1"/><rect x="14.8" y="8" width="2" height="8" rx="0.8"/>',
    dumbbell: '<rect x="8" y="10.8" width="8" height="2.4" rx="1.2"/><rect x="2.5" y="6.5" width="5" height="11" rx="1.8"/>'
      + '<rect x="16.5" y="6.5" width="5" height="11" rx="1.8"/><rect x="7" y="9" width="1.6" height="6" rx="0.6"/><rect x="15.4" y="9" width="1.6" height="6" rx="0.6"/>',
    machine: '<rect x="11" y="1.5" width="2" height="21" rx="1" opacity="0.45"/>'
      + '<rect x="5" y="3" width="14" height="3.2" rx="1"/><rect x="5" y="7.4" width="14" height="3.2" rx="1"/><rect x="5" y="11.8" width="14" height="3.2" rx="1"/>'
      + '<rect x="5" y="16.2" width="14" height="3.2" rx="1" opacity="0.35"/><rect x="5" y="20.6" width="14" height="2" rx="1" opacity="0.35"/><circle cx="21" cy="13.4" r="1.7"/>',
    tbar: '<path d="M2 20.5 19 8.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M12.6 7.6l5.6 8M16 5.4l5.4 7.6" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/><path d="M1.5 22h9" stroke="currentColor" stroke-width="1.6" opacity=".5" stroke-linecap="round"/>',
    smith: '<path d="M3 1.5v21M21 1.5v21" stroke="currentColor" stroke-width="1.6" opacity=".5"/><path d="M1.5 11h21v2h-21z"/><rect x="5.6" y="6" width="2.6" height="12" rx="1"/><rect x="15.8" y="6" width="2.6" height="12" rx="1"/>'
  };
  const glyph = (gear) => (STATIONS[gear]
    ? `<svg class="glyph" viewBox="1 1 46 46">${parts(gear, null, 1.12)}</svg>`
    : GLYPH[gear] ? `<svg class="glyph" viewBox="0 0 24 24" fill="currentColor">${GLYPH[gear]}</svg>` : '');

  /* ---------- Loads --------------------------------------------------------- */

  // Edge-on plates: enamel colour by size, half height and thickness on Home.
  const PLATE = {
    25: ['#b9473f', 57, 27], 20: ['#3f68b5', 57, 24], 15: ['#c9a63f', 57, 21], 10: ['#3f8a63', 50, 17],
    5: ['#d9dcd8', 36, 12], 2.5: ['#66716d', 29, 9], 1.25: ['#a9afac', 22, 7], 0.5: ['#828a87', 17, 5]
  };
  const inKg = (p, profile) => (profile.units === 'kg' ? p : ({ 45: 20, 35: 15, 25: 10, 10: 5, 5: 2.5, 2.5: 1.25 }[p] ?? 1.25));
  const plate = (p, profile) => PLATE[inKg(p, profile)] || PLATE[0.5];
  /** Dark or light text, whichever reads on that plate. */
  const plateInk = (p, profile) => ([15, 5, 1.25].includes(inKg(p, profile)) ? '#1c2321' : '#fff');
  /** A T-bar has one loaded end and no bar weight to subtract. */
  const platesOn = (gear, weight, profile) => (gear === 'tbar'
    ? E.platesFor(weight * 2, 0, profile.plates)
    : E.platesFor(weight, profile.barWeight, profile.plates));
  const num = (n) => String(Math.round(n * 100) / 100);

  /* ---------- Set row: 90 x 60 --------------------------------------------- */

  function rowPicture(gear, weight, profile) {
    const w = Number(weight) || 0;
    if (gear === 'dumbbell') return svg(90, 60, rowDumbbell(w, profile));
    if (gear === 'barbell' || gear === 'smith' || gear === 'tbar') return svg(90, 60, rowBar(gear, w, profile));
    if (gear === 'machine') return svg(90, 60, rowStack(24, 46, w, profile));
    if (!STATIONS[gear]) return '';
    // Your own bodyweight has no stack to set: the station is the picture.
    if (BY_NAME.bodyweight.some(([, id]) => id === gear)) return svg(90, 60, `<g transform="translate(18 3) scale(1.13)">${parts(gear, FLAT)}</g>`);
    return svg(90, 60, `<g transform="translate(0 5) scale(1.04)">${parts(gear, FLAT)}</g>${rowStack(57, 24, w, profile)}`);
  }
  const svg = (w, h, inner) => `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">${inner}</svg>`;

  function rowBar(gear, weight, profile) {
    const { plates } = platesOn(gear, weight, profile);
    const tilt = gear === 'tbar';
    let s = gear === 'smith' ? '<rect x="82" y="2" width="4" height="56" rx="2" fill="url(#gPost)"/>' : '';
    s += '<rect x="0" y="27.5" width="90" height="5" rx="2.5" fill="url(#gSteel)"/><rect x="7" y="22" width="4" height="16" rx="1" fill="url(#gSteel)"/>';
    let x = 12.5;
    for (const p of plates.slice(0, 7)) {
      const [fill, r, t] = plate(p, profile);
      const h = r * 0.95;
      const tw = Math.max(4.5, t * 0.36);
      const box = `x="${x}" y="${30 - h / 2}" width="${tw}" height="${h}" rx="1.6"`;
      s += `<rect ${box} fill="${fill}"/><rect ${box} fill="url(#gRound)" opacity=".8"/>`;
      x += tw + 1.2;
    }
    return tilt ? `<path d="M4 57h30" stroke="#66736e" stroke-width="2.5" stroke-linecap="round"/><g transform="rotate(-14 45 30) translate(90 0) scale(-1 1)">${s}</g>` : s;
  }

  function rowDumbbell(weight, profile) {
    const kg = weight * (profile.units === 'kg' ? 1 : 0.45);
    const h = Math.max(22, Math.min(50, 18 + Math.sqrt(Math.max(0, kg)) * 6));
    const head = (x) => {
      const shape = `M${x + 3} ${30 - h / 2}h17l3 ${h * 0.24}v${h * 0.52}l-3 ${h * 0.24}h-17l-3-${h * 0.24}v-${h * 0.52}z`;
      return `<path d="${shape}" fill="#55615c"/><path d="${shape}" fill="url(#gRound)" opacity=".7"/>`
        + `<text x="${x + 11.5}" y="34.2" text-anchor="middle" fill="#eff2ef" font-size="${num(weight).length > 3 ? 9 : 12}" font-weight="700">${num(weight)}</text>`;
    };
    return `<rect x="28" y="27" width="34" height="6" fill="url(#gSteel)"/><rect x="31" y="27" width="28" height="6" fill="url(#gKnurl)"/>${head(6)}${head(61)}`;
  }

  /** Eight plates around the pin, so the pin always shows and so does its number. */
  function rowStack(x, w, weight, profile) {
    const { pin } = E.stackPlan(weight, profile.stackStep);
    const from = Math.max(1, pin - 5);
    let s = '';
    for (let i = 0; i < 8; i++) {
      const n = from + i;
      const y = 2 + i * 7.1;
      const on = n <= pin;
      s += `<rect x="${x}" y="${y}" width="${w}" height="6" rx="1.4" fill="${on ? '#8b9894' : '#333d3a'}"/>`;
      if (on) s += `<rect x="${x}" y="${y}" width="${w}" height="6" rx="1.4" fill="url(#gRound)" opacity=".6"/>`;
    }
    if (pin) {
      const y = 5 + (pin - from) * 7.1;
      s += `<path d="M${x + w * 0.5} ${y}H${x + w + 2}" stroke="#eff2ef" stroke-width="2.2"/><circle cx="${x + w + 3.5}" cy="${y}" r="4" fill="#d05a50"/>`;
    }
    return s;
  }

  /* ---------- Home: 720 x 170, its right edge always shows ----------------- */

  function scene(gear, weight, profile, name) {
    const w = Number(weight) || 0;
    let thing = '';
    if (gear === 'barbell' || gear === 'smith' || gear === 'tbar') thing = barScene(gear, w, profile, barRests(gear, name));
    else if (gear === 'dumbbell') thing = dumbbellScene(w, profile);
    else if (gear === 'machine') thing = oak(148, 22) + stackScene(w, profile);
    else if (STATIONS[gear]) {
      const free = BY_NAME.bodyweight.some(([, id]) => id === gear);
      thing = `${oak(148, 22)}<ellipse cx="${free ? 520 : 372}" cy="149" rx="82" ry="4" fill="#000" opacity=".4"/>`
        + `<g transform="translate(${free ? 442 : 296} 6) scale(3.2)"><g transform="translate(.5 .5)" opacity=".45">${parts(gear, { f: '#000', m: '#000', p: '#000', h: '#000' })}</g>${parts(gear, FLAT)}`
        + `<g opacity=".28" transform="translate(-.35 -.45)">${STATIONS[gear].map(([, d, sw]) => `<path d="${d}" fill="none" stroke="#fff" stroke-width="${sw * 0.22}" stroke-linecap="round" stroke-linejoin="round"/>`).join('')}</g></g>`
        + (free ? '' : stackScene(w, profile));
    }
    if (!thing) return '';
    return `<svg viewBox="0 0 720 170" preserveAspectRatio="xMaxYMid slice" aria-hidden="true"><rect width="720" height="170" fill="url(#gWall)"/>${thing}</svg>`;
  }

  /** The oak platform: boards with a grain that repeats nowhere you can see. */
  function oak(y, h) {
    let s = `<rect y="${y}" width="720" height="${h}" fill="url(#gOak)"/>`;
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

  /** Where a barbell waits for you: on the floor, on blocks, over a bench, or in a rack. */
  function barRests(gear, name) {
    const n = String(name || '').toLowerCase();
    if (gear === 'tbar') return 'floor';
    if (gear === 'smith') return 'rack';
    if (/block/.test(n)) return 'blocks';
    if (/rack pull/.test(n)) return 'rack';
    if (/deadlift|\brdl\b|\brows?\b|floor press|hip thrust|glute bridge|curl|skull|shrug|clean|snatch/.test(n)) return 'floor';
    if (/bench|incline|decline|board press|pin press|spoto|slingshot|close.?grip/.test(n)) return 'bench';
    return 'rack';
  }

  const post = (x, top, bottom) => {
    let s = `<rect x="${x}" y="${top}" width="30" height="${bottom - top}" fill="url(#gPost)"/>`;
    for (let y = top + 10; y < bottom - 4; y += 21) s += `<circle cx="${x + 15}" cy="${y}" r="4" fill="#121716"/><path d="M${x + 11.4} ${y + 1.5}a4 4 0 0 0 7.2 0" fill="none" stroke="#6b7a75" stroke-width=".8"/>`;
    return s;
  };

  function barScene(gear, weight, profile, rests) {
    const list = platesOn(gear, weight, profile).plates.slice(0, 7);
    const cy = 88;
    const FLOOR = 148;
    const biggest = Math.max(13, ...list.map((p) => plate(p, profile)[1]));
    // What stands behind the bar, and how the bar itself is placed against it.
    let back = '';
    let place = '';
    if (rests === 'rack') {
      // High in the rack: no floor in the picture.
      back = post(384, 0, 170);
      place = 'translate(0 -4)';
    } else if (rests === 'bench') {
      back = oak(FLOOR, 22) + '<ellipse cx="330" cy="149" rx="110" ry="4" fill="#000" opacity=".4"/>'
        + '<rect x="268" y="122" width="12" height="27" fill="url(#gPost)"/><rect x="248" y="143" width="52" height="6" rx="2" fill="url(#gPost)"/>'
        + '<rect x="218" y="105" width="112" height="18" rx="7" fill="#9a7146"/><rect x="218" y="105" width="112" height="18" rx="7" fill="url(#gRound)" opacity=".75"/>'
        + post(396, 26, FLOOR) + '<rect x="376" y="143" width="70" height="6" rx="2" fill="url(#gPost)"/>';
      place = 'translate(112 -11) scale(.74)';
    } else {
      const top = rests === 'blocks' ? 128 : FLOOR;
      back = oak(FLOOR, 22) + `<ellipse cx="500" cy="150" rx="${rests === 'blocks' ? 90 : 62}" ry="4" fill="#000" opacity=".45"/>`;
      if (rests === 'blocks') back += '<rect x="446" y="128" width="116" height="21" rx="2" fill="url(#gOak)"/><path d="M446 138.5h116" stroke="#3a2610" stroke-opacity=".55"/>';
      place = `translate(0 ${top - cy - biggest})`;
    }
    const racked = rests === 'rack' || rests === 'bench';
    // Shaft, knurling, the hook under it, shoulder, sleeve
    let s = `<rect x="-10" y="${cy - 4}" width="470" height="8" fill="url(#gSteel)"/><rect x="60" y="${cy - 4}" width="290" height="8" fill="url(#gKnurl)"/>`;
    if (racked && gear !== 'smith') s += `<path d="M380 ${cy + 4}h38v12h-38z" fill="#1b2220"/><path d="M412 ${cy - 9}h6v25h-6z" fill="#2b3431"/>`;
    if (gear === 'smith') s += `<rect x="378" y="${cy - 13}" width="42" height="26" rx="4" fill="url(#gSteel)"/>`;
    s += `<rect x="456" y="${cy - 7}" width="230" height="14" rx="1.5" fill="url(#gSteel)"/><rect x="450" y="${cy - 13}" width="11" height="26" rx="2" fill="url(#gSteel)"/>`;
    let x = 463;
    list.forEach((p, i) => {
      const [fill, r, t] = plate(p, profile);
      const ink = plateInk(p, profile);
      s += `<g class="ux-plate" style="--i:${i}"><rect x="${x}" y="${cy - r}" width="${t}" height="${r * 2}" rx="${Math.min(4, t / 3)}" fill="${fill}"/>`
        + `<rect x="${x}" y="${cy - r}" width="${t}" height="${r * 2}" rx="${Math.min(4, t / 3)}" fill="url(#gRound)"/>`
        + `<path d="M${x + 1.2} ${cy - r + 4}v${r * 2 - 8}M${x + t - 1.2} ${cy - r + 4}v${r * 2 - 8}" stroke="#fff" stroke-opacity=".2" stroke-width=".9"/>`
        + (t >= 17 ? `<text transform="translate(${x + t / 2 + 4.4} ${cy + 1}) rotate(-90)" text-anchor="middle" fill="${ink}" font-size="13" font-weight="700">${p}</text>` : '')
        + '</g>';
      x += t + 1.5;
    });
    if (list.length) s += `<g class="ux-plate" style="--i:${list.length}"><rect x="${x + 1}" y="${cy - 12}" width="13" height="24" rx="3" fill="#2b3431"/><rect x="${x + 1}" y="${cy - 12}" width="13" height="24" rx="3" fill="url(#gRound)"/><path d="M${x + 7} ${cy - 12}l7-11" stroke="#59655f" stroke-width="3.4" stroke-linecap="round"/></g>`;
    return `${back}<g transform="${place}">${s}</g>`;
  }

  function dumbbellScene(weight, profile) {
    const unit = profile.units === 'kg' ? 1 : 0.45;
    const r = Math.max(22, Math.min(46, 16 + Math.sqrt(weight * unit) * 5));
    const head = r * 1.05;
    const one = (cx, i) => {
      const cy = 138 - r;
      const hex = (x) => `<path d="M${x + 5} ${cy - r}h${head - 10}l5 ${r * 0.45}v${r * 1.1}l-5 ${r * 0.45}h-${head - 10}l-5-${r * 0.45}v-${r * 1.1}z" fill="#39423f"/>`
        + `<path d="M${x + 5} ${cy - r}h${head - 10}l5 ${r * 0.45}v${r * 1.1}l-5 ${r * 0.45}h-${head - 10}l-5-${r * 0.45}v-${r * 1.1}z" fill="url(#gRound)"/>`
        + `<path d="M${x} ${cy - r * 0.55}h${head}" stroke="#fff" stroke-opacity=".16"/>`
        + `<text x="${x + head / 2}" y="${cy + 6}" text-anchor="middle" fill="#eef2f0" font-size="${r > 32 ? 18 : 15}" font-weight="700">${num(weight)}</text>`;
      return `<g class="ux-plate" style="--i:${i}"><ellipse cx="${cx}" cy="140" rx="${head + 34}" ry="4" fill="#000" opacity=".4"/>`
        + `<rect x="${cx - 32}" y="${cy - 6}" width="64" height="12" fill="url(#gSteel)"/><rect x="${cx - 26}" y="${cy - 6}" width="52" height="12" fill="url(#gKnurl)"/>`
        + hex(cx - 28 - head) + hex(cx + 28) + '</g>';
    };
    return oak(138, 32) + one(624, 1) + one(624 - (head * 2 + 74), 0);
  }

  function stackScene(weight, profile) {
    const step = profile.stackStep;
    const plan = E.stackPlan(weight, step);
    if (!plan.pin) return '';
    const from = Math.max(1, plan.pin - 3);
    let s = '<rect x="470" y="0" width="10" height="170" fill="url(#gPost)"/><rect x="640" y="0" width="10" height="170" fill="url(#gPost)"/>';
    for (let i = 0; i < 6; i++) {
      const n = from + i;
      const y = 6 + i * 27;
      const lit = n <= plan.pin;
      s += `<g${lit ? ` class="ux-plate" style="--i:${plan.pin - n}"` : ''}><rect x="492" y="${y}" width="136" height="24" rx="3" fill="${lit ? '#7d8985' : '#2d3633'}"/><rect x="492" y="${y}" width="136" height="24" rx="3" fill="url(#gRound)"/>`
        + `<text x="510" y="${y + 17}" fill="${lit ? '#141a18' : '#8e9a95'}" font-size="13" font-weight="700">${n}</text>`
        + `<circle cx="560" cy="${y + 12}" r="4.5" fill="#121716"/>`;
      if (n === plan.pin) s += `<rect x="556" y="${y + 9}" width="92" height="6" rx="3" fill="url(#gSteel)"/><circle cx="654" cy="${y + 12}" r="10" fill="#b9473f"/><circle cx="654" cy="${y + 12}" r="10" fill="url(#gRound)"/>`;
      s += '</g>';
    }
    return s;
  }

  window.SBSGear = { gearOf, glyph, rowPicture, scene, barRests, plate, plateInk, platesOn, installDefs };
}());
