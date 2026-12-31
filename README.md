# Boom Arena — Authoritative Game Server (Prompt 05)

Real-time multiplayer backend for Boom Arena: accounts, quick-match
matchmaking, private rooms, authoritative 2–4 player matches
(Deathmatch + Last Man Standing), match-result persistence and the
global leaderboard. Node.js ≥ 20, WebSocket transport (`ws`), one
long-lived process. PostgreSQL via `DATABASE_URL` (Neon recommended)
or a local JSON file store for development only.

> **Status:** implemented and tested locally (see
> `../docs/TEST_REPORT.md`). **Not deployed** — no hosting account or
> credentials were available in the build environment. The steps
> below deploy it for real; until you run them, the Android app's
> online mode points at a server you must control (the lobby has a
> "Server URL" field, saved on-device; default is the
> author's Faable deployment (`wss://boomzone-c89cq.faable.link/ws`
> as of this build; change it in the lobby field anytime)).

---

## Architecture

```
Android app (Godot)            server (this folder)            database
┌──────────────────┐  WS/JSON  ┌─────────────────────┐  DATABASE_URL  ┌────────────┐
│ NetClient        │◄─────────►│ server.js (HTTP+WS) │──────────────► │ PostgreSQL │
│ OnlineLobby      │  intents  │  ├ rooms.js (lobby, │                │ (Neon) or  │
│ OnlineMatch view │  only     │  │   queue, routing)│                │ JSON file  │
│ (renders server  │◄─────────►│  ├ game.js (author- │                │ (dev only) │
│  snapshots/events)│ snapshots│  │   itative sim)   │                └────────────┘
└──────────────────┘           │  ├ auth.js (scrypt)  │
                               │  └ store.js (Pg/JSON)│
                               └─────────────────────┘
```

**Authoritative rule:** clients send only *intents* (movement
direction, "place bomb"). The server owns positions, bomb timing,
explosion geometry, damage, deaths, power-up drops and every match
result. A modified client cannot teleport, exceed bomb capacity,
fake a kill, or forge stats. Results are computed server-side from
the server's own simulation and written to the store by the server.

**Simulation:** fixed 30 Hz tick, 15 Hz snapshots (compact JSON).
Movement/collision mirror the Godot client (48px tiles, 14px
half-extent, walk-off-your-own-bomb rule). Modes online:
`dm` (Deathmatch: elimination target or timer, respawns) and `lms`
(Last Man Standing: one life, last player wins). CTF/Domination are
**local-vs-bots only** (Prompt 04) and are not offered online.

**Matchmaking:** quick match queues per mode; a match starts at
2–4 **real** players (brief grace window for a fuller lobby — never
padded with bots/fakes). Private rooms: host creates, friends join
with the 6-letter code, host (or auto-start at 4) starts.

**Reconnection:** a dropped player keeps their seat for 45 s; on
reconnect + token auth they `resume` and receive a fresh
`match_start` + snapshot. After the grace window the seat is
forfeited (counts as a death/loss; may end the match). Results are
written exactly once per finished match.

**Anti-abuse basics:** per-connection message rate limit, auth
attempt throttling, scrypt password hashing (never plaintext),
session tokens stored as SHA-256 hashes server-side, input
validated/clamped server-side, credentials only in env vars.

---

## Run locally (development)

```bash
cd server
npm install
PORT=8080 node server.js          # JSON store at ./data/store.json
# or: STORE_PATH=/tmp/ba.json PORT=8099 QUICK_GRACE_MS=1500 node server.js
curl localhost:8080/health         # {"status":"ok",...}
```

Point the app at it from the lobby's **Server URL** field
(e.g. `ws://192.168.1.50:8080/ws` on your LAN), or change the
default in `scripts/core/save_manager.gd` (`server_url`) /
`SERVER_URL` in `scripts/net/online_lobby.gd` before exporting.

On free-tier hosts, plain `ws://` works through the platform proxy;
for public internet play prefer the platform's HTTPS/WSS URL
(`wss://…`) — the Godot client supports both.

---

## Deploy on Faable (recommended path from the brief)

Faable Deploy runs long-lived Node processes from a repo/`package.json`
start script and supports WebSocket upgrades. Verified facts
(Dec 2026): apps bind the platform-provided `PORT`; secrets are set
via dashboard/CLI (`faable deploy secrets set KEY=value`); **apps
scale to zero when idle — 30 min on Free, 2 h on Hobby/Pro** — an
inbound-player WebSocket keeps a room's process busy while anyone
is connected, but an idle server sleeps and the first connection
after sleep pays a cold-start delay. A paid background worker never
sleeps. For casual play with friends this is acceptable; for a
public always-on lobby, use a paid tier or another always-on host.

Steps:

1. Create the Neon database (below) and copy its **pooled**
   connection string.
2. Push this repo (including `server/`) to GitHub.
3. On Faable: new app → connect repo → set root/working directory to
   `server/` if prompted (it has `package.json` with
   `"start": "node server.js"`, or use the included `Dockerfile`).
4. Set env vars: `DATABASE_URL=<neon pooled url>` (PORT/HOST are
   provided by the platform — leave unset).
5. Deploy, then open `https://<app>.faable.link/health` — expect
   `{"status":"ok","store":"postgres",...}`.
6. In the game lobby set Server URL to
   `wss://<app>.faable.link/ws`.

Also included: `Dockerfile` (generic containers) and `render.yaml`
(Render blueprint) if you prefer those hosts.

---

## Database (Neon PostgreSQL)

1. Create a free Neon project (100 CU-hours/month, 1 GB storage —
   ample for accounts/stats; the DB auto-suspends after 5 min idle,
   first query after idle may take ~1 s).
2. Copy the **pooled** connection string
   (`postgresql://…@ep-…-pooler.…aws.neon.tech/…?sslmode=require`).
3. Put it **only** in the server's `DATABASE_URL` env var. Never in
   the APK, never in git.

The server creates tables automatically on boot
(`CREATE TABLE IF NOT EXISTS`); `db/schema.sql` is the reference
copy: `players` (unique username, scrypt hash+salt, created_at),
`player_stats` (matches/wins/losses/elims/deaths/points),
`sessions` (token hashes), `matches`, `match_participants`.

Without `DATABASE_URL` the server uses a JSON file store —
development/testing only (lost on redeploy; not for production).

---

## Environment variables

See `.env.example`. Summary: `PORT`, `HOST`, `DATABASE_URL`,
`STORE_PATH` (dev), `QUICK_GRACE_MS` (default 12000).

## Wire protocol (client ↔ server, JSON)

Auth: `register{u,p}` / `login{u,p}` / `auth_token{token}` →
`auth_ok{token,user_id,profile{username,stats}}` or `auth_err{msg}`.
Lobby: `queue{mode,config}` / `cancel_queue` / `create_room` /
`join_room{code}` / `leave_room` / `start_room` →
`queue_status`, `room{...}`, `room_left`. Match: server sends
`match_start{match{id,mode,arena_id,seed,your_id,players,layout,
config}}`; client sends `input{x,y}` (≤20 Hz suffices) and
`bomb`; server broadcasts `event{event:"bomb_placed"|"explosion"|
"block_destroyed"|"player_died"|"shield_pop"|"respawned"|
"powerup_spawned"|"powerup_taken"|"powerup_expired", …}`,
`snapshot{tick,time_left,players[],bombs[],powerups[]}` at 15 Hz,
then `match_end{result{mode,arena_id,winner_id,duration_s,
standings[]}}`. `leaderboard{limit,offset}` →
`leaderboard{rows[],total,my_rank,my_id}`; rows carry
`{rank,id,username,points,wins,matches,elims,deaths,win_rate}`.
`GET /health`, `GET /leaderboard` are public HTTP endpoints.

Points: winner 100, others 10, +5 per elimination. Win rate =
wins/matches. Ranking: points ↓, wins ↓, username ↑.

## Known limitations

- Single-process hosting: rooms/matches live in memory. One process
  comfortably hosts many concurrent 2–4p matches, but horizontal
  scaling would need sticky sessions/Redis pub-sub (not built).
- In-memory state is lost on server restart; connected players are
  disconnected (matches in progress are abandoned, not recorded).
- Free-tier scale-to-zero (Faable 30 min / Neon 5 min) adds cold-start
  latency after idle; no offline-play or region/latency matching.
- Spectating, friends lists, chat, voice, tournaments: not built.
- Password reset flow: not built (ask an admin to delete the row).

## Maintenance

- Logs: stdout (`[boom-arena]`, `[store]`, `[ws]`, `[match]`).
- Health check: `GET /health` (uptime, player/room counts, store kind).
- Backups: Neon point-in-time restore (free tier: 6 h history).
- Updates: redeploy the new `server/`; schema changes are additive
  (`IF NOT EXISTS`) — write real migrations in `db/` before reshaping.
- Tests: `tests/online_test.gd` + `tests/online_ui_test.gd` in the
  Godot project exercise this server end-to-end locally.
