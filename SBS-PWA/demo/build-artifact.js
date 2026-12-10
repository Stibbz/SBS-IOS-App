#!/usr/bin/env node
/*
 * Builds one self-contained HTML file of the PWA with the demo store, for the
 * design-review artifact: styles, scripts and the font inlined, no network.
 *
 *   node SBS-PWA/demo/build-artifact.js > /tmp/sbs-demo.html
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const script = (code) => `<script>\n${code.replace(/<\/script/gi, '<\\/script')}\n</script>`;

let html = read('index.html');
const font = fs.readFileSync(path.join(root, 'fonts/dm-sans.woff2')).toString('base64');
const css = read('styles.css').replace('url("./fonts/dm-sans.woff2")', `url(data:font/woff2;base64,${font})`);

html = html
  .replace(/<link rel="(manifest|apple-touch-icon|icon)"[^>]*>\n/g, '')
  .replace('<link rel="stylesheet" href="./styles.css">', `<style>\n${css}\n</style>`)
  .replace('<title>SBS Hypertrophy</title>', '<title>SBS Hypertrophy · demo</title>');

for (const f of ['engine.js', 'hrm.js', 'sync.js', 'app.js']) {
  const tag = `<script src="./${f}"></script>`;
  if (!html.includes(tag)) throw new Error(`missing ${tag}`);
  let code = script(read(f));
  if (f === 'app.js') code = script(read('demo/demo-store.js')) + '\n' + code;
  html = html.replace(tag, () => code);
}
process.stdout.write(html);
