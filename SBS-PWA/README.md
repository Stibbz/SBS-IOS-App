# SBS Hypertrophy — iPhone PWA

A workout app built on the **SBS Hypertrophy Template** (Stronger By Science, Greg Nuckols).
All programming logic is read out of `../Hypertrophy Template/SBS Hypertrophy Template.xlsx`
rather than reconstructed by hand — see "Fidelity to the spreadsheet" below.

Installs to the iPhone home screen, works offline, logs sets, times rests, and can
use a Polar H10 to decide when you are recovered enough for the next set.

---

## Getting it on your iPhone

The phone loads the app **from the sync server** (`../server/`), which hosts these files
and the sync API on the same origin. That matters twice over:

- **HTTPS is required for offline use.** Service workers only run in a secure context.
  Over plain `http://` the page loads and can be added to the home screen, but it will
  not open with no connection, which is exactly the gym case.
- An HTTPS page can't call an `http://` API, so a separate static host (Netlify, GitHub
  Pages) can't talk to a plain-HTTP LAN server.

Getting HTTPS onto a LAN-only server needs either a locally trusted certificate or
Tailscale. See [ROADMAP.md](../ROADMAP.md), *Why HTTPS comes first*.

### Add to the home screen
Open the server's HTTPS address in Safari → Share → **Add to Home Screen**. It then
launches full screen with no browser chrome, and with the service worker registered it
opens and logs with no signal, then syncs when it can reach the server again.

### Updates
A new version downloads in the background the next time the app opens. When it is
ready, an **Update** button appears in the top bar; tap it to reload into the new
version. It never reloads by itself, so a running rest timer is not lost.

### Design-review demo
`node SBS-PWA/demo/build-artifact.js > demo.html` builds one self-contained page of the
app running on made-up training data, with nothing saved or synced. It is what the
design-review artifact shows.

### Local testing, no phone
```
python -m http.server 8777 --directory SBS-PWA
```
`localhost` counts as a secure context, so the service worker runs there.

---

## The heart-rate strap: read this before you try

**iOS Safari does not implement Web Bluetooth.** There is no way around this from a
web page, and it applies to the home-screen PWA too. Also:

| Device | Can the app read it? |
| --- | --- |
| Polar H10 | **Yes** — in Bluefy or WebBLE on iOS, or Chrome on Android/desktop |
| Apple Watch Series 7 | No. watchOS exposes heart rate to native apps only, never to web pages |
| AirPods Pro 3 | No — but not for the reason you might assume. They *do* have in-ear heart-rate sensors. The readings go to the iPhone and into HealthKit, which has no web API, so no browser can read them. The phone also cannot Web-Bluetooth to itself. They work with the Fitness app and native third-party apps, and sync to gym equipment — just not to a web page. ([Apple](https://support.apple.com/123184)) |

So on the iPhone:

- **Safari, from the home screen** — logging, rest timers, progress, offline, sync. Rest
  uses fixed targets. This is the one in use.
- **[Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055)** (free) — the
  same URL with the H10 connected and rest driven by heart-rate recovery. An optional
  later experiment, not tested yet.

Browser storage is per browser, so Safari and Bluefy keep separate caches. Both sync to
the same server, so that only matters while one of them is offline.

---

## How rest is decided

With no strap, rest is a fixed countdown:

| After | Target |
| --- | --- |
| A rep-out set | 4:00 |
| A main lift normal set | 3:30 |
| An auxiliary set, or a Novice press, row, pull, hinge or squat | 2:40 |
| An accessory set, or any other Novice exercise | 1:30 |

The Rest chip on an exercise sets its own time, or no timer. In a superset the rest comes
after both exercises.

With the H10 connected, the app records your peak heart rate during the set, then
waits until you have dropped most of the way back toward resting:

```
resume when HR <= restingHR + recoverTo x (peakHR - restingHR)
```

`recoverTo` is 0.20 after a rep-out set (80% recovered), 0.25 on main lifts, 0.30 on
auxiliaries and 0.40 on accessories, each with a minimum and a maximum so it never
rushes you or strands you. Heavier work gets a stricter threshold because falling
short on the rep-out set is what drives your training max down.

**These thresholds are the part worth tuning to how you actually train.** They live in
one object, `REST_POLICY` at the top of `hrm.js`. Raise `recoverTo` for shorter rests,
lower it for more complete recovery.

Set your true resting heart rate in Settings — the whole calculation keys off it.

The strap also gives RMSSD (heart-rate variability) from a 60-second still reading, in
the heart icon sheet, as a rough readiness check before you start.

---

## Fidelity to the spreadsheet

| What | Where it came from |
| --- | --- |
| Weekly intensities, 21 weeks | `Quick Setup!C60:W69` |
| Auxiliaries 5 points below mains | `Quick Setup!C64` (`=C60-0.05`) |
| Last-set rep targets | `Quick Setup!C45:W55` |
| Normal-set rep targets | `Quick Setup!C31:W41` (incl. the hard-coded 11 at 67.5%) |
| 4 sets per exercise | `Quick Setup!H6:H15` |
| Training-max response table | `Quick Setup!I6:P15` |
| Single @8 = 90% of 1RM | `Quick Setup!E5:E16` |
| Day templates, 2×–6× | the `2x`–`6x` sheets |
| Deload handling, weeks 7/14/21 | hard-coded in those sheets; no rep out, no TM change |

`engine.js` ships a `selfTest()` that asserts 289 values against known cells of the
workbook — every week-1 working weight on the 3× sheet, the full 21-week intensity
schedule, both rep tables, the adjustment table, and the worked single-@8 example from
the instructions. It runs on every launch and logs to the console only if something
drifts. To run it outside the browser:

```
node -e "require('./engine.js').selfTest().forEach(f=>console.log(f))"
```

### The one deliberate deviation

The workbook takes the final set of every lift **to failure**. The agreed plan is not to
train to failure yet, and to keep the four main lifts at 2+ RIR permanently.

Both are honoured without breaking the autoregulation loop: when a set is capped *n*
reps short of failure, the rep target drops by the same *n*. Hitting the reduced target
is performing exactly to target, so your training max holds steady instead of drifting
down. Week 1 squat at 70% shows `8+ @ 4 RIR` rather than the raw `12+`.

Both caps are switches in Settings → *Proximity to failure*. Turn them off and you get
the workbook's behaviour exactly.

### Weights you change yourself

The workbooks assume you lift what they list. In the app you can change a weight, so three
rules fill that gap. They are the app's, not the spreadsheet's:

- A weight changed on one set carries to the sets after it in that workout.
- **Novice Hypertrophy** goes on from what you lifted when at least two sets, and every set
  done, were heavier (or lighter) than the plan. Mixed weights move nothing, and a set
  lighter than the week's weight does not complete it (`noviceWeek` in `engine.js`).
- A starting weight or max you set mid-cycle counts from that lift's next workout. It is
  stored with its week (`resets` on the lift), so weeks already logged keep their numbers.

An exercise swapped for one day leaves the planned one as if it wasn't trained that week.
One swapped for good starts at its own weight, and the log keeps the old name on old sets.

---

## What is where

| File | Purpose |
| --- | --- |
| `engine.js` | SBS maths. No DOM. Self-testing. |
| `hrm.js` | Web Bluetooth, HR parsing, RMSSD, rest policy |
| `sync.js` | IndexedDB cache, outbox and sync with the server |
| `app.js` | State, rendering, rest timer |
| `gear.js` | Drawings of what each exercise is loaded with: avatars, set rows, Home |
| `week0.js` | The getting-started workout before week 1: stop rule, gauge sets, starting maxes |
| `ux.js`, `ux.css` | Navigation, pinned log button, desktop layout, search, motion |
| `styles.css` | Dark, large-target, one-handed layout |
| `sw.js` | Offline cache. **Bump `CACHE` when you change a file.** |
| `manifest.webmanifest` | Home-screen install |

Training data lives on the sync server, in SQLite. The browser keeps an IndexedDB cache
and an outbox of unsynced changes, so it works offline and pushes later. Without a server
configured, the device is the only copy: export regularly from Settings.

Training maxes are never stored as running values: week *n*'s is recomputed from your
starting max plus every logged rep-out set before it, the same way the spreadsheet's
column-to-column formulas work. Fix a rep you mislogged three weeks ago and every
weight after it re-flows correctly.

---

The programming is Greg Nuckols' work. This is a logger for it, not a replacement.
Stronger By Science give the original spreadsheets away free — go and get them at
[strongerbyscience.com](https://www.strongerbyscience.com/program-bundle/).
