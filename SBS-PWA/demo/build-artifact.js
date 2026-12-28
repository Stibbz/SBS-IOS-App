#!/usr/bin/env node
/*
 * Builds one self-contained HTML file of the PWA with the demo store, for the
 * design-review artifact: styles, scripts and the font inlined, no network.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 *
 * The artifact is preview.html as index.html, with this build beside it as
 * app.html: it always opens at iPhone size.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const script = (code) => `<script>\n${code.replace(/<\/script/gi, '<\\/script')}\n</script>`;

let html = read('index.html');
const font = fs.readFileSync(path.join(root, 'fonts/dm-sans.woff2')).toString('base64');
const demoCss = `
/* An iPhone has no scrollbar gutter, so the framed one should not either. */
@media (max-width: 600px) { html { scrollbar-width: none; } }
.demo-switch { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(86px + env(safe-area-inset-bottom)); z-index: 60;
  background: var(--yellow); color: #111; border: 0; border-radius: 999px; padding: 9px 16px; font: 600 0.85rem inherit; font-family: inherit;
  box-shadow: 0 6px 20px rgba(0,0,0,0.5); }
.demo-switch { white-space: nowrap; }
.demo-switch.top { bottom: auto; top: calc(10px + env(safe-area-inset-top)); left: auto; right: 12px; transform: none; padding: 6px 12px; font-size: 0.78rem; }
.demo-switch[hidden], body.dragging .demo-switch, body.sheet-open .demo-switch { display: none; }`;
const css = demoCss + read('styles.css').replace('url("./fonts/dm-sans.woff2")', `url(data:font/woff2;base64,${font})`);

html = html
  .replace(/<link rel="(manifest|apple-touch-icon|icon)"[^>]*>\n/g, '')
  .replace('<link rel="stylesheet" href="./styles.css">', `<style>\n${css}\n</style>`)
  .replace('<link rel="stylesheet" href="./ux.css">', `<style>\n${read('ux.css')}\n</style>`)
  .replace('<title>SBS Hypertrophy</title>', '<title>SBS Hypertrophy · demo</title>');

for (const f of ['engine.js', 'gear.js', 'hrm.js', 'sync.js', 'week0.js', 'app.js', 'ux.js']) {
  const tag = `<script src="./${f}"></script>`;
  if (!html.includes(tag)) throw new Error(`missing ${tag}`);
  let code = script(read(f));
  if (f === 'app.js') code = script(read('demo/demo-store.js')) + '\n' + code;
  html = html.replace(tag, () => code);
}
process.stdout.write(html);
