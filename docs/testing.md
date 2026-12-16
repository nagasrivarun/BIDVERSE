# Testing BIDVERSE

The project is plain JavaScript (Node.js server + browser SPA): there is no TypeScript compiler or ESLint toolchain. Verification is fourteen suites against a real server and real PostgreSQL — several start their own servers for specific configurations, one runs the provider code against a local mock, two start **two** backend processes against one database, one kills database connections and the process itself, and one runs the SPA's own helpers without a browser — plus a static check and browser checks.

The results of the latest independent review and browser session are recorded in
[qa-review.md](qa-review.md).

## Prerequisites

```bash
npm install
npm start          # or: DATABASE_URL=... npm start
```

The server must be reachable at `http://127.0.0.1:3000` (override with `BASE_URL`). Every suite creates its own accounts/rooms with random suffixes, so suites can be re-run against a development database.

Each suite registers many accounts from one IP, so running all of them several times in a row can trip the auth throttle (30 per 5 minutes). Restart the server to clear it, or start it with `AUTH_RATE_LIMIT=1000` for a test run. CI sets that variable for this reason.

`npm run test:guards` and `npm run test:providers` start their own server instances and must be given `DATABASE_URL`. Without it they try to boot an embedded PostgreSQL cluster on the same port as a running development server and fail with `[server] failed to start`.

`npm run test:rls` also needs a database role that can create roles (the embedded development PostgreSQL user can). In a locked-down managed database it reports the missing privilege instead of pretending it passed.

## Results for this build

| Command | Assertions | Result |
| --- | --- | --- |
| `npm test` | 102 | **102 passed · 0 failed** |
| `npm run test:multiplayer` | 34 | **34 passed · 0 failed** |
| `npm run test:features` | 106 | **106 passed · 0 failed** |
| `npm run test:rls` | 10 | **10 passed · 0 failed** |
| `npm run test:guards` | 79 | **79 passed · 0 failed** |
| `npm run test:providers` | 73 | **73 passed · 0 failed** |
| `npm run test:frontend` | 202 | **202 passed · 0 failed** (plus 1 optional check when `public/app.js` exists) |
| `npm run test:cluster` | 80 | **80 passed · 0 failed** |
| `npm run test:distributed` | 46 | **46 passed · 0 failed** |
| `npm run test:images` | 55 | **55 passed · 0 failed** |
| `npm run test:headers` | 34 | **34 passed · 0 failed** |
| `npm run test:observability` | 60 | **60 passed · 0 failed** |
| `npm run test:recovery` | 27 | **27 passed · 0 failed** |
| `npm run test:ai` | 66 | **66 passed · 0 failed** (demo mode + local mock provider) |
| `npm run db:drill` | 47 checks | **47 passed · 0 failed** (migration 010 included) |
| `npm run lint` | 49 source files + 9 migrations | passed (50 files when a generated `public/app.js` exists) |
| `npm audit --omit=dev --audit-level=high` | — | 0 vulnerabilities |
| `npm run build` | — | built `public/` |
| `npm run test:browser` | 14 checks | **NOT TESTED here** — local Playwright cannot start because system libraries are missing; the same checks were run manually in a real Chromium (see [qa-review.md](qa-review.md) pass 5) |
| P0 browser journeys (cloud browser) | 63 | **63 passed · 0 failed** — catalogue, demo labels, modes, waiting/live/paused/completed host controls, blocked completion, rapid Next triggers behind a 900 ms response settling one lot, a refused Next, a silent Next reconciled without a resend, recovery exits, valid completion, analytics, desktop and 390 px |

Total: **974 assertions passing** (772 server-side + 202 frontend) from this run,
plus 47 restore-drill checks and 63 cloud-browser journeys. The AI suite adds 66 assertions; the frontend suite
adds 8 static checks for the AI page. `scripts/test-p0-browser.mjs` scripts 56 of those journeys with Playwright (7 remain manual, cloud-browser only) and runs in CI on desktop and mobile; it skips with a message when Chromium cannot start. The older
browser cache script was not executed in this environment. To run the browser scripts:

```bash
npm install --no-save playwright && npx playwright install chromium
BASE_URL=http://127.0.0.1:3000 DATABASE_URL=... npm run test:browser
```

It creates two accounts and one private image in the target database, so point it at
a test server, not production.
`npm run test:all` runs all fourteen suites in sequence, including `test:ai`.
The AI suite starts its own server in demo mode and a local mock provider; it never
calls a paid API. `test:guards`,
`test:providers`, `test:cluster`, `test:distributed`, `test:images`, `test:headers`,
`test:observability`, `test:recovery` and `test:ai` start their own server instances on ports
3101+ and need `DATABASE_URL`; the other suites expect a server at
`http://127.0.0.1:3000` (`BASE_URL` overrides).

### Environment values the suites need

Rate limiting is now shared through PostgreSQL, so a counter survives a server
restart. The suites register many accounts and upload many images from `127.0.0.1`, so
the per-address rules must be raised for a test run, and spawned servers get their own
counter namespace (`RATE_LIMIT_SALT`) so an earlier run's windows cannot leak in:

```bash
export AUTH_RATE_LIMIT=1000 REGISTER_RATE_LIMIT=1000 ROOM_CREATE_LIMIT=1000 \
       BID_RATE_LIMIT=1000 CHAT_RATE_LIMIT=1000 POST_RATE_LIMIT=1000 \
       COMMENT_RATE_LIMIT=1000 UPLOAD_RATE_LIMIT=1000 UPLOAD_IP_LIMIT=100000 \
       BID_IP_LIMIT=100000 CHAT_IP_LIMIT=100000
```

These are test values, not recommendations for production. See
[deployment.md](deployment.md#distributed-rate-limits-and-upload-quotas) for the
production defaults.

## 1. API + integration suite (`npm test`)

Covers registration validation, email registration/login, sessions, roles; room creation/preview/join rules; host-only start and settings; bid validation (base, increment, self-outbid, non-member, purse, squad); timer resolution to sold/unsold; advancement and completion; WebSocket broadcasts; chat; release/refund; teams, analytics, leaderboard, notifications, catalogue filters, league detail; custom room rules; and the full community surface. It also asserts that the room payload exposes `auction.bidderId` and `decided[].buyerId`, so the SPA never has to infer a manager from a display name.

## 2. Multiplayer / realtime suite (`npm run test:multiplayer`)

Two independent authenticated clients (host + guest) plus a third participant over WebSocket and HTTP: join-by-code, subscribe, host-only start, live lot push without polling, opening bid, self-outbid and low-bid rejection, outbid propagation, chat delivery, sale exactly once to the highest bidder, purse/squad updates, disconnect/reconnect and re-subscription, and a no-bid lot resolved as unsold by the server. The protocol block also asserts that a subscription is confirmed with an explicit `subscribed` ack before the first snapshot, that `ping` gets a `pong` without changing auction state, that a non-member subscription is refused with an error, that a host pause and resume are pushed to the other manager, that another room's chat never reaches this subscription, and that after `unsubscribe` the socket receives nothing further while the still-subscribed manager still gets the message.

## 3. Feature suite (`npm run test:features`)

Covers every production addition:

- **Accounts**: providers endpoint, verification link issuance, verification persistence, single-use tokens, reset does not reveal unknown accounts, reset link issuance, weak/invalid token rejection, password change, session invalidation, old password rejected, new password accepted.
- **Room passwords**: creation, preview flag without hash leakage, join refused without/with a wrong password, accepted with the right one.
- **Spectators**: join without a team, spectator role in state, separate manager/spectator counts, bids refused.
- **Late spectators**: a spectator joins while waiting (`late: false`) and after the start (`late: true`); the late view carries the live room, current lot and event stream, but no team, purse, remaining budget or squad; the member count excludes spectators; the creator stays host; a manager join after the start is still 409; a late spectator cannot promote itself by posting a team; bid, pause, next, start, settings, trade and release are refused; chat is allowed; the database rejects a spectator row that holds a team (`23514`); a bid is pushed to a subscribed spectator over the WebSocket; a reconnecting spectator is still a spectator; and two rounds of join-vs-start races confirm that a manager join either wins completely or is refused (never half-joined) while a spectator join always ends as a spectator.
- **Pause/resume/next**: host-only pause and skip, clock frozen, bids refused while paused, lot not resolved while paused, resume, advancing through every lot to completion, single sale.
- **Trading**: offer creation, duplicate open offer refused, only the receiver can answer, acceptance moves the player, fee beyond the receiver's purse refused, trades refused while live, non-members refused.
- **Custom leagues**: creation, duplicate name refused, rules and franchises exposed, league squad limit enforced on room creation, room inherits league rules.
- **Uploads**: valid PNG accepted and served as `image/png`, path persisted, disguised/non-image payloads rejected, traversal rejected, deletion.
- **Community images**: post with image stored and returned.
- **AI**: explicit 503 naming `OPENAI_API_KEY` when unconfigured (no fabricated text).
- **Leadership**: the running server holds the advisory lock.
- **Security**: cross-origin mutation blocked, non-JSON mutation blocked, anonymous room read rejected, non-member room read rejected, non-member trade rejected, client-supplied post image paths rejected, and the static allowlist never serves `.env`, `Dockerfile` or server source.
- **Realtime**: WebSocket still delivers room state after the new routes; a member removed from the room while subscribed is sent `revoked` (instead of going silent) when the next broadcast's membership revalidation sees the missing row.

## 4. RLS suite (`npm run test:rls`)

Creates a temporary non-owner role, grants table access, and verifies with `set_config('bidverse.user_id', …)` that a participant sees only their own user and membership rows, both participants see the shared room, a stranger sees neither, and a stranger or an impersonating participant cannot insert bids (row-level security violations). The temporary role is removed afterwards.

## 5. Security-guard regression suite (`npm run test:guards`)

Starts four short-lived server instances with different configuration, so each guard
is exercised as it actually behaves in that mode. Production security settings are
never relaxed; the test configurations are stricter (small limits, short windows).

- **Static allowlist** (server on 3101): SPA shell, stylesheet, script and `/images/*` return 200; `.env`, `.env.example`, `Dockerfile`, `docker-compose.yml`, `render.yaml`, `vercel.json`, `package.json`, `server.js`, `server/`, `db/`, `docs/`, `scripts/`, `.gitignore`, `.dockerignore`, `.pgdata/` and `.uploads/` return 404; raw and percent-encoded `..` traversal returns 404; malformed percent-encoding returns 400 (not 500); non-GET static requests return 405.
- **Trusted proxy off** (default): `X-Forwarded-Proto: https` and `X-Forwarded-Host` cannot change the verification-link host, cannot mark the session cookie `Secure`, and cannot satisfy the origin check; the real origin is accepted and a foreign origin is rejected.
- **Trusted proxy on** (`TRUST_PROXY=1`): forwarded proto marks the cookie `Secure`, forwarded host is used for email links, the matching forwarded origin is accepted and an unrelated origin is still rejected.
- **Community images**: external URL, protocol-relative URL, traversal, another directory, `javascript:`, nested upload path, unsupported extension and absolute filesystem paths are all rejected with 422; a well-formed `/uploads/<name>.<ext>` with no stored file is now rejected with 422 as well; a real upload is accepted and stored verbatim.
- **Upload quota** (`UPLOAD_RATE_LIMIT=2`, `UPLOAD_WINDOW_MS=1000`): the first two uploads succeed, the third returns 429, a second account is unaffected, community images share the same per-account counter, and the quota resets after the window.
- **Session lifetime** (`SESSION_DAYS=2`): the cookie carries `Max-Age=172800` and the database row expires at the same time; the session still works.
- **Auth throttle** (`AUTH_RATE_LIMIT=2`, `AUTH_RATE_WINDOW_MS=1500`): two requests succeed, the third returns 429, login is covered by the same counter, and the window resets predictably.
- **Request handling**: invalid JSON → 400, non-JSON mutation → 415, anonymous → 401, unknown route → 404, non-member room read/bid → 403, oversized body → 413 or connection reset.
- **Production mode** (`NODE_ENV=production`): `ALLOW_DEV_LINKS=1` still never returns a dev link, and the development preview origin (`*.freebuff.site`) is not trusted.

## 6. Provider suite with a local mock (`npm run test:providers`)

Runs the real application code against a local HTTP server that imitates Resend, a
generic email API, an OpenAI-compatible chat endpoint and Google's token/userinfo
endpoints. It starts one unconfigured server and one configured server, and covers:

- email success, provider error, timeout, unreachable host, no transport and the Resend path;
- verification and reset tokens: single use, supersede, expiry, wrong purpose, reset invalidating sessions and the old password;
- Google OAuth: state cookie and signature, state mismatch, missing state, cancelled consent, code replay, token/userinfo errors, timeouts, malformed payloads, missing email, unverified email, and linking to an existing account;
- AI: missing key, success, provider 5xx, rate limit, malformed/empty response, timeout and unreachable host;
- no provider key or secret appears in an API error or the server log.

What is mocked versus what still needs real credentials is spelled out in
[provider-testing.md](provider-testing.md). No real provider account was configured
while building this repository, so the live-provider checks there remain unperformed.

## 7. Frontend regression suite (`npm run test:frontend`)

No browser and no server: it loads `app.js` into a Node `vm`, extracts the two shipped
helpers that keep typed input alive across a room re-render, and runs them against a
fake document. It also guards the rules that were fixed after the review, so they
cannot silently go back:

- input values, focus and caret survive the poll/WebSocket re-render;
- restored values ignore controls that no longer exist, inputs without an id, and
  input types that do not support a text selection;
- `renderRoomState()` really calls the snapshot and restore helpers;
- squads and the "highest bid" state are keyed on `buyerId`/`bidderId`, not display
  names, and `server/state.js` exposes both;
- every field label is associated with its control (no bare `<label>`);
- an invite link for an existing member opens the room instead of the join form;
- community posts only accept files that were really uploaded;
- `public/app.js` matches `app.js` when the build output exists (it is gitignored, so
  the comparison is skipped in a fresh checkout).

The same suite now drives the realtime channel against a fake clock and fake socket:
connecting creates one socket and keeps polling, an open socket alone never suppresses
polling, a `subscribed` ack triggers exactly one authoritative refresh and polling stops
only after it lands, a push is applied and advances `S.roomSeq`, a `pong` keeps the
connection live, a dropped socket starts polling and exactly one reconnect, repeated
close/error events cannot schedule a second reconnect, a missed heartbeat closes the
socket, offline stops reconnect attempts while keeping polling, online opens a socket
again, switching rooms closes the previous socket and cannot leak its events, `revoked`
and an unauthorized subscription route to the join screen, leaving the room clears
polling/reconnect/heartbeat timers, diagnostics expose no room code, a stale HTTP
snapshot cannot overwrite a newer push, an action's verification GET is skipped when a
push already arrived, and no page-level error is thrown in any of these paths.

The card and accessibility work extends it further:

- the shipped builders `playerCards`, `rosterCards` and `leaderboardCards` are executed
  against sample rows: each card carries the table row's values under `<dt>` labels,
  keeps a very long player name in full, produces no table markup, keeps the select and
  release actions with accessible names, marks the selected row and renders an empty
  card instead of a broken row;
- all list views render a `.card-list`, every table stays inside `.dt-wrap`, and
  `pages.css` hides the wrapper and shows the cards only below 720 px, wraps long names
  and keeps the `prefers-reduced-motion` and `:focus-visible` rules;
- the room renders exactly one `<h1>`, keeps its sections at `<h2>`, exposes a labelled
  tablist with roving tabindex and arrow/Home/End handling, a labelled tabpanel, a
  labelled chat log and timer, named controls, a spectator banner and a polite
  announcement region whose text is de-duplicated and reset when leaving the room;
- a non-member is routed to the join screen, a rejected manager join re-renders it, and
  an already-started room offers only the spectator path (no team picker).

The Analytics, Community and live-room pass adds:

- the shipped builders `topBuysCards` and `roleSpendChart` are executed against sample
  rows: each top-buy card carries rank, role, price and base price under `<dt>` labels,
  keeps a very long name in full, produces no table markup, and both render an empty
  state instead of a broken row; the role chart is a labelled list whose bar length is a
  `--v` custom property with a `role: spend, count players` accessible name;
- one `card-list` reaches Analytics top buys, and the rules that reflow the chart into
  rows, wrap KPI values, hide the AI panel when no provider is configured and clear
  insights when the room selection changes are asserted against `app.js`/`pages.css`;
- the Community card rules (stacked `.comm-item`, full-width group and event buttons,
  40 px poll options, contained images) and the accessible names/pressed state on feed,
  group and event actions are asserted;
- `patchRoomRegion` and `restoreRoomFocus` are executed against a fake document: an
  unchanged region is not written at all, a changed one is written once, missing nodes
  are skipped, focus is restored after a replacement but never stolen from elsewhere;
- the shipped room markup keeps seven stable region ids, the tab panel's
  `aria-labelledby` follows the tab, the chat scrolls only when its own region changed,
  a stale poll is discarded by `S.roomSeq`, leaving a room clears the region cache and
  the room has no `addEventListener` click handlers that a re-render could stack.

## 7b. Multi-instance cluster suite (`npm run test:cluster`)

Starts **two independent `node server.js` processes** (ports 3101 and 3102) against
the same PostgreSQL database, at the same time, and drives them with two separate
HTTP clients and one WebSocket per instance. No server is mocked and no database is
faked; the only injected fault is `pg_terminate_backend()` on one instance's LISTEN
connection, which is exactly what a network blip or a database restart does.

Covered, in order: both boot together and both own a LISTEN connection;
`/api/health` reports the channel and listener state; register/join across
instances; a snapshot carries the shared version; room settings (only while
waiting) propagate; a host start on A reaches B; a guest bid on B reaches A; a pause
and a resume propagate; chat from B reaches A; the timer sale reaches both and both
agree on the lot; the next player propagates; a spectator sees the room but has no
purse and cannot bid through B; a non-member subscription is refused and receives no
snapshot; a trade offer on B reaches A, its acceptance reaches B with the new owner;
a post-auction release propagates; a logout revokes the socket; killing instance B's
LISTEN backend leaves B serving and a new socket subscribed while the listener
reconnects, and a chat written during the outage is recovered by the reconnect
resync; instance B is stopped and restarted while A keeps serving, and the
restarted instance returns the same authoritative state; duplicate and bogus
notifications neither duplicate a purchase nor move the version; two simultaneous
bids at the same amount on different instances produce exactly one winner and no
purchase; both instances return identical room state; every pushed frame's `rev`
equals its snapshot's `rev`; the last pushed snapshot matches the authoritative one.

## 7c. Distributed limits and upload quotas (`npm run test:distributed`)

Two real backend processes on ports 3121/3122 against one PostgreSQL database, with
tight shared limits. It proves that alternating between instances does not reset a
counter:

- **Login** (limit 3, window 1.5 s): three wrong passwords on alternating instances return 401, the fourth returns 429 with `Retry-After`, and each attempt used a **different forwarded address**, so rotating the IP did not help. The correct password works after the window.
- **Registration** (limit 3 per address): the fourth account from the same address is refused even though it was created on the other instance; another address is unaffected.
- **Room creation** (limit 3): three rooms across both instances, the fourth refused with 429.
- **Bidding** (limit 2 per manager per room): four valid bids alternate instances and are accepted, the next one from the same manager is 429, the room state is unchanged by the refused bid, and a bid in a *different* room is still accepted.
- **Chat** (limit 3): three messages alternate instances, the fourth is 429, and the WebSocket on the other instance delivered exactly the three accepted messages.
- **Upload frequency** (limit 6): six avatar uploads alternate instances, the seventh is 429 with `Retry-After`.
- **Rejected uploads**: a non-image payload returns 422 and leaves the account's `upload_usage` row at zero, and the same account can still upload a real image.
- **Concurrent uploads**: six simultaneous image posts split across both instances against a four-file account quota produce exactly 4 × 201 and 2 × 413, the stored counter equals 4 and exactly 4 file rows exist.
- **Global storage cap**: the shared `global` row reaches the cap and the next upload from a fresh account is refused with 503 without moving the counter.
- **Access**: an anonymous GET of a public (avatar) image is 200, a signed-in user gets 200, `/uploads/../server/db.js` is 404. Private-upload authorization is covered by `test:images`.
- **Database outage**: the limiter's own check is called with a pool that throws; it does not fail open (third request denied) and reports `source: "local"`.

The suite derives its global storage cap from the rows it finds, so it is repeatable
against a database that already holds uploads. It does not delete existing rows.

## 7d. Anonymous image access and upload security (`npm run test:images`)

Starts its own server on port 3131 with a small upload quota and proves the
documented access policy on a real filesystem and database:

- **Public images**: an avatar uploads, an anonymous GET returns 200 `image/png`
  with a `public` cache policy, and another signed-in account can load it; a
  community post image is also anonymously readable.
- **Private images**: an upload stored with `visibility=private` is readable by its
  owner (200, `no-store`), and returns 404 to an anonymous visitor **and** to another
  signed-in account.
- **Guessing/traversal**: an unknown but well-formed filename 404s; raw, encoded
  (`%2e%2e%2f`), double-encoded, absolute, NUL and nested paths all 404 without
  returning server source.
- **Format validation**: a JPEG announced as PNG, a PNG announced as JPEG, an SVG,
  a text data URL and an oversized payload are each refused (422/413).
- **Quota accounting**: a rejected upload reserves nothing and writes no file; two
  posts fill a four-file account, the next upload is 413 with no file, no counter
  change and no post row; deleting a post refunds its file and bytes and removes the
  image; replacing an avatar keeps the file count stable and deletes the old file.
- **Ownership**: another account's avatar delete does not touch the owner's avatar,
  and another account cannot delete the owner's post.
- **Sessions**: an expired session cannot read a private upload (404) or use the API
  (401); after a fresh login the image loads again; deleting the session row revokes
  it; logout leaves the old cookie unable to read private images, while public
  avatars stay available by design.

## 7e. Rate-limit header correctness (`npm run test:headers`)

Two real backend processes (ports 3141/3142) share one database and one counter
namespace. It checks:

- successful responses carry `RateLimit-Limit`, `-Remaining`, `-Reset` and
  `RateLimit-Policy: limit;w=seconds`;
- with an account rule of 2 and an IP rule of 1000, the account rule is reported
  (limit 2, remaining 1) rather than the looser IP rule;
- the second attempt on the other instance sees remaining 0, the third is 429 with
  `Retry-After`, and `RateLimit-Reset` matches it within a second;
- the 429 body repeats the delay and no header contains the username, the IP or an
  internal rule/bucket name;
- rotating the address does not reset the account rule or change which rule the
  headers describe;
- with an IP rule of 2, the IP rule is reported for uploads, the second upload on the
  other instance reaches remaining 0, and the third is refused across instances;
- a fresh address is not blocked by an exhausted IP bucket, and its headers report
  that fresh IP policy (not the account's larger allowance).

## 7f. Observability (`npm run test:observability`)

Starts its own server on port 3151 with `METRICS_TOKEN` and structured logging:

- `/api/health` is 200 liveness without a database probe; `/api/ready` is 200 with
  database, listener and pool checks; the two statuses are distinct;
- metrics are 401 without a token and with a wrong token, and 200 with the right
  bearer token (Prometheus text) or `?format=json`;
- every requested metric family is exposed, including HTTP, WebSocket, listener,
  resync, pool, query, auction tick/drift, rate-limit, upload and process metrics;
  upload success/failure, rate-limit rejection, WebSocket failure and reconnect
  counters increase after real requests;
- labels contain no username, e-mail, cookie or address, and the JSON view parses;
- every log line is JSON with time/level/service/instance; the health request's line
  carries the echoed request id, endpoint, status and duration; no password, cookie,
  authorization header or metrics token appears in the log;
- an unknown API route is a 404 and appears in the per-route/status counter.

## 7g. Operational recovery (`npm run test:recovery`)

Starts its own server on port 3171, then:

- terminates the server's idle PostgreSQL pool connections: readiness recovers and an
  API request succeeds on a fresh connection;
- terminates the LISTEN connection: the listener reconnects without a restart and
  readiness stays 200;
- sends `SIGTERM`: the process exits 0, logs `server_shutdown`/`server_stopped`, and
  the port closes;
- restarts: readiness returns, the existing session still works and a WebSocket
  reconnects with it;
- sends `SIGKILL`, restarts, and confirms the advisory lock was released and requests
  work again;
- with a pool that cannot connect, the readiness probe reports failure, the rate
  limiter falls back to its local counter and still refuses the third request, and an
  upload fails as 503 without writing a file;
- anonymous upload and `/api/me` still return 401 in every degraded mode.

## 7h. Multiplayer load test (`npm run load:test`)

Simulated Node WebSocket clients, **not browsers**. It starts two instances, runs three
ascending profiles, then measures lot advance and a database interruption. Limits are
raised for this run so that the limiter is not what is being measured.

| Profile | Rooms | WS | Bids | Errors | Bids/s | Frames/s | Bid p50/p95 | Cross-instance p50/p95 | Reconnect | PG CPU | RSS A/B |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| small | 4 | 12 | 100 | 0 | 35.4 | 73.6 | 65 / 104 ms | 108 / 156 ms | 5 ms | 3.4 s | 218/154 MB |
| medium | 8 | 32 | 256 | 0 | 34.2 | 105.9 | 141 / 245 ms | 214 / 344 ms | 1 ms | 7.5 s | 229/164 MB |
| large | 16 | 80 | 432 | 0 | 29.2 | 121.2 | 400 / 592 ms | 511 / 736 ms | 3 ms | 14.4 s | 250/183 MB |

Measured on one Linux VM (Node 24, embedded PostgreSQL 19 on the same host), so the
clients, both servers and the database compete for the same cores. Bid latency and
propagation latency varied noticeably between runs (small-profile bid p50 ranged 18–65
ms), so treat these as one observation, not a capacity claim. Lot advance: the next lot
became visible 4.1–5.0 s after a 5 s lot's `endsAt` (settle phase included; the ticker
itself runs every 500 ms). Database interruption: 12 client backends terminated, 0
failed API requests, first successful request after 49 ms, bid and cross-instance push
both worked afterwards.

`node scripts/load-test.mjs --quick` runs the two smaller profiles;
`--no-outage` skips the backend termination. Each run writes a JSON report
(`/tmp/bidverse-load-<id>.json`, override with `LOAD_REPORT`).

## 7e. Backup and restore drill (`npm run db:drill`)

Creates a separate database, backs up the active one, restores, verifies counts,
integrity, migration objects and records, starts the application against the restored
database and drops the copy. Full procedure, permissions and RPO/RTO guidance:
[database-recovery.md](database-recovery.md). Last local run: 13,870 rows, 26/26 checks,
1.96 s.

## 8. Static check (`npm run lint`)

Runs `node --check` on every `.js`/`.mjs` file (excluding dependencies and generated data), lists the SQL migrations, and verifies that inline `onclick`/`onchange`/`onsubmit` handlers in the SPA reference functions that actually exist. It is a syntax/reference check, not a linter or type checker.

## 9. Browser checks performed

A real Chromium session ran against the app on its preview origin with console,
page-error and failed-request monitoring, plus two further isolated browser contexts
(their own `bv_session` cookies) for the multiplayer journeys.

Viewports: 1440×900, 1366×768, 768×1024, 390×844, 360×800. All nine sections plus the
account, setup, league-detail, squad and room screens were opened at 1440 and 1366, and
Home, Auctions and Room at the three smaller sizes (29 page/viewport combinations
measured). After the fixes: no page-level horizontal overflow
(`scrollWidth − innerWidth ≤ 0`), no control clipped outside the viewport, no
header overlap, no console output other than the expected `401` from `/api/me` before
sign-in, and no failed requests.

Journeys driven through the UI (not curl): registration with email, sign out,
wrong-password error, sign in; forgot password → development link → reset form → old
password rejected → new password accepted; private room creation with a password and
custom purse/squad/increment/timer; a second session joining by invite link with the
room password; host-only Start/Pause/Next (a participant's `POST /start` and
`POST /pause` returned 403); bidding with increment enforcement on both clients;
pause freezing the clock, then resume; the host settling all lots to a completed
auction (1 sold, 5 unsold, purse 60 → 1.25 spent, squad 1); offline → online → reload
convergence on the same room state; chat in both directions; a trade offer accepted
with the player and purse moving between squads; a spectator attempt after the start
(refused with a clean 409 — see [limitations.md](limitations.md)); a community post
with a real PNG (rendered and painted), a text file renamed `.png` (rejected with a
clear message) and a forged `/uploads/...` path (422).

Accessibility was measured in the page: every form control has an accessible name,
landmarks and one `<h1>` per content screen are present (including the auction room),
every image has `alt`, keyboard focus is visible on buttons, selects and inputs, and
the main text styles measure 6.9:1–20:1 contrast. Lighthouse and axe were **not** run:
no audit tool is available here and the preview origin only serves the project owner's
session, so no score is claimed.

The mobile and late-spectator pass measured, in Chromium against the running app:

- Players at 720, 600, 430, 390 and 360 px: at 720 px `.dt-wrap` is `block` and
  `.card-list` is `none`; from 600 px down the table wrapper is `none` and the cards are
  `grid`; nine cards carried `Role`, `Nation`, `Base price` and `Status` labels with the
  same values as the desktop row, `scrollWidth − innerWidth` stayed ≤ 0 at every width,
  and choosing a card updated the detail rail to that player.
- My Teams showed the bought player as a card (`Role`, `Nation`, `Price paid`,
  `Base price`, `Release player`) with no horizontal overflow at 390 px; the
  Leaderboard rendered 50 manager cards with rank, points, win rate and squad value.
- Desktop at 1280 px still showed the table with the card list hidden.
- The late spectator opened the invite link of a live room, saw the spectator-only
  screen (one button, no team grid), joined, and watched the live lot with the
  spectator banner, no bid button, the timer and a polite announcement of the lot;
  `/api/rooms/:code` reported `viewerRole: "spectator"` and `me.purse: null`.
- The room tabs moved with `ArrowRight`, focus followed to `roomTab-trades` and the
  tabpanel's `aria-labelledby` followed; the chat exposed a labelled log, input and send
  button; no page-level horizontal overflow at 390 or 1280 px.

The Analytics/Community/live-room pass measured, in Chromium against the running app:

- **Analytics** at 1440, 1280, 768, 720, 600, 430, 390 and 360 px: the desktop table is
  `block` with four rows at 720 px and above, the card list is `none` there, and from
  600 px down the table is `none` with four cards carrying `Rank`, `Role`, `Price paid`
  and `Base price`; the role chart is `flex` columns above 720 px (100 px tracks) and a
  `grid` of label/track/value rows below (10 px tracks); six KPIs sit in two columns at
  360 px; `scrollWidth − innerWidth ≤ 0` and no element crossed the viewport edge at any
  width.
- **Community** at 768, 720, 600, 430 and 360 px: groups are a `row` at 720 px and above
  and stack with a full-width button below (509/339/269 px), events and polls are cards,
  feed actions are 36 px tall, no horizontal overflow; Feed, Groups, Polls and Events
  were all opened.
- **Existing cards** still work: Players (9 cards), My Teams (4) and Leaderboard (50)
  report `card-list: grid` and `dt-wrap: none` at 600 and 360 px.
- **Live room**: after typing a chat message, two real poll ticks left the same
  `#chatinput` DOM node with its value, caret (5–9) and focus intact; a simulated auction
  push rewrote only the auction region, kept the chat and auction wrapper node identity,
  and announced the new lot; a deliberately stale poll response did not overwrite the
  newer state.
- **Keyboard and names**: `ArrowRight`/`End` moved and focused the room tabs, the room
  has exactly one `<h1>`, and 0 of 19 interactive elements on Analytics were unnamed.

Screenshots from the run are not committed (18 MB); they live in `qa/` in the build
workspace, and the findings they support are written up in
[qa-review.md](qa-review.md).

## 10. AI knowledge and agent suite (`npm run test:ai`)

Starts its own server with `AI_DEMO_MODE=1`, then covers 66 assertions:
public retrieval with publisher/date/retrieval metadata; unrelated question →
`insufficient_evidence` with no citations; player analysis, comparison and rule
explanation with `[K]` markers and evidence labels; room history for a member and
403 for a non-member (analysis and source listing); private document isolation;
admin-only ingest/delete; an injection document flagged and not obeyed (no canary
or key leak); structured-output validation; invalid model output → `partial` with
iteration limits; a one-iteration budget making exactly one call; a wall-clock
deadline stopping the loop before any model call; provider failure
keeping citations; the real HTTP provider path against a local mock; daily call
budget enforcement; two concurrent token reservations (only one succeeds); a
model answer with a fake citation (rejected); secret text in a claim (rejected);
room-history citations checked against the room document; and audit/usage rows.
No real provider or paid call is used.

Not tested: a real OpenAI/Google/AI provider, real neural embeddings and
production-sized corpora. See [ai-architecture.md](ai-architecture.md).

## 11. Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request (Node.js 20 and 22). It installs from the lockfile, runs `npm run lint`, then seeds and migrates a disposable PostgreSQL 16 service container with `npm run migrate -- --seed` followed by `npm run migrate` (the second run repeats the player-stat backfill now that the seeded players exist), starts the server, waits for `/api/health`, runs the full suite list (`test`, `test:multiplayer`, `test:features`, `test:rls`, `test:guards`, `test:providers`, `test:frontend`, `test:cluster`, `test:distributed`, `test:images`, `test:headers`, `test:observability`, `test:recovery`, `test:ai`), runs the backup/restore drill (`db:drill`), builds the static SPA with `API_ORIGIN`, runs `npm audit --omit=dev --audit-level=high`, then installs Playwright (`npm install --no-save playwright`) and its Chromium browser (`npx playwright install --with-deps chromium`) and runs `scripts/test-p0-browser.mjs` against the same server on desktop and 390 px widths. The browser step writes screenshots to `/tmp/p0-browser-shots`, so the committed evidence is not overwritten. The job-level environment raises the shared per-address limits and sets `RATE_LIMIT_SALT=ci`, because several suites register and upload from `127.0.0.1`.

No repository secrets are needed. The workflow covers the same tests as a local run; it does not exercise external providers (email, Google OAuth, AI) because those need real credentials. A green run proves the code builds and the suites pass — it is not a deployment.

## Known test gaps

- No automated visual regression and no Lighthouse or axe audit. The latest review measured accessible names, landmarks, heading count, focus outlines and contrast in the page, but that is not a substitute for an audit tool.
- **`npm run test:browser` is not part of CI and was not executed in this environment** (Playwright/browser binaries are not installed). It skips with an explicit message. The same logout/cache assertions were executed manually in a real Chromium; see [qa-review.md](qa-review.md) pass 5.
- No browser tests in CI: the frontend suite tests the shipped helpers, not rendered layout. Layout was checked manually at eight viewport widths (1440, 1280, 768, 720, 600, 430, 390 and 360 px) on Analytics, and at 768/720/600/430/360 px on Community; Players, My Teams, Leaderboard and the room were re-checked at 600, 390 and 360 px. Other screens were not re-measured in this pass.
- The targeted room updater is tested at the helper level (region patch, focus restore) and observed in one browser session; no automated browser test drives two clients against a live lot.
- No load/performance test of the 500 ms tick with many concurrent rooms.
- Provider code is tested against a **local mock**, not the real services: see [provider-testing.md](provider-testing.md) for the checks that need credentials. CI therefore does **not** need `RESEND_API_KEY`, `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` or `OPENAI_API_KEY`, and adding them as secrets would not make the suites call the providers.
- The upload-quota boundary and window reset are tested with an explicit window; the default one-hour window is not waited out in CI.
- The Docker Compose stack is documented with a smoke-test procedure but was not executed while building this repository (Docker is unavailable in the build environment).
- The RLS suite needs a database role that may create roles. The CI service container runs as superuser; a locked-down managed database reports the missing privilege instead of passing.
- Uploads are tested with a tiny PNG; no large-image or malicious-file corpus.
- The multiplayer journeys in the browser used three contexts of one browser process, not two machines, so client clock skew was not exercised.
