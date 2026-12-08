# SBS Hypertrophy — roadmap

Working doc. The goal: the SBS Hypertrophy Template as an app you actually use —
on the iPhone in the gym, on the desktop at home, one shared set of data you trust.

Last updated: 2026-12-08

---

## Where we are now

- [x] SBS engine ported from the spreadsheet, 48 self-test assertions passing
- [x] PWA: set logging, rest timers, plate maths, single @8, progress, 21-week view
- [x] Polar H10 over Web Bluetooth, with HR-recovery-driven rest
- [x] Return-to-lifting ramp that caps the last set without breaking autoregulation
- [x] Published and usable: <https://claude.ai/artifact/BRChjbdsTaFmmnrqMZSR6d>

- [x] Sync server built and **deployed on the always-on home server** (Track 1)
- [x] Native iPhone app builds on CI as an unsigned IPA (Track 3)
- [x] AltServer running on the home server: phone paired over USB once, now visible
      over Wi-Fi (Track 3)

## Next up, in order

1. **Install AltStore on the phone** through the home server's AltServer. Never
   attempted yet. The first Apple sign-in provisions anisette and will ask for 2FA.
2. **Sideload the SBS IPA** through AltStore, set the sync server address in Settings,
   allow Local Network, and check a session syncs.
3. **Confirm a Wi-Fi refresh** from AltStore with no cable attached. That is the proof
   the whole refresh chain works.
4. **Native Bluetooth** for the Polar H10 in the app (the `hrm.js` transport shim).
5. Enter real training maxes. Still the only thing blocking actual use.

---

## Decisions locked in

| Decision | Choice | Why |
| --- | --- | --- |
| Program | SBS Hypertrophy Template, 3× | Matches the Mon/Wed/Fri plan; chest covered by bench + incline + DB bench |
| Distribution | Route A: GitHub Actions build, sideload | Free; upgrades to TestFlight later by changing only the signing step |
| Sideload refresh | AltServer in Docker on the always-on server | More reliable than SideStore's VPN approach |
| Users | Single user, no accounts | Nothing to authenticate |
| Network | LAN only, no internet exposure | Big simplification: no TLS, no reverse proxy, no auth surface |
| Server stack | Node 24 + built-in `node:sqlite`, no npm deps | Verified working; one file, one SQLite database, nothing to rot |
| Design | MacroFactor as reference, **dark only** | Same Stronger By Science people; no light mode is ever used, so none gets built |
| Code source of truth | The PWA | The native app wraps it; `SBS-PWA/` stays independently deployable |
| Data source of truth | The server | The phone is where writes *originate*, but the server holds the durable, backed-up copy |
| Repository | Public GitHub | Free macOS CI minutes; nothing sensitive in the source. Whitelist `.gitignore` keeps the SBS spreadsheets and all personal data out |

### A conflict that resolved itself

LAN-only means plain HTTP, which normally costs you Web Bluetooth, service workers and
home-screen install — all three need a secure context. It does not bite us:

- The iPhone **native app** serves from `capacitor://localhost`, which *is* a secure
  context, and uses native Bluetooth anyway.
- The **desktop** browser needs neither Bluetooth nor offline.

If we ever want the Safari PWA on the phone against the LAN server, that is when a
self-signed certificate or Tailscale becomes necessary. Not now.

---

## Track 1 — Sync server  ✓ done, deployed

Removes browser storage as the system of record. Browser storage stays, but only as an
offline cache; the SQLite file on the server becomes the thing that matters.

- [x] Single-file Node server: static hosting for the web app + a small JSON API
- [x] SQLite schema: one `config` document, one document per session, each with `updatedAt`
- [x] Sync endpoints: pull changed-since, push changed, newest `updatedAt` wins per document
- [x] `docker-compose.yml`, bind-mounted database file
- [x] `VACUUM INTO` backup on startup and daily, keeping 14
- [x] Verified: incremental pull, stale-write rejection, bad ids, path traversal
- [x] **Client sync layer** — IndexedDB cache plus an outbox that drains when reachable
- [x] Split the single `localStorage` blob into `config` + per-session documents
- [x] Offline behaviour verified: a session logged with no connectivity queues and
      pushes on reconnect
- [x] Cross-device verified: wiping a device and reloading pulls everything back,
      including the derived training-max chain
- [x] One-time import of the old `localStorage` blob, which is left in place as a fallback
- [x] Sync status in the UI: a pill in the header, server address and state in Settings
- [x] JSON export and restore
- [x] Offline caching verified in headless Chromium against the sync server: the app
      shell loads with the network off. This also found and fixed a bug where the
      service worker cached `/api/health` and `/api/pull`, so the app could report a
      dead server as reachable and miss new data. `/api/*` now always goes to the network
- [x] Deployed on the always-on home server from a private homelab compose file that
      builds from a plain checkout of this repo (see README, *What is deliberately not here*)
- [ ] Offline caching on the iPhone itself (Safari or the native app) is still untested
- [x] CI: syntax check, engine self-test and a sync-server smoke test on every push

**Conflict handling.** Per-document last-write-wins. Safe here because a session is only
ever edited on one device at a time in practice. Whole-file sync would not be safe —
logging on the phone would clobber desktop edits.

**Why not CouchDB/PouchDB.** It would hand us conflict resolution for free, at the cost of
a much larger dependency and a server component neither of us will want to debug. Worth
revisiting only if last-write-wins proves wrong in practice.

---

## Track 2 — MacroFactor-style redesign

Independent of everything else; can land whenever.

**Dark only.** MacroFactor is light-first; we take its structure, typography and charts
and put them on dark surfaces. No light mode gets built, and no `prefers-color-scheme`
light branches.

- [ ] Heavy condensed uppercase for headings, matching the reference
- [ ] Card and chip shapes, segmented controls, Material-3-ish elevation on dark
- [ ] Richer charts — trend lines are a big part of why MacroFactor reads well
- [ ] Rework the accent against dark: MacroFactor's palette assumes a light ground, so
      its colours need re-picking for contrast rather than copying by hex
- [ ] Keep: large tabular numerals, one-handed hit targets, thumb-reachable rest bar

---

## Track 3 — Native iPhone app

- [x] Capacitor project wrapping `SBS-PWA/`, web assets copied by a sync script
- [ ] Transport shim in `hrm.js`: native BLE in the app, Web Bluetooth in a browser
      (the GATT parsing, RMSSD and rest logic are already transport-independent)
- [ ] `@capacitor-community/bluetooth-le` for the Polar H10
- [x] GitHub Actions: macOS runner, `cap add ios`, `xcodebuild` → unsigned IPA artifact
      (the iOS folder is generated on the runner, never committed from Windows;
      Capacitor 9 uses Swift Package Manager, so no `pod install`)
- [ ] Install the IPA on the phone and check sync against the LAN server  ← **next**
- [ ] Background-safe rest timer and audio under iOS lifecycle rules
- [x] AltServer + anisette in Docker, `network_mode: host` for mDNS. Uses the maintained
      Ben-Diehlci `altserver-linux` fork with netmuxd for Wi-Fi, plus `anisette-v3-server`.
      Phone paired over USB once; now reached over Wi-Fi only
- [ ] AltStore installed on the phone via that AltServer (not attempted yet)
- [ ] A Wi-Fi refresh confirmed end to end, no cable
- [ ] Forced refresh every 12h, only if AltStore's own background refresh proves unreliable

Versions confirmed current: Capacitor 9.1.1 (needs Node 24, Xcode 27; CI uses the `xcode-27` runner), `@capacitor-community/bluetooth-le` 8.4.0.

---

## Track 4 — AirPods Pro 3 heart rate

Needs Track 3 first. This is the only way to get AirPods HR — HealthKit has no web API.

- [ ] HealthKit plugin reading live workout heart rate
- [ ] Feed it into the same `hr` object the strap feeds, so the rest engine stays unaware
- [ ] Source priority when both strap and AirPods are live
- [ ] Workout session handling so iOS keeps delivering samples in the background

Apple Watch live HR additionally needs a watchOS companion target. Out of scope unless
you want it.

---

## Open questions

1. **Training maxes.** Still unset. The app needs real numbers before week 1, and SBS
   advises estimating low. This is the only thing blocking actual use.
   *(Resolved: the repo lives at `source/repos/SBS-IOS-App`, a clean folder with no
   spreadsheets in it, pushed to <https://github.com/Stibbz/SBS-IOS-App>.)*

---

## Who does what

**Me:** sync server, client sync layer, redesign, Capacitor project, CI workflow,
HealthKit plugin, Docker compose files.

**You:** Apple ID for signing, anything needing `sudo` or Docker on the server, and
testing the install. Claude can reach the server through Remote Control, but its sandbox
there has no `sudo` and no Docker socket, so it writes files and diagnoses from logs while
you run the commands. It has no iPhone and no macOS.

**Can't be verified from here:** anything touching real hardware — the H10 connection,
the HealthKit stream, the IPA install, AltStore refresh. Expect a round or two of
fixing on those.
