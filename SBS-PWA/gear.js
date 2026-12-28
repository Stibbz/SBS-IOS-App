/* ============================================================================
   Gear: what an exercise is loaded with, drawn.

   Four things only: a barbell (its right side, with the plates on it), a
   dumbbell, a machine's stack with its pin, and a cable stack. A bodyweight
   exercise has nothing to load, so it gets no drawing. The same picture is
   used on a set row, on Home and in the loading sheet.

   Vector only, no network, no training maths. app.js passes in what it needs.
   ========================================================================= */
(function () {
  'use strict';
  const E = window.SBSEngine;

  /** Shared gradients live once in the page, so every drawing can point at them. */
  function installDefs() {
    if (document.getElementById('gear-defs')) return;
    const box = document.createElement('div');
    box.id = 'gear-defs';
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    const down = (id, list) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${
      list.map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}"${a != null ? ` stop-opacity="${a}"` : ''}/>`).join('')}</linearGradient>`;
    box.innerHTML = '<svg width="0" height="0"><defs>'
      + down('gSteel', [[0, '#8d9694'], [0.22, '#eef2f0'], [0.5, '#9aa3a0'], [1, '#3f4745']])
      + down('gRound', [[0, '#fff', 0.12], [0.16, '#fff', 0.38], [0.42, '#fff', 0], [1, '#000', 0.58]])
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
    cable: '<circle cx="12" cy="5" r="3.4" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="5" r="1"/>'
      + '<path d="M12 8.4V15" stroke="currentColor" stroke-width="1.6"/>'
      + '<path d="M7.5 15.5h9l-1.6 5.5H9.1Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    bodyweight: '<circle cx="12" cy="4.2" r="2.6"/>'
      + '<path d="M12 8v7.5M5.5 10.6 12 9l6.5 1.6M12 15.5l-3.6 6.2M12 15.5l3.6 6.2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
  };
  const glyph = (implement) => (GLYPH[implement] ? `<svg class="glyph" viewBox="0 0 24 24" fill="currentColor">${GLYPH[implement]}</svg>` : '');

  /* ---------- Plates -------------------------------------------------------- */

  // Colour by size as in competition, half the height, and the thickness.
  const PLATE = {
    25: ['#b9473f', 60, 22], 20: ['#3f68b5', 60, 20], 15: ['#c9a63f', 60, 18], 10: ['#3f8a63', 52, 16],
    5: ['#d9dcd8', 37, 12], 2.5: ['#66716d', 30, 9], 1.25: ['#a9afac', 23, 7], 0.5: ['#828a87', 18, 5]
  };
  const inKg = (p, profile) => (profile.units === 'kg' ? p : ({ 45: 20, 35: 15, 25: 10, 10: 5, 5: 2.5, 2.5: 1.25 }[p] ?? 1.25));
  const plate = (p, profile) => PLATE[inKg(p, profile)] || PLATE[0.5];
  /** Dark or light text, whichever reads on that plate. */
  const plateInk = (p, profile) => ([15, 5, 1.25].includes(inKg(p, profile)) ? '#1c2321' : '#fff');
  /** A T-bar has one loaded end and no bar weight to subtract. */
  const isTbar = (name) => /t.?bar row/i.test(name || '');
  /** The plates you have for an exercise: one set for all, unless you gave it its own. */
  const platesFor = (name, profile) => (profile.platesShared === false && profile.platesBy?.[name]) || profile.plates;
  const platesOn = (name, weight, profile) => (isTbar(name)
    ? E.platesFor(weight * 2, 0, platesFor(name, profile))
    : E.platesFor(weight, profile.barWeight, platesFor(name, profile)));
  /** The weights a machine really has, when they were entered for this exercise. */
  const stackKey = (name) => String(name || '').trim().toLowerCase();
  const stackFor = (name, profile) => (profile.stacks?.[stackKey(name)]?.length ? profile.stacks[stackKey(name)] : null);
  const num = (n) => String(Math.round(n * 100) / 100);

  /* ---------- The pictures, on a 300 x 130 field ---------------------------- */

  const block = (x, y, w, h, r, fill) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`
    + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="url(#gRound)"/>`;

  /** The right side of the bar. The shaft runs out of the picture on the left. */
  function barbell(weight, profile, name, big) {
    const { plates } = platesOn(name, weight, profile);
    let x = 119;
    let on = '';
    plates.slice(0, 7).forEach((p, i) => {
      const [fill, r, t] = plate(p, profile);
      on += `<g class="ux-plate" style="--i:${i}">${block(x, 65 - r, t, r * 2, Math.min(4, t / 3), fill)}`
        + (big && t >= 16 ? `<text transform="translate(${x + t / 2 + 4.6} 65) rotate(-90)" text-anchor="middle" fill="${plateInk(p, profile)}" font-size="13" font-weight="700">${num(p)}</text>` : '')
        + '</g>';
      x += t + 1.5;
    });
    // A sleeve is about as long as a big plate is tall.
    const end = Math.max(228, x + 20);
    return `<rect x="-400" y="61" width="512" height="8" fill="url(#gSteel)"/><rect x="-400" y="61" width="478" height="8" fill="url(#gKnurl)"/>`
      + `<rect x="112" y="58" width="${end - 112}" height="14" rx="2" fill="url(#gSteel)"/><rect x="107" y="51" width="11" height="28" rx="2.5" fill="url(#gSteel)"/>${on}`;
  }

  function dumbbell(weight, profile) {
    const kg = weight * (profile.units === 'kg' ? 1 : 0.45);
    const r = Math.max(30, Math.min(58, 22 + Math.sqrt(Math.max(0, kg)) * 5.6));
    const w = 46 + r * 0.25;
    const head = (x) => {
      const d = `M${x + 7} ${65 - r}h${w - 14}l7 ${r * 0.45}v${r * 1.1}l-7 ${r * 0.45}h-${w - 14}l-7-${r * 0.45}v-${r * 1.1}z`;
      return `<path d="${d}" fill="#55615c"/><path d="${d}" fill="url(#gRound)" opacity=".8"/>`
        + `<text x="${x + w / 2}" y="74" text-anchor="middle" fill="#eff2ef" font-size="${num(weight).length > 2 ? 21 : 27}" font-weight="700">${num(weight)}</text>`;
    };
    return `<rect x="136" y="57" width="72" height="16" fill="url(#gSteel)"/><rect x="142" y="57" width="60" height="16" fill="url(#gKnurl)"/>${head(140 - w)}${head(204)}`;
  }

  /** Six plates around the pin, so the pin always shows. */
  function stack(x, w, weight, profile, name, big) {
    let own = stackFor(name, profile);
    const at = own && (E.stackNearest(weight, own) ?? weight);
    if (own && !own.includes(at)) own = [...own, at].sort((a, b) => a - b);
    const pin = own ? own.indexOf(at) + 1 : E.stackPlan(weight, profile.stackStep).pin;
    const from = Math.max(1, pin - 3);
    let s = '';
    for (let i = 0; i < 6; i++) {
      const n = from + i;
      const y = 3 + i * 21;
      const on = n <= pin;
      s += block(x, y, w, 19, 3, on ? '#87938f' : '#323b38');
      if (big) s += `<text x="${x + 10}" y="${y + 14}" fill="${on ? '#141a18' : '#a3aea9'}" font-size="12" font-weight="700">${own ? (own[n - 1] == null ? '' : num(own[n - 1])) : n}</text>`;
      s += `<circle cx="${x + w / 2}" cy="${y + 9.5}" r="3.4" fill="#121716"/>`;
      if (n === pin) {
        s += `<rect x="${x + w / 2 - 2}" y="${y + 6.5}" width="${w / 2 + 16}" height="6" rx="3" fill="url(#gSteel)"/>`
          + `<circle cx="${x + w + 18}" cy="${y + 9.5}" r="9" fill="#c9524a"/><circle cx="${x + w + 18}" cy="${y + 9.5}" r="9" fill="url(#gRound)" opacity=".7"/>`;
      }
    }
    return s;
  }

  const cable = (weight, profile, name, big) => '<path d="M92 14h62" stroke="#5a6762" stroke-width="7" stroke-linecap="round"/>'
    + '<path d="M92 20v44" stroke="#cfd6d3" stroke-width="2.6"/><path d="M92 64l-15 28h30z" fill="none" stroke="#cfd6d3" stroke-width="6" stroke-linejoin="round"/>'
    + `<circle cx="92" cy="15" r="11" fill="#87938f"/><circle cx="92" cy="15" r="11" fill="url(#gRound)"/><circle cx="92" cy="15" r="3" fill="#121716"/>${stack(134, 92, weight, profile, name, big)}`;

  function art(implement, weight, profile, name, big) {
    const w = Number(weight) || 0;
    if (implement === 'barbell') return barbell(w, profile, name, big);
    if (!(w > 0)) return '';
    if (implement === 'dumbbell') return dumbbell(w, profile);
    if (implement === 'machine') return stack(108, 112, w, profile, name, big);
    if (implement === 'cable') return cable(w, profile, name, big);
    return '';
  }

  /** On a set row: 90 x 60. Empty when there is nothing to load. */
  function small(implement, weight, profile, name) {
    const a = art(implement, weight, profile, name, false);
    return a && `<svg viewBox="70 0 195 130" width="90" height="60" aria-hidden="true">${a}</svg>`;
  }
  /** On Home and in the loading sheet. */
  function large(implement, weight, profile, name) {
    const a = art(implement, weight, profile, name, true);
    return a && `<svg viewBox="${implement === 'barbell' ? -20 : 20} -4 300 138" aria-hidden="true">${a}</svg>`;
  }

  window.SBSGear = { glyph, small, large, plate, plateInk, platesFor, platesOn, stackKey, stackFor, isTbar, installDefs };
}());
