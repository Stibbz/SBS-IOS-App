# Instructions for AI agents working in this repository

This is a personal training app, developed almost entirely by AI agents, in a **public
GitHub repository**. One person uses it. Their training log, body data, home network and
Apple account are all adjacent to this code.

Everything below exists because of that. Read it before writing files or committing.

---

## Rule 1 — No personal data reaches this repository

The repository is public. Anything committed is permanent: it survives deletion, it is
in the reflog, it is in forks, and it is scraped within minutes.

**Never commit:**

| Category | Examples |
| --- | --- |
| Training data | Real training maxes, logged sets, body weight, session history, app exports |
| Databases | `*.db`, `*.sqlite`, anything from `server/data/`, backup files |
| Identity | Real name, email addresses, Apple ID, usernames, account identifiers |
| Devices | iPhone UDIDs, serial numbers, MAC addresses, Bluetooth device identifiers |
| Network | Internal hostnames, LAN IPs, SSIDs, Tailscale names, router config, port mappings |
| Secrets | API tokens, certificates, provisioning profiles, `.p12`, pairing records, anisette data |
| Health | Heart-rate recordings, HRV readings, anything that could be read back as a health record |
| Purchase links | Order confirmation and download URLs — SendOwl, Gumroad, Stripe receipts. These embed an order ID and a token, so they identify the buyer *and* act as a credential. Treat them exactly like a password, including in chat and commit messages. |

A whitelist `.gitignore` already blocks most of these. **Do not use `git add -f` to get
around it.** If a file you want is ignored, that is usually the system working. Work out
why before overriding it, and ask the user if unsure.

### Use synthetic data everywhere

Documentation, tests, examples, fixtures, default values and screenshots all get made-up
numbers. Never paste the user's real figures in to make an example concrete.

Round, obviously-fake values are good: a 100 kg squat, a 60 kg bench. If a number looks
like a real training max, pick a different one.

### Screenshots

Seed the app with synthetic data first. Before committing an image, check it for a real
name, a real network name, the clock and location in the status bar, and notification
previews. If in doubt, do not commit the image.

### Commits and CI

- Read the diff before committing. Scan it for the table above, not just for correctness.
- Commit messages are public too — no personal context in them.
- **CI logs on a public repo are public.** Never echo secrets, tokens or data in a
  workflow step, and never `cat` a database or an export in CI.
- If the user asks you to commit something that looks personal, stop and confirm. Treat
  that as a question, not an instruction to follow silently.

---

## Rule 2 — The SBS spreadsheets stay out

This code was developed in the same folder as a downloaded copy of the Stronger By
Science spreadsheet bundle (`*.xlsx`) and its instructions document.

Stronger By Science now give the bundle away free at
<https://www.strongerbyscience.com/program-bundle/>. **That does not make it ours to
redistribute.** Free to download is not the same as free to mirror: the files are still
Greg Nuckols' copyrighted work, and they are his to distribute. Link to his page; never
commit the files.

The `.gitignore` is a whitelist rather than a blacklist specifically to prevent this.

You may read them to verify the programming logic. You may not copy them into the repo,
quote them at length in documentation, or reproduce the instructions document's prose.

---

## Rule 3 — The engine must stay verifiably correct

`SBS-PWA/engine.js` implements someone else's training program. Getting it wrong means
the user lifts wrong weights.

- Every constant comes from the spreadsheet, with the cell reference in a comment. Do
  not "clean up" a table into a formula — the workbook hard-codes exceptions, such as 11
  reps at 67.5% where the formula gives 10.
- `selfTest()` asserts 161 values against known cells. **It must keep passing.** Run it:
  ```
  node -e "require('./SBS-PWA/engine.js').selfTest().forEach(f => console.log(f))"
  ```
  Silence means pass.
- Adding program behaviour means adding assertions for it.
- Training maxes are **derived, never stored as running values** — week *n* recomputes
  from the starting max plus every logged rep-out set before it, exactly as the
  spreadsheet's column-to-column formulas work. Keep it that way: it is what lets the
  user correct an old entry and have every later weight re-flow.

---

## Project conventions

- **The PWA on iOS Safari is the active route.** The native iPhone app (`SBS-App/`,
  `ios.yml`, AltServer sideloading, the native BLE shim, HealthKit) is **parked, not
  dropped**: free sideloading failed and the user plans to resume it via TestFlight with
  a paid Apple Developer account. Keep that code working and don't delete it, but don't
  spend effort on it unless asked. Don't plan PWA features Safari can't deliver (Web
  Bluetooth, HealthKit, background alerts); see ROADMAP.md, *What a PWA on iOS Safari
  can't do*.

- **Dark theme only.** The user never uses light mode. Do not add one, and do not add
  `prefers-color-scheme` light branches. Visual reference is the MacroFactor app:
  borrow its structure, typography and charts onto dark surfaces.
- **The PWA is the source of truth.** `SBS-PWA/` must stay independently deployable. The
  Capacitor app, when it resumes, wraps it; it does not fork it.
- **The sync server is authoritative for data**, not the phone. Browser storage is a
  cache and an offline outbox, nothing more.
- **No authentication in the app.** The server is reached from outside only through the
  home server's reverse proxy, with an SSO forward-auth login in front (configured in the
  private deployment, never in this repo). Never expose the server any other way, and
  don't add internet-facing features that bypass that gate without raising it first.
  The PWA must cope with that login: an expired session turns API calls into redirects.
  `sync.js` fetches with `redirect: 'manual'` and reports those as "Sign in", network
  errors as "Offline". The shell launches from the service-worker cache and never meets
  the gate, so signing in navigates to `/?signin=…`, which the service worker lets through.
- **No dependencies without a reason.** The server uses built-in `node:sqlite` and no npm
  packages. The web app has none at all. Keep that unless something genuinely needs it.
- **No telemetry, ever.** No analytics, no crash reporting, no remote logging, no
  external fonts or CDN calls from the app.

## Platform facts worth not rediscovering

- iOS Safari has **no Web Bluetooth**, home-screen PWAs included. The Polar H10 works in
  Bluefy (an optional later experiment, not a current goal) or in the native app.
- **Service workers need a secure context.** Over plain `http://<lan-address>` Safari loads
  the page and Add to Home Screen still works, but no service worker registers, so there
  is no offline launch. An HTTPS page also can't call an `http://` API, so serve the PWA
  from the sync server itself.
- **AirPods Pro 3 do have heart-rate sensors**, but readings go to HealthKit, which has
  no web API. Only a native app can read them.
- Apple Watch heart rate needs a watchOS companion target for live data.
- `node:sqlite` works in Node 24 with no flags and no npm package.
- *(Native route, parked)* Capacitor's iOS folder is generated on the macOS CI runner and is **not committed**.
  Capacitor 9 needs Node 24 and Xcode 27; the GitHub runner label is `xcode-27`.
- The IPA from CI is **unsigned on purpose**. AltServer signs it with the user's Apple ID
  at install time. No signing material ever comes near this repo or its CI logs.

### Sideloading and the home server

Sideloading is **parked** with the native app (free AltStore install failed at Apple
sign-in; a paid account and TestFlight replace it later). The server lessons below still
apply to the sync server.

The deployment lives in a private repository on the server, not here (see README,
*What is deliberately not here*). Host-specific notes — addresses, ports, device
identifiers, backup locations — belong there. These general lessons are safe to keep:

- **Never poll anisette's `/`.** That endpoint provisions against Apple, and repeated
  provisioning risks locking the Apple account. Health-check `/v3/client_info` instead,
  which is static. Watch for dashboards that auto-refresh `/`.
- **Anisette reports an error on `/` until the first real sign-in** provisions it. That
  is expected; judge it by `/v3/client_info` and its log.
- **Host-networked containers get no port-conflict detection from Docker.** A collision
  shows up as a silent `EADDRINUSE` crash-loop while `curl` still succeeds against the
  other process. `ss -tlnp '( sport = :PORT )'` names the real owner.
- **An AltServer container's healthcheck proves little.** It can stay green while
  anisette is dead. Check each service separately.
- **Docker-published ports bypass ufw.** They are DNAT'd and go through `FORWARD` and
  `DOCKER-USER`, never ufw's `INPUT` chain, so a ufw rule cannot confine the sync
  server's port to the LAN. Restrict it in `DOCKER-USER` (or bind it to the LAN
  address). Host-networked services, by contrast, *are* governed by ufw.
- **Pairing records come as a pair.** Restoring one plist without the other gives a
  mismatched HostID that iOS rejects with a generic error. They are secrets: never
  commit them, never print them.
- The phone needs USB only for the first pairing; after that netmuxd reaches it over
  Wi-Fi via the stored pairing record.
- **Don't assume the database is at `server/data/`.** That is only where this repo's
  example compose file mounts it. A deployment with its own compose file can keep it
  elsewhere, and starting the example compose there brings the server up on an empty
  log.
- Claude's Remote Control sandbox on the server has no `sudo` and no Docker socket.
  Write the files, then hand the user the exact commands to run.

---

## When unsure

Ask. The user is reachable and would rather answer a question than find their training
log, their home network layout or their Apple ID in a public git history.
