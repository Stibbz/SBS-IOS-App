// Copies the PWA into www/, which is what Capacitor bundles into the app.
//
// SBS-PWA/ is the source of truth and stays independently deployable. This
// wrapper never edits it; it takes a fresh copy on every build. www/ is
// gitignored.
//
// Copied: every file at the top level of SBS-PWA/ except documentation.
// The service worker goes along too, but it is inert in the native app:
// app.js only registers it on http(s) origins, and the app is served from
// capacitor://localhost.

'use strict';
const fs = require('node:fs');
const path = require('node:path');

const src = path.resolve(__dirname, '..', '..', 'SBS-PWA');
const dest = path.resolve(__dirname, '..', 'www');
const SKIP = new Set(['README.md']);

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

let n = 0;
for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
  if (!entry.isFile() || SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
  fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
  n++;
}

if (!fs.existsSync(path.join(dest, 'index.html'))) {
  console.error('copy-web: no index.html in SBS-PWA/');
  process.exit(1);
}
console.log(`copy-web: ${n} files -> www/`);
