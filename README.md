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
- **Thin testing.** The programming maths is covered by 48 assertions checked against the
  original spreadsheet, and that part is solid. Everything around it — sync, UI, the
  Bluetooth layer, the iOS build — has been exercised far less, and some of it has never
  run on real hardware at all.
- **Built for exactly one setup.** One user, one phone, one LAN, no authentication, no
  multi-user support, no internet exposure. There is no login because there is nobody
  else to log in.
- **Not medical or coaching advice.** It is a calculator and a logbook. If the numbers
  look wrong, they might be. Use your own judgement about what you lift.

Use it, fork it, strip it for parts. Just know what you picked up.

### It is deliberately not secure for the open internet

There is no authentication, no authorisation and no rate limiting, because it is
designed to run on a private LAN and nothing else. **Do not port-forward it, do not put
it on a public IP, and do not stick it behind a domain and call it done.** Anyone who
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

| Part | State |
| --- | --- |
| SBS engine | Working, 48 assertions passing against the spreadsheet |
| PWA — logging, rest timers, progress | Working, verified in a browser |
| Polar H10 over Web Bluetooth | Written, **never tested on real hardware** |
| Sync server | Working. Push/pull, incremental sync, stale-write rejection, path traversal all tested |
| Cross-device sync | Working. Verified: data survives wiping a device and comes back from the server |
| Offline logging | Working. Verified: a session logged with no connectivity queues and pushes on reconnect |
| Offline caching (service worker) | Working in desktop Chromium. **Not yet tested on the iPhone** |
| iPhone native app | Builds on CI as an unsigned IPA. **Never installed on a real phone yet.** No Bluetooth in the app yet |
| AirPods Pro 3 heart rate | Not built yet |

See [ROADMAP.md](ROADMAP.md) for what is planned and in what order.

## Layout

| Path | What |
| --- | --- |
| `SBS-PWA/` | The web app. Self-contained, deployable on its own. |
| `SBS-PWA/engine.js` | SBS maths. No DOM, self-testing. |
| `SBS-PWA/hrm.js` | Bluetooth, heart-rate parsing, rest policy. |
| `server/` | Sync server. One file, no dependencies. See [server/README.md](server/README.md). |
| `SBS-App/` | Capacitor wrapper for iOS. See [SBS-App/README.md](SBS-App/README.md). |
| `CLAUDE.md` | Rules for AI agents working in here. |

## Running the web app

Any static host works. Locally:

```powershell
python -m http.server 8777 --directory SBS-PWA
```

Then check the engine still agrees with the spreadsheet:

```powershell
node -e "require('./SBS-PWA/engine.js').selfTest().forEach(f => console.log(f))"
```

Silence means all 48 assertions passed.

For the iPhone, see [SBS-PWA/README.md](SBS-PWA/README.md) — including the part about
iOS Safari having no Web Bluetooth, and what to do about it.

## Your data

Right now everything lives in browser storage on the device you used, and goes nowhere
else. There is no telemetry, no analytics and no network calls to anything.

Once the sync server lands, a SQLite file on your own machine becomes the system of
record. It still goes nowhere else.

---

## Licence

MIT for the code in this repository. **This does not extend to the SBS programming it
implements**, which belongs to Stronger By Science.
