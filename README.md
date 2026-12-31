# SBS Hypertrophy

A workout app built around the **Stronger By Science Hypertrophy Template**. Logs sets,
prescribes weights, autoregulates training maxes, times rests, and can use a Polar H10
chest strap to decide when you have recovered enough for the next set.

---

## Read this before you use any of it

**This is a vibecoded personal project.** Almost all of it was written by an AI agent,
on request, for one person's training. It is published because there is no reason to
hide it, not because it is a product.

Concretely, that means:

- **No support.** Issues and pull requests may be ignored entirely.
- **No stability.** Data formats, APIs and file layout change whenever convenient. There
  is no migration story and no deprecation policy.
- **Thin testing.** The programming maths is covered by 289 assertions checked against the
  original spreadsheet, and that part is solid. Everything around it — sync, UI, the
  Bluetooth layer, the iOS build — has been exercised far less, and some of it has never
  run on real hardware at all.
- **Built for one household.** A few people, their phones, one server, no
  authentication of its own and no internet exposure. Several people can keep separate
  logs (see *People* below), but the app does not stop one of them opening another's.
- **Not medical or coaching advice.** It is a calculator and a logbook. If the numbers
  look wrong, they might be. Use your own judgement about what you lift.

Use it, fork it, strip it for parts. Just know what you picked up.

### It is deliberately not secure for the open internet

There is no login of its own, no authorisation and no rate limiting, because it is
designed to run on a private LAN and nothing else. **Do not port-forward it, do not put
it on a public IP, and do not stick it behind a domain and call it done.** The one
deployment that reaches it from outside does so only through a reverse proxy with a
single-sign-on login in front. Anyone who
can reach it can read and overwrite everything in it.

---

## Get the actual programs — they are free

Stronger By Science give the whole bundle away:
**<https://www.strongerbyscience.com/program-bundle/>**

Six 21-week autoregulated programs plus a program builder. Go and get them. They are
the real work; this is just a logger for one of them.

**The spreadsheets are not in this repository and will not be.** Free to download is not
the same as free to redistribute — they remain Greg Nuckols' copyrighted work, and they
are his to hand out, not mine. Get them from him, at the link above.

The `.gitignore` is a whitelist rather than a blacklist specifically to keep them out,
because this code was developed in the same folder as a downloaded copy.

## Attribution

The programming logic — the intensity waves, rep targets, set counts and the
training-max response table — is **Greg Nuckols' design**, transcribed from the
Hypertrophy Template spreadsheet. None of the programming thinking here is mine or the
AI's. This repo is a logger for someone else's program.

Every constant in `SBS-PWA/engine.js` carries the spreadsheet cell it came from, so you
can check this code against the original rather than taking its word for anything.

If Stronger By Science ever want this taken down, it comes down without argument.

---

## Status

**Current route: the PWA.** The iPhone uses the web app in Safari, installed to the home
screen and synced to a server on the home LAN. A native iPhone app exists but is
**parked** until there is a paid Apple Developer account; see the roadmap.

| Part | State |
| --- | --- |
| SBS engine | Working, 289 assertions passing against the spreadsheet |
| PWA — logging, rest timers, progress | Working, verified in a browser |
| Sync server | Working. Push/pull, incremental sync, per-set merge across devices, version history and restore, path traversal all tested. **Deployed** on the always-on home server |
| Cross-device sync | Working. Verified: data survives wiping a device and comes back from the server |
| Offline logging | Working. Verified: a session logged with no connectivity queues and pushes on reconnect |
| Offline caching (service worker) | Working in desktop Chromium. **Needs HTTPS on the server before it can work on the iPhone** |
| PWA on the iPhone | **Active work.** Not yet installed to the home screen |
| Polar H10 over Web Bluetooth | Written, **never tested on real hardware**. Desktop Chrome or Bluefy only: Safari has no Web Bluetooth |
| iPhone native app | **Parked.** Builds on CI as an unsigned IPA (manual trigger). Free sideloading failed at Apple sign-in; resumes via TestFlight with a paid developer account |
| AirPods Pro 3 heart rate | Parked with the native app. Not built |

See [ROADMAP.md](ROADMAP.md) for what is planned and in what order.

## Layout

| Path | What |
| --- | --- |
| `SBS-PWA/` | The web app. Self-contained, deployable on its own. |
| `SBS-PWA/engine.js` | SBS maths. No DOM, self-testing. |
| `SBS-PWA/hrm.js` | Bluetooth, heart-rate parsing, rest policy. |
| `server/` | Sync server. One file, no dependencies. See [server/README.md](server/README.md). |
| `SBS-App/` | Capacitor wrapper for iOS. **Parked**, kept for later. See [SBS-App/README.md](SBS-App/README.md). |
| `.github/workflows/` | CI: engine self-test and server smoke test on every push; unsigned IPA build on macOS, manual only while parked. |
| `CLAUDE.md` | Rules for AI agents working in here. |

### What is deliberately not here

The real deployment — the compose files that run the sync server and AltServer on the
home server, their data paths, the phone's pairing record and every host-specific note —
lives in a **separate private repository** on that server, which clones this one as a
plain checkout. It holds LAN addresses, device identifiers and port assignments, so none
of it can come in here. `docker-compose.yml` in this repo is a generic example, not
the one in production.

## Running the web app

Any static host works. Locally:

```powershell
python -m http.server 8777 --directory SBS-PWA
```

Then check the engine still agrees with the spreadsheet:

```powershell
node -e "require('./SBS-PWA/engine.js').selfTest().forEach(f => console.log(f))"
```

Silence means all 289 assertions passed.

For a UI check on synthetic data (needs Playwright with Chromium; CI does not run it):

```powershell
node SBS-PWA/demo/build-artifact.js > demo.html
node tests/ui-smoke.js demo.html
node tests/ui-interactions.js demo.html
node tests/ui-novice.js demo.html
```

For the iPhone, see [SBS-PWA/README.md](SBS-PWA/README.md). In short: load it from the
sync server over HTTPS, add it to the home screen, and expect no heart-rate strap in
Safari, which has no Web Bluetooth.

## People

Each person has their own training maxes, program and log, stored under their own user
on the server and in their own browser database on each device. Two ways to decide who
is who:

- **Profiles (default).** Settings → People → *Add a person*. Anyone using the app can
  switch person from the chip in the top bar. Fine for a household; it is a convenience,
  not a lock.
- **From your login proxy.** If a single-sign-on proxy sits in front of the server and
  passes the signed-in user name in a header, set `USER_HEADER` to that header's name
  and each login gets its own log. Set `OWNER_USER` to the login whose log already exists,
  so it keeps it. Only do this when the proxy is the *only* way to reach the server: the
  server believes the header.

  With Authentik forward-auth the header is `X-authentik-username`. The Traefik
  middleware must list it under `authResponseHeaders`, which also overwrites any copy a
  client sends. Keep any route that skips the login (for the manifest and icons, say)
  limited to those paths so it can never reach `/api/`. People switch by signing in as
  someone else; a shared device opens whichever log belongs to the current login.

A database from before people existed is migrated on first start: its log becomes the
default person's, and the old table is kept, renamed, as a fallback. In profile mode a device
that last synced as one person refuses to push into another person's log.

## Your data

A SQLite file on the sync server, on your own LAN, is the system of record. Browser
storage on each device is a cache and an offline outbox. Nothing goes anywhere else:
no telemetry, no analytics, no network calls to anything but your own server.

---

## Licence

MIT for the code in this repository. **This does not extend to the SBS programming it
implements**, which belongs to Stronger By Science.
