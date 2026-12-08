# Sync server

One file, no dependencies. Serves the PWA and holds the training log in SQLite so the
phone and the desktop see the same data.

```
docker compose up -d
```

Then open `http://<server-ip>:8788` on either device.

## LAN only

**There is no authentication.** Anyone who can reach the port can read and overwrite
everything. That is a deliberate trade for a single-user app on a private network — do
not port-forward it, and do not put it behind a public hostname.

## How sync works

Two document kinds: `config`, and one `session:<week>-<day>` per training session. Each
carries a client-supplied `updatedAt`.

**Per-document last-write-wins.** A push only lands if its `updatedAt` is newer than the
copy held; anything older comes back in `rejected` along with the server's version, so
the client can reconcile instead of silently losing an edit.

Per-document rather than whole-file matters: whole-file sync would let a session logged
on the phone overwrite an unrelated edit made on the desktop. Safe here because a given
session is only ever edited on one device at a time.

A monotonic `rev` counter lets clients pull only what changed since they last looked.

## API

| Endpoint | Does |
| --- | --- |
| `GET /api/health` | `{ ok, rev, docs }` |
| `GET /api/pull?since=<rev>` | Documents changed after `rev` |
| `POST /api/push` | `{ docs: [{id, body, updatedAt}] }` → `{ rev, applied, rejected }` |
| `POST /api/backup` | Force a backup now |

Everything else is served as a static file from `SBS-PWA/`.

## Data and backups

The database lives at `/data/sbs.db` in the container, bind-mounted to `server/data/`.
**This is the system of record — back that directory up.**

`VACUUM INTO` writes a consistent copy to `server/data/backups/` on startup and every 24
hours, keeping the last 14. That protects against corruption, not against losing the
disk, so copy it somewhere else too.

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
