# Sync server

One file, no dependencies. Serves the PWA and holds the training log in SQLite so the
phone and the desktop see the same data.

```
docker compose up -d
```

Then open `http://<server-ip>:8788` on either device.

## No login of its own

**The server does not authenticate anyone.** Whoever can reach the port can read and
overwrite everything, so never port-forward it. To use it away from home, put it behind a
reverse proxy that asks for a login first, and set `USER_HEADER` (the header in which that
proxy names the user) and `OWNER_USER` so each login gets its own log.

## How sync works

Two document kinds: `config`, and one `session:<week>-<day>` per training session (later
cycles use `session:c<n>:<week>-<day>`). Each carries a client-supplied `updatedAt`, and
the server gives every write a `rev`.

**Nothing a device logged is ever thrown away.**

- **Every replaced copy is kept.** Before a document is overwritten, the copy it replaces
  goes into `doc_history` (the last 200 per document). Quick saves from the same device
  within ten minutes share one entry; a copy from another device is always kept.
  `GET /api/history` lists them and `POST /api/restore` puts one back, keeping the copy it
  replaces, so a restore can be undone.
- **Workouts merge set by set.** A push names the `baseRev` it was edited from. If the
  server has moved on since (another device saved, or this one was offline), a workout is
  merged instead of replaced: each set keeps whichever side changed it last (`m`, stamped
  by the client), accessories match by name, and a finished workout stays finished. The
  merged copy comes back in `merged` so the device adopts it. Nothing is rejected.
- **A reset workout stays reset.** Resetting empties the document and marks it `resetAt`
  rather than deleting it. In a merge, whatever the other copy held up to that moment is
  dropped and anything logged after it is kept. The emptied copy is always in history.
- **Config is newest-push-wins**, with the replaced copy in history.

The one cost of merging: a set cleared on one device while the other device still had it
can come back after a conflict. Logged data is never lost; at worst a set needs clearing
twice.

**A device that has never synced pulls before it pushes.** Until that first pull is in, it
shows "Loading your log" (or "Sign in") rather than setup, and any settings made without
the server give way to the ones found there. Blank settings can't replace real ones.

A monotonic `rev` counter lets clients pull only what changed since they last looked.

`node tests/data-loss.js` tries to lose a set every way the plan lists (two devices,
offline, stale copy, restore, backup) and runs in CI.
`tests/data-loss-browser.js` does the same with the real app in two browsers, including a
browser killed straight after a tap (needs Playwright; not run in CI).

## API

| Endpoint | Does |
| --- | --- |
| `GET /api/health` | `{ ok, rev, docs }` |
| `GET /api/pull?since=<rev>` | Documents changed after `rev`; for the owner also `backup: { at, failed }` |
| `POST /api/push` | `{ device, docs: [{id, body, updatedAt, baseRev}] }` → `{ rev, applied: [{id, rev}], merged: [{id, body, updatedAt, rev}], rejected }` (rejected only for bad ids) |
| `GET /api/history?id=<doc>` | `{ current, versions: [{rev, updatedAt, device, replacedAt, sets, finished}] }` |
| `POST /api/restore` | `{ id, rev, device }` → the old copy becomes current; the replaced one is kept |
| `POST /api/backup` | Force a backup now (owner only) |

Everything else is served as a static file from `SBS-PWA/`.

## Data and backups

The database lives at `/data/sbs.db` in the container, bind-mounted to `server/data/`.
**This is the system of record — back that directory up.**

`VACUUM INTO` writes a consistent copy to `server/data/backups/` on startup and every 24
hours, keeping the last 14. That protects against corruption, not against losing the
disk, so copy `backups/` to another machine too (a nightly `rsync` or your existing backup
tool). Copy the `backups/` files, not the live `sbs.db`, which may be mid-write.

A failed backup leaves the previous one in place and is tried again within the hour. The
owner sees a warning on Home when a backup failed or the last good one is over two days old.

WAL mode is on, so an ungraceful container kill does not corrupt the database.

## Configuration

| Variable | Default |
| --- | --- |
| `PORT` | `8788` |
| `DATA_DIR` | `/data` in the container, `server/data` otherwise |
| `WEB_DIR` | `/app/SBS-PWA` in the container, `../SBS-PWA` otherwise |

## Running without Docker

```powershell
node server/server.js
```

Needs Node 24 or newer for the built-in `node:sqlite`.
