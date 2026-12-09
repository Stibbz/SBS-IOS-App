# SBS-App — the iPhone app

> **Parked (2026-12-09).** The PWA in Safari is the current route. Free sideloading
> failed at the Apple sign-in step, so this app has never been installed. It is kept
> intact to resume with a paid Apple Developer account via TestFlight; see
> [ROADMAP.md](../ROADMAP.md), *Parked — native iPhone app*.

A [Capacitor](https://capacitorjs.com/) wrapper that ships `../SBS-PWA/` as a native iOS
app. It does not fork the web app: every build copies a fresh `SBS-PWA/` into `www/`
and bundles that.

## Getting the app

You don't build it yourself. GitHub Actions does, on a macOS runner. While the app is
parked the build is **manual only**: Actions → ios → *Run workflow*. When it resumes,
restore the `push` and `pull_request` triggers in `.github/workflows/ios.yml`.

1. Open the repository's **Actions** tab, then the latest green **ios** run.
2. Download the **SBS-unsigned-ipa-N** artifact (a zip containing `SBS-unsigned.ipa`).
3. Sideload it with AltServer/AltStore, which re-signs it with your own Apple ID.

The IPA is **unsigned**. That is deliberate: signing needs an Apple ID, certificates and
provisioning profiles, and none of those go anywhere near a public repository or its
public CI logs. The sideloading tool signs it at install time instead.

## First run on the phone

- Settings → sync server: enter the server's LAN address, for example
  `http://192.0.2.10:8788` (a placeholder; use your own). There is no default in the
  native app, because the app is served from `capacitor://localhost` rather than from
  the server.
- iOS asks for **Local Network** permission the first time the app reaches the server.
  Allow it, or sync can't connect.

## What the build changes on top of Capacitor's template

`ios/` is generated on the runner by `npx cap add ios` and is **never committed**.
`scripts/configure-ios.sh` then applies:

| Setting | Why |
| --- | --- |
| Dark interface style | Dark only, as everywhere else |
| Portrait only | Matches the web manifest |
| Local Network usage text | Required to reach the LAN sync server |
| ATS allows plain HTTP | The sync server is LAN-only HTTP, usually reached by IP |
| App icon from `icon-maskable.png` | Replaces Capacitor's logo |

The service worker is copied but inert: `app.js` only registers it on `http(s)` origins.
In the native app everything is bundled locally, so offline works without it.

## Building on a Mac

Needs Node 24+ and Xcode 27+.

```sh
cd SBS-App
npm ci
npm run copy-web
npx cap add ios
./scripts/configure-ios.sh
npx cap sync ios
npx cap open ios
```

After changing the web app: `npm run sync`.

## Not here yet

- **Native Bluetooth.** `hrm.js` still uses Web Bluetooth, which WKWebView doesn't have,
  so the Polar H10 does not connect in the app yet. That is the next step: a transport
  shim using `@capacitor-community/bluetooth-le`.
- **Never run on a real phone from here.** The build is verified on CI; the install and
  first run are verified on the phone, by its owner.
