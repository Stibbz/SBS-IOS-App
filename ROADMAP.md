# SBS Hypertrophy — roadmap

Working doc. The goal: the SBS Hypertrophy Template as an app you actually use —
on the iPhone in the gym, on the desktop at home, one shared set of data you trust.

Last updated: 2026-12-09

---

## Current direction: the PWA on the iPhone

**The PWA is the active route.** The iPhone runs `SBS-PWA/` from Safari, installed to
the home screen, served by the sync server on the home LAN. Everything below is about
getting that working day to day.

**The native IPA route is parked, not abandoned** (see *Parked — native iPhone app*).
Free sideloading failed at the Apple sign-in step, so there is currently no way to get
an IPA onto the phone. A paid Apple Developer account ($99/year) is expected soon, and
with it the plan is to resume the native app through TestFlight. All of that code is
kept intact so it can pick up where it stopped.

## Where we are now

- [x] SBS engine ported from the spreadsheet, 289 self-test assertions passing
- [x] PWA: set logging, rest timers, plate maths, single @8, progress, 21-week view
- [x] Phone-first redesign: tap-to-log sets, stepper sheets instead of number fields, rep-out picker that previews the training-max change, per-session set count
- [x] Home with the next workout and its date, per-exercise history, post-workout summary, training-max projection against actual (`SBS-PWA/demo/build-artifact.js` builds a clickable demo on synthetic data)
- [x] Return-to-lifting ramp that caps the last set without breaking autoregulation
- [x] In a workout: swap an exercise (today or for good), skip it, superset two, own rest time, lasting notes, typed weights; a changed weight carries to the next sets
- [x] Novice Hypertrophy has its own summary, progress and review; the log exports as a spreadsheet; a new cycle can switch program
- [x] Sync server built and deployed on the always-on home server
- [x] Offline logging and cross-device sync verified in desktop Chromium
- [x] Published and usable: <https://claude.ai/artifact/BRChjbdsTaFmmnrqMZSR6d>

## Next up, in order

1. **HTTPS on the sync server.** The blocker for everything else on the phone; see
   below. **Done 2026-12-09**: the home server's existing reverse proxy, with its
   single-sign-on login in front, so the phone can sync from the gym.
2. **Open the app on the iPhone in Safari**, served by the sync server, and check that
   sync works against the LAN server.
3. **Add to Home Screen** and confirm it launches full screen.
4. **Offline on the iPhone.** Turn off Wi-Fi and mobile data, launch from the home
   screen, log a set, then reconnect at home and confirm it pushes. This is the gym
   case: the gym is not on the home LAN, so the phone works offline there and syncs on
   return.
5. **Enter real training maxes.** Still the only thing blocking actual use.

### Why HTTPS comes first

Service workers only run in a secure context. Over plain `http://<lan-address>:8788`,
Safari will load the app and Add to Home Screen will still work, but **no service
worker registers**. That means no offline app shell: open it at the gym with no route
to the home server and it does not load at all. IndexedDB and the outbox work over
HTTP, but they are no use if the page can't open.

The page and the API also have to share an origin, or at least both be HTTPS: an
HTTPS page cannot call an `http://` API (mixed content). So the phone should load the
PWA **from the sync server itself**, not from a separate static host.

Options, all keeping the app off the public internet:

| Option | How | Trade-offs |
| --- | --- | --- |
| **Existing reverse proxy** *(preferred)* | Route a hostname on a domain you own through the home server's existing Traefik, with a certificate from a DNS challenge. The hostname resolves only on the LAN (local DNS, or a DNS-only record to a private address, never proxied through a CDN), and Traefik allows LAN source addresses only | A real certificate, nothing to install on the phone, renewal handled by the proxy. Phone syncs only at home. A wildcard certificate keeps the app's hostname out of public Certificate Transparency logs. The domain and proxy config live in the private deployment repo |
| **Local CA** | Make a private CA on the server, issue a cert for the server's LAN address, install the CA profile on the iPhone and turn on full trust for it (Settings → General → About → Certificate Trust Settings) | Stays strictly LAN-only, no new accounts. Cert renewal is manual. Apple requires a SAN, `serverAuth` EKU and at most 825 days of validity. Phone only syncs at home, which the outbox already handles |
| **Tailscale** | Tailscale on the server and the phone; `tailscale serve` gives a real HTTPS certificate | Sync works from anywhere, including the gym, and no profile to install. Adds an account and an app. The `*.ts.net` name lands in public Certificate Transparency logs. Changes the LAN-only assumption, so it needs a conscious decision |

The server could terminate TLS itself (`node:https`, still no npm packages) or sit
behind a reverse proxy in the private deployment. Either way, the certificate and key
live in the private deployment repo, never here.

---

## Decisions locked in

| Decision | Choice | Why |
| --- | --- | --- |
| Program | SBS Hypertrophy Template, 3× | Matches the Mon/Wed/Fri plan; chest covered by bench + incline + DB bench |
| Distribution (now) | PWA from the sync server, installed to the home screen | Free and works today. Native route parked until a paid developer account |
| Distribution (later) | Native app via TestFlight | Needs the $99 Apple Developer account; unlocks native Bluetooth and HealthKit |
| Users | Single user, no accounts | Nothing to authenticate |
| Network | No auth in the app; reached from outside only through the home server's reverse proxy with SSO forward-auth in front | Syncing from the gym needs outside access, and the app itself has no login. The proxy's login gate is the only way in from outside |
| Server stack | Node 24 + built-in `node:sqlite`, no npm deps | Verified working; one file, one SQLite database, nothing to rot |
| Design | MacroFactor as reference, **dark only** | Same Stronger By Science people; no light mode is ever used, so none gets built |
| Code source of truth | The PWA | The native app, when it resumes, wraps it; `SBS-PWA/` stays independently deployable |
| Data source of truth | The server | The phone is where writes *originate*, but the server holds the durable, backed-up copy |
| Repository | Public GitHub | Free macOS CI minutes; nothing sensitive in the source. Whitelist `.gitignore` keeps the SBS spreadsheets and all personal data out |

---

## What a PWA on iOS Safari can't do

Dropped from the current plan. These come back only with the native app.

| Feature | Why not | Where it goes |
| --- | --- | --- |
| Polar H10 in Safari | Safari has **no Web Bluetooth**, including home-screen PWAs | Native app later. Bluefy is an optional experiment meanwhile (below) |
| AirPods Pro 3 heart rate | Readings go to HealthKit, which has no web API | Native app only (parked Track 4) |
| Apple Watch live heart rate | Native watchOS companion only | Out of scope |
| Rest-timer alerts with the app in the background or the phone locked | Safari suspends backgrounded pages; Web Push would need an internet-facing push service | The timer runs off timestamps, so it is correct when you come back to it. Keeping the screen awake with the Wake Lock API is worth trying instead |
| Heart-rate-driven rest | Depends on the strap | Fixed rest targets on the phone for now |

The Bluetooth and HR-recovery code in `hrm.js` **stays**. It works in desktop Chrome and
in Bluefy, and the native app will reuse its parsing and rest logic.

### Optional later: Bluefy

[Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055) is an iOS
browser that implements Web Bluetooth, so the same URL could drive rest from the H10.
**Not a current goal.** Worth an evening once the Safari PWA is in daily use. Things to
check when it happens: whether Bluefy runs service workers and keeps its storage, how it
handles a locally trusted certificate, and that its storage is separate from Safari's
(the sync server makes that a non-issue).

---

## Track 1 — Sync server  ✓ done, deployed

Removes browser storage as the system of record. Browser storage stays, but only as an
offline cache; the SQLite file on the server becomes the thing that matters.

- [x] Single-file Node server: static hosting for the web app + a small JSON API
- [x] SQLite schema: one `config` document, one document per session, each with `updatedAt`
- [x] Sync endpoints: pull changed-since, push changed, newest `updatedAt` wins per document
- [x] `docker-compose.yml`, bind-mounted database file
- [x] `VACUUM INTO` backup on startup and daily, keeping 14
- [x] Verified: incremental pull, bad ids, path traversal
- [x] **No data loss:** every replaced copy kept server-side (history + restore), workouts
      merged set by set across devices, saves written at once, unsent changes warned
      about after an hour and reset refused while any exist. `tests/data-loss.js` in CI
- [x] **Client sync layer** — IndexedDB cache plus an outbox that drains when reachable
- [x] Split the single `localStorage` blob into `config` + per-session documents
- [x] Offline behaviour verified: a session logged with no connectivity queues and
      pushes on reconnect
- [x] Cross-device verified: wiping a device and reloading pulls everything back,
      including the derived training-max chain
- [x] One-time import of the old `localStorage` blob, which is left in place as a fallback
- [x] Sync status in the UI: a pill in the header, server address and state in Settings
- [x] JSON export and restore
- [x] Offline caching verified in headless Chromium against the sync server. Also fixed
      the service worker caching `/api/*`, which could make a dead server look reachable
- [x] Deployed on the always-on home server from a private homelab compose file that
      builds from a plain checkout of this repo (see README, *What is deliberately not here*)
- [x] CI: syntax check, engine self-test and a sync-server smoke test on every push
- [x] HTTPS, so the service worker runs on the iPhone (see *Why HTTPS comes first*)
- [ ] Offline caching verified on the iPhone itself

**Conflict handling.** Workouts merge set by set: each push names the revision it was
edited from, and if the server moved on the two copies are merged, the later edit of each
set winning. Config is newest-push-wins. Either way the replaced copy is kept and can be
restored from the workout's "Earlier versions". See server/README.md, *How sync works*.

**Why not CouchDB/PouchDB.** It would hand us conflict resolution for free, at the cost of
a much larger dependency and a server component neither of us will want to debug. The
merge above covers what a training log needs.

---

## Track 2 — PWA on the iPhone  ← active

- [x] HTTPS on the sync server, via the existing reverse proxy behind SSO
- [x] When the SSO session expires, show "Sign in" instead of "Sync failed"; the sign-in link bypasses the service worker so the login gate can renew the session (sets queue safely meanwhile)
- [x] Load the PWA from the server in Safari; sync verified on the phone
- [ ] Add to Home Screen; standalone launch, status bar and icon look right in dark
- [x] Offline launch and logging verified on the phone, then a clean push on reconnect (2026-12-09)
- [x] Hide or explain the heart-rate button when `navigator.bluetooth` is missing, so
      Safari doesn't offer something it can't do (the top-bar button is hidden; Settings explains)
- [ ] Keep the screen awake during a rest (Wake Lock API, re-taken when the app comes back
      to the front): built, still to be checked in standalone on the phone
- [ ] Check storage survives: iOS can evict website data for sites not opened in a
      while. The server copy makes this recoverable, but it should be known
- [ ] Real training maxes entered

---

## Track 3 — MacroFactor-style redesign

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

## Parked — native iPhone app

**Status: paused 2026-12-09, resumable.** Nothing here was deleted. Resume once there is
a paid Apple Developer account.

**Why it stopped.** Free sideloading through AltServer on the home server got as far as
pairing the phone over Wi-Fi, but the Apple sign-in step never succeeded: the local
anisette server could not provision, and a public anisette server reached Apple but the
sign-in was refused. With no working free route, there is no way to install the IPA.

**How it resumes.** With a paid account, switch distribution to **TestFlight** (or
direct development installs). Only the signing step changes: the Capacitor project and
the CI build already exist. Signing must still keep certificates and profiles out of
this public repo and its logs, so that step needs designing (encrypted secrets, or
signing outside CI).

What exists and is kept:

- [x] `SBS-App/` — Capacitor project wrapping `SBS-PWA/`, web assets copied by a sync script
- [x] `.github/workflows/ios.yml` — macOS runner, `cap add ios`, `xcodebuild` → unsigned
      IPA artifact. Last run green. **Now manual-only** (Actions → ios → *Run workflow*)
      so a parked build doesn't run on every push
- [x] AltServer + anisette in Docker on the home server, phone paired. Superseded by
      TestFlight once resumed, and can be torn down then

Still to do when it resumes:

- [ ] Signing and TestFlight upload
- [ ] Install on the phone and check sync against the LAN server
- [ ] Transport shim in `hrm.js`: native BLE in the app, Web Bluetooth in a browser
      (the GATT parsing, RMSSD and rest logic are already transport-independent)
- [ ] `@capacitor-community/bluetooth-le` for the Polar H10
- [ ] Background-safe rest timer and audio under iOS lifecycle rules

Versions last confirmed 2026-12-08: Capacitor 9.1.1 (needs Node 24, Xcode 27; CI uses the
`xcode-27` runner), `@capacitor-community/bluetooth-le` 8.4.0. Re-check before resuming.

### Parked — Track 4, AirPods Pro 3 heart rate

Needs the native app. HealthKit has no web API, so this is the only way to get AirPods HR.

- [ ] HealthKit plugin reading live workout heart rate
- [ ] Feed it into the same `hr` object the strap feeds, so the rest engine stays unaware
- [ ] Source priority when both strap and AirPods are live
- [ ] Workout session handling so iOS keeps delivering samples in the background

Apple Watch live HR additionally needs a watchOS companion target. Out of scope unless
you want it.

---

## Open questions

1. ~~HTTPS route~~ Decided 2026-12-09: the existing reverse proxy with SSO forward-auth in
   front, reachable from outside. A temporary LAN-only plain-HTTP port stays until the
   phone is confirmed working.
2. **Training maxes.** Still unset. The app needs real numbers before week 1, and SBS
   advises estimating low.

---

## Who does what

**Me:** sync server, client sync layer, redesign, HTTPS setup files, and the native app
work once it resumes.

**You:** anything needing `sudo` or Docker on the server, trusting the certificate on
the phone, and testing on the iPhone. Claude can reach the server through Remote
Control, but its sandbox there has no `sudo` and no Docker socket, so it writes files and
diagnoses from logs while you run the commands. It has no iPhone and no macOS.

**Can't be verified from here:** anything on the real phone — Safari's service worker,
home-screen behaviour, storage eviction, certificate trust. Expect a round or two of
fixing on those.
