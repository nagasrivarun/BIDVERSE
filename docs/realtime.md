# Cross-instance realtime design

The room channel is WebSocket-first: a confirmed socket stops polling. That makes
push delivery a correctness path, not a nicety. With one backend process it is
simple. With several, a change committed by instance B must reach a socket attached
to instance A. BIDVERSE does this with PostgreSQL, without a broker.

## Pieces

| Piece | File | Job |
| --- | --- | --- |
| Room version | `rooms.rev` (`db/migrations/006_room_versions.sql`) | One monotonic number per room, shared by every instance and kept across restarts. |
| Publisher | `server/realtime.js` → `notifyRoom()` | Bumps the version, pushes to its own clients, then `pg_notify`s the change. |
| Listener | `server/bus.js` | One dedicated PostgreSQL connection per instance, `LISTEN bidverse_rooms`, reconnects with backoff. |
| Snapshot | `server/state.js` → `roomState()` | Builds the authoritative, per-viewer room payload and includes `rev`. |
| Client guard | `app.js` → `noteRoomVersion()` / `requestResync()` | Compares versions, ignores stale snapshots, fetches once on a gap. |

## Write path

1. The mutation commits (`bid`, `pause`, `resume`, `next`, `join`, `chat`, trade,
   settings, release, room creation, tick resolution).
2. `notifyRoom()` runs `update rooms set rev = rev + 1 where code = $1 returning rev`.
   This is a single statement, so it is atomic and needs no extra table.
3. The instance rebuilds the authoritative state for **each of its own subscribers**
   and sends it. A subscriber whose membership has gone is sent `revoked` and the
   socket is closed with 4003.
4. The instance publishes `{code, rev, origin}` on `bidverse_rooms`. `origin` is a
   random per-process id, so an instance ignores its own echo.

A mutation is only visible to clients after its transaction commits, so a
notification can never announce rolled-back work. If the process dies between the
commit and the notify, the next heartbeat comparison repairs it (see below).

## Read path on every instance

The listener validates every payload (channel, room code shape, numeric version)
and treats it as a **hint only**:

- The pushed snapshot's `rev` comes from the database row, never from the payload.
  A forged or duplicated payload can therefore never move a client's version line.
- A burst of notifications for one room is coalesced into a single broadcast after
  25 ms, and a socket whose last sent version equals the new version is skipped, so
  duplicates do not produce duplicate snapshots.
- If the instance has no subscriber for that room, the notification costs nothing.

## Recovery

PostgreSQL `NOTIFY` is not a queue. Three mechanisms cover the gaps:

1. **Listener reconnect.** When the `LISTEN` connection drops (network, PostgreSQL
   restart, terminated backend), `server/bus.js` reconnects with jittered backoff
   (500 ms → 10 s, capped) and calls `resyncLocalRooms()`, which re-pushes every
   room this instance has subscribers for. A change made during the outage arrives
   as soon as the listener is back.
2. **Heartbeat version check.** The client sends `{type:"ping"}` every 20 s; the
   server answers `{type:"pong", rev}` with the version it reads from `rooms`. A
   mismatch means at least one notification was missed, and the client fetches one
   authoritative snapshot (`requestResync()`). This also covers a notification that
   was never published, a client that was frozen, and an instance that was not
   listening yet.
3. **Gap detection in pushes.** Every pushed frame carries `rev`. A client that
   receives `rev > lastRev + 1` fetches one snapshot; a client that receives
   `rev < lastRev` ignores it as a late delivery.

`requestResync()` is throttled to one request per five seconds. Polling is **not**
started by any of this: a live socket stays live and issues at most one GET after a
detected gap. If the socket itself fails, the existing fallback (`pollMs = 3000`)
takes over, and polling stops again only after the socket is open, subscribed,
synced to the current room and has delivered a snapshot.

## Ordering and concurrency

- Two instances can bump the version in either order relative to each other's
  broadcasts. Because every push is a full snapshot rendered after the commit, a
  late frame is either equal or older, and the client drops older ones. The next
  heartbeat closes any remaining difference.
- Bids stay serialised by the room row lock (`select … for update`). Two
  simultaneous bids, even on different instances, cannot both win; the cluster
  suite asserts exactly one 200 and one 409/422, with one highest bid in the room.
- Timer resolution is still driven by the advisory-lock leader, and every instance
  receives its notifications.

## Multi-instance startup

`bootDatabase()` applies `db/schema.sql`, every migration and the first seed under
one PostgreSQL advisory lock (`server/db.js`). Without that lock, two instances
starting together run the same DDL at the same time and PostgreSQL can abort one
with `deadlock detected`; the second instance then exits at boot. The lock also
makes the "is the database already seeded?" check race-free.

## Connection and capacity notes

- Each instance uses its pool for queries plus **one** extra connection for
  `LISTEN`. A PostgreSQL `max_connections` budget must include that extra socket per
  instance. Publish statements use the pool, not the listener, so a broken listener
  never blocks a write.
- `REALTIME_REVALIDATE_MS` (default 30000) controls how often subscribed sockets are
  revalidated against session and membership. The automated cluster suite sets it to
  800 ms to test revocation quickly; production should keep the default.
- The NOTIFY payload holds a room code, a number and a random instance id. No user
  id, name, token, purse or message ever travels on the channel.
