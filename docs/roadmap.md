# BIDVERSE roadmap

**Latest milestone (AI intelligence pass 6)**: a provenance-aware RAG store, a bounded read-only agent with ten analyst modes, citations/freshness/evidence labels and a new AI Analyst page are shipped. It runs free in demo mode without any provider and was tested with 66 AI assertions plus a real Chromium page check; see [ai-architecture.md](ai-architecture.md). Competitive and workflow research is in [competitive-analysis.md](competitive-analysis.md) and [auction-workflow.md](auction-workflow.md). No provider was purchased or deployed.

**Previous milestone (production readiness pass 5, release gate)**: the backup/restore
drill was re-run against migration 008 (47/47), a real-browser logout/cache audit
passed, and a further security review fixed WebSocket frame/queue bounds, cookie
deletion attributes, malformed-cookie handling and sensitive mail logging. All 838
assertions pass; see [qa-review.md](qa-review.md) section 8. The recommended next
milestone is still a real host plus a hosted monitoring/alerting stack and a managed
backup service (P0 items 1–3), not more features. Nothing has been deployed.

This roadmap is based on what the repository actually implements today: a vanilla
SPA, a Node HTTP/WebSocket server, PostgreSQL, server-authoritative auctions with a
PostgreSQL advisory-lock tick leader, accounts with email/Google sign-in, uploads,
trading, custom leagues, community features and AI squad commentary. Nothing below is
implemented yet unless it says so.

Priorities:

- **P0 — launch blocker**: must be true before a public production launch.
- **P1 — launch week**: should ship with or immediately after launch.
- **P2 — post-launch**: valuable, not required to open the doors.

Complexity is S (days), M (1–2 weeks), L (3+ weeks) for one experienced developer,
including tests and documentation.

---

## Launch blockers (P0)

### 1. Production hosting, database and secrets

- **Value**: without this there is no product; it also forces the configuration gaps
  (origins, proxy trust, persistent uploads) to be correct.
- **Dependencies**: a hosting account, a managed PostgreSQL 14+ instance, a domain.
- **Complexity**: S–M.
- **Acceptance criteria**:
  - `NODE_ENV=production`, `DATABASE_URL`, `APP_ORIGIN`, `PUBLIC_BASE_URL`,
    `SESSION_SECRET` are set from a secret store, never committed.
  - `GET /api/health` returns 200 on the public HTTPS origin and `features` matches the keys configured.
  - TLS terminates in front of the app; `/ws` upgrades succeed.
  - `TRUST_PROXY=1` only where the proxy overwrites `X-Forwarded-*`.
  - `UPLOAD_DIR` is on a persistent volume and a restart keeps uploaded images.
  - A verification email and a password reset work on the public origin.

### 2. Database migrations, backups and a restore drill

- **Value**: a launch without a restore path is a data-loss incident waiting to happen.
- **Dependencies**: item 1.
- **Complexity**: S.
- **Acceptance criteria**:
  - `node scripts/migrate.mjs` runs cleanly against the production database (and is idempotent on a second run).
  - Provider snapshots or `pg_dump` run on a schedule; retention is documented.
  - A restore into a scratch database is performed once and the app boots against it.
    (Done locally: 47/47 checks, migration 008, 1,455 rows. A production-sized restore
    in the provider's environment is still required.)
  - Upload volume backup/restore is performed once as well.

### 3. GitHub remote and a green CI run

- **Value**: the CI workflow exists but has never executed; that is where regressions
  are caught and where reviewers gain confidence.
- **Dependencies**: repository push access.
- **Complexity**: S.
- **Acceptance criteria**:
  - A remote is configured and the branch is pushed (with the owner's authorization).
  - `.github/workflows/ci.yml` passes on Node 20 and 22, including `test:guards` and `test:providers`.
    The workflow has still **not run**: the repository has no remote, so this remains a launch blocker.
  - Branch protection requires the workflow to pass before merge.
  - No secrets are required by the workflow.

### 4. Real provider verification (email, Google, AI)

- **Value**: mocked tests prove the code's behaviour, not the provider's acceptance.
  A broken sender domain makes password reset silently fail.
- **Dependencies**: provider accounts, a verified sending domain, Google OAuth client.
- **Complexity**: S.
- **Acceptance criteria**: every manual step in
  [provider-testing.md](provider-testing.md) is performed and recorded for the
  production origin, including the negative cases (replayed link, tampered state,
  invalid AI key).

### 5. Reverse proxy hardening and abuse limits

- **Value**: the app only rate-limits auth endpoints and uploads in-process.
- **Dependencies**: item 1.
- **Complexity**: S.
- **Acceptance criteria**:
  - A proxy/WAF applies a general request limit, request-size limits and connection limits.
  - WebSocket upgrade headers are forwarded and a long read timeout is set.
  - A burst test from one IP receives 429/503 instead of degrading the app.

---

## Launch week (P1)

### 6. Uptime, error and performance monitoring

- **Status**: **application side shipped** in pass 4. Structured JSON logs with request
  ids, a protected Prometheus endpoint (HTTP latency/errors, WebSocket, listener,
  resync, pool, database, bids, tick drift, rate limits, uploads, process memory),
  liveness `/api/health` and readiness `/api/ready`, graceful shutdown, Prometheus
  alert rules and a Grafana dashboard.   Proven by `test:observability` (60) and
  `test:recovery` (27).
- **Still open**: deploy Prometheus/Grafana somewhere, wire the rules to a paging
  provider and test one delivery, add uptime checks from two regions, centralise logs,
  and agree an on-call expectation. No alert has actually been delivered yet.
- **Value**: you learn about outages from users today.
- **Dependencies**: item 1.
- **Complexity**: S–M.
- **Acceptance criteria**:
  - Uptime checks on `/api/ready` and the SPA from two regions.
  - The shipped metrics are scraped from every instance and the dashboard renders.
  - At least one alert rule fires in a test and reaches a human through the chosen channel.
  - Error tracking captures unhandled 5xx with request context, and secrets are scrubbed.

### 7. AI intelligence and knowledge grounding

- **Status**: **shipped locally**. RAG with provenance, source dates, chunking,
  local hashed vectors, optional neural embeddings, keyword fallback, access scopes,
  citations, freshness and admin update/delete. A bounded read-only agent with ten
  modes, strict output validation, audit rows and demo mode. Proven by
  `npm run test:ai` (66 assertions) and a browser page check.
- **Still open**: a real provider quality/cost evaluation, real neural embedding
  verification, a much larger licensed data corpus, multi-turn chat, and a hosted
  cost dashboard. The current player statistics are illustrative demo data.
- **Acceptance criteria**: real data is licensed and attributed; a provider run is
  measured for quality, latency and cost; prompt-injection and access tests still
  pass; no AI tool can mutate auction data.

### 8. Distributed rate limiting and upload quotas

- **Status**: **shipped**. `rate_limits` (one atomic upsert per check) and
  `upload_usage` (guarded reservation per upload) live in PostgreSQL, with hashed bucket
  keys, `Retry-After`, a 60 s sweeper and a documented local fallback during a database
  outage. Every sensitive endpoint is covered (login, registration, e-mail verification,
  reset, room creation, bidding, chat, uploads, community posting).
- **Evidence**: `npm run test:distributed` (two OS processes, 46 assertions) proves that
  alternating instances does not reset a counter, that IP rotation does not reset an
  account budget, and that six concurrent uploads against a four-file quota yield
  exactly four files. `npm run test:headers` (two OS processes, 34 assertions) proves
  the response headers describe the most restrictive rule. Image access policy is
  covered by `npm run test:images` (53 assertions). Details and measurements:
  [testing.md](testing.md), [deployment.md](deployment.md).
- **Headers**: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and
  `RateLimit-Policy` describe one governing rule, never the last rule checked; a 429
  carries `Retry-After` from the blocking rule. See
  [deployment.md](deployment.md#rate-limit-response-headers).
- **Still open**: fixed-window boundary bursts (up to 2× the limit across a window edge),
  per-instance fallback while the database is unreachable, and no Redis-style shared
  cache in front of the table. If limit checks ever dominate database load, move hot
  buckets to a cache; do not re-implement them per process.

### 8. Shared WebSocket pub/sub

- **Status**: **shipped** with PostgreSQL `LISTEN/NOTIFY` (no broker, no extra
  service). `server/bus.js` holds one LISTEN connection per instance; `notifyRoom()`
  bumps `rooms.rev`, pushes locally, then publishes `{code, rev, origin}`. Every
  instance rebuilds the authoritative per-viewer snapshot from the database, so a
  notification is only a hint and a lost one is invisible to correctness: the client
  heartbeat reports the version, a mismatch or a gap fetches one snapshot, and a
  listener reconnect re-pushes every locally subscribed room. Design and limits:
  [realtime.md](realtime.md). Measured in Chromium with two browser contexts on two
  OS processes (host on A, guest on B): start, a host bid and a guest bid each moved
  the other instance's `roomRev` by one (1→2→3→4) with polling off and zero resyncs.
  The cluster suite (`npm run test:cluster`, 80 assertions) covers bid, chat, pause,
  resume, next, sale, trade, release, settings, spectator limits, unauthorized
  subscription, revocation, listener loss, instance restart, duplicate notifications
  and simultaneous cross-instance bids.
- **Value**: with more than one instance, clients on instance B did not receive pushes
  from instance A and fell back to 3-second polling.
- **Dependencies**: none beyond the existing PostgreSQL.
- **Complexity**: M.
- **Acceptance criteria**:
  - A bid made on instance A reaches a subscriber connected to instance B in under 250 ms
    (typical, same-region PostgreSQL: measured well below the 1 s test window; no hard
    latency guarantee is claimed because NOTIFY is asynchronous).
  - Message ordering per room is safe: every push is a full snapshot stamped with the
    database version, older versions are dropped and a gap fetches one snapshot.
  - A two-instance test covers bid, chat, sale and reconnect (done: `test:cluster`).
- **Still open**: cross-instance presence/typing indicators and distributed rate
  limiting (item 7).

### 9. Accessibility and responsive audit

- **Value**: keyboard and screen-reader users are a real audience for an auction UI,
  and the SPA has had only manual spot checks.
- **Dependencies**: none.
- **Complexity**: M.
- **Status**: partly done in the latest review — every form control now has an
  accessible name, every `<label>` is associated with its input, the mobile nav no
  longer scrolls horizontally, and focus outlines and contrast (6.9:1–20:1) were
  measured. No Lighthouse/axe run yet, no live-region announcements, and the room
  screen still has no `<h1>`.
- **Acceptance criteria**:
  - Lighthouse accessibility ≥ 95 on Home, Room, Leagues, Community.
  - No horizontal overflow at 360/390/768/1440 px on every route (met for page-level
    overflow; table panels still scroll sideways below 720 px — see item 19).
  - Live auction updates are announced politely; focus is not stolen during bidding.
  - Automated axe checks run in CI on the static pages.

### 10. Concurrent-auction load test

- **Value**: the 500 ms tick and row locks are reasoned about but never measured under load.
- **Dependencies**: item 1 for a realistic host.
- **Complexity**: M.
- **Acceptance criteria**:
  - A script drives 50 rooms × 8 bidders for 10 minutes.
  - No lot is sold twice; no purse or squad invariant is violated (checked in SQL).
  - p95 bid latency and tick duration are recorded and documented.
  - Tick leadership fails over within 2 seconds when the leader process is killed.

---

## Post-launch (P2)

### 11. Auction history, statistics and richer analytics

- **Value**: managers want to review past auctions, price trends and squad value.
- **Dependencies**: none (data already exists in `room_lots`/`bids`).
- **Complexity**: M.
- **Acceptance criteria**:
  - Per-room history with sold/unsold lots, prices, overpay vs base price.
  - Per-manager history and per-player average price across rooms.
  - Exportable CSV (formula-injection safe) and a shareable read-only summary.
  - Analytics remain computed from stored data, never fabricated.

### 12. Community moderation and reporting workflow

- **Value**: reports are stored and moderators can delete posts, but there is no triage UI
  or audit review; abuse handling is the difference between a community and a spam farm.
- **Complexity**: M.
- **Acceptance criteria**:
  - A moderator-only queue with report counts, reasons and one-click hide/delete.
  - Every moderation action lands in `audit_logs` with the actor and reason.
  - Users can see the outcome of their own report; duplicate reports stay blocked.
  - Rate limits on posting/commenting, not only auth.

### 13. Official sports data, licensing and assets

- **Value**: player statistics and base prices are labelled demo data, and there are no
  official logos or photographs. Real data is the product differentiator.
- **Dependencies**: data provider contracts, trademark/licensing agreements, image rights.
- **Complexity**: L.
- **Acceptance criteria**:
  - A licensed source feeds players, roles, teams and base prices with attribution and `source` metadata.
  - Imports are idempotent and versioned; stale data is visible as stale.
  - Only licensed logos/photos are shipped, with recorded licence scope.
  - The UI never presents demo data as official.

### 14. Session and account security management

- **Value**: users cannot see or revoke sessions, change email, or delete their account.
- **Complexity**: M.
- **Acceptance criteria**:
  - Session list with device/time and individual revoke; "sign out everywhere".
  - Verified email change flow with confirmation on both addresses.
  - Account deletion with a grace period and data export (GDPR-style).
  - Optional TOTP 2FA for hosts and moderators.

### 15. Security monitoring and incident response

- **Value**: audit logs exist but nobody watches them.
- **Complexity**: M.
- **Acceptance criteria**:
  - Alerts on auth-failure spikes, 5xx rate, upload-quota rejections and unusual admin actions.
  - A written incident runbook: who is paged, how to rotate keys, how to revoke sessions, how to restore data.
  - A dependency-vulnerability review cadence (CI already runs `npm audit`).

### 16. Image pipeline and CDN

- **Value**: uploads are served from the app disk at full size, uncached by a CDN.
- **Complexity**: M.
- **Acceptance criteria**:
  - Resize/thumbnail on upload, EXIF stripped, WebP conversion.
  - Object storage + CDN with signed or public immutable URLs.
  - Existing `/uploads/...` references keep working or are migrated.

### 17. Realtime presence, notifications and mobile polish

- **Value**: a live auction is more engaging with presence ("3 managers watching"),
  push notifications for outbid/sold, and a mobile-first room layout.
- **Complexity**: L.
- **Acceptance criteria**:
  - Presence is shared across instances and degrades cleanly.
  - Outbid/sold notifications are delivered in-app without polling.
  - A PWA install path with offline shell; room controls usable one-handed.

---

### 18. Let spectators watch a live auction

- **Status**: **shipped**. `joinRoom()` checks the password outside the transaction,
  then locks the room row and re-reads its status, so a join and the start serialise:
  a non-member manager join after the start is still refused with 409, while a
  spectator join is accepted in every status and returns `late: true`. Spectators get
  no team and no purse (`server/state.js` sends `purse`/`remaining`/`spent` as `null`),
  and `db/migrations/005_spectator_guards.sql` adds a check constraint that keeps
  spectators teamless and managers team-bound. The join screen shows a spectator-only
  panel when the auction is no longer waiting. Covered by the feature suite, including
  two join/start races and a direct database-constraint check.
- **Value**: today `POST /api/rooms/join` refuses every join once the auction starts,
  so a friend who opens the link late sees "This auction has already started" and
  cannot even watch. Watching is the cheapest way to grow the room.
- **Dependencies**: none for the server rule; chat moderation for the chat side.
- **Complexity**: S.
- **Acceptance criteria**:
  - Joining as a spectator is allowed while the room is `live`, `paused` or `complete`;
    joining as a manager is still refused after the start.
  - A late spectator receives the current lot, bids, sold/unsold history and chat.
  - Spectators still cannot bid, trade, release players or change settings (covered by
    new guard assertions).
  - Late joins reuse the existing room-join path; no separate throttle was added.

### 19. Mobile-first data views instead of horizontal tables

- **Status**: **shipped** for Players, My Teams (squad, budget and auction history),
  the standalone squad screen, the Leaderboard, Analytics top buys and the Community
  lists. Below 720 px the desktop table is hidden and a labelled card list is shown; the
  two variants are mutually exclusive with `display: none`, so no action exists twice
  and the hidden one is out of the accessibility tree. Analytics' role chart keeps one
  DOM node per role and turns from columns into label/track/value rows, KPI cards wrap
  into two columns, and Community groups/events/polls stack with full-width 40 px
  actions. Remaining: there is no Community contributor ranking to convert (rankings
  live on the Leaderboard) and Analytics has no auction-history table (history is the
  My Teams tab, which already renders cards).
- **Value**: below 720 px every table keeps a 460 px minimum width and scrolls inside
  its panel, so price, points and squad columns start off-screen. Phone users are the
  majority for this audience.
- **Dependencies**: none.
- **Complexity**: M.
- **Acceptance criteria**:
  - Players, My Teams and Leaderboard render as stacked cards with a labelled value
    per row at ≤720 px (done; Analytics and Community are still tables).
  - No horizontal scrolling inside a panel at 360, 390 and 768 px on any route.
  - Desktop tables are unchanged.
  - A frontend regression test asserts the mobile markup keeps its labels (done).

### 20. Update the live room without replacing the whole screen

- **Status**: **shipped** as targeted region updates. `renderRoomState()` builds a
  stable shell once per room and patches seven regions (`roomRegion-head`,
  `-spectator`, `-team`, `-auction`, `-tabs`, `roomTabBody`, `-waiting`) only when their
  markup changed, so a poll that finds nothing new touches no DOM. Inputs are
  snapshotted and restored only for a region that changed, focus returns only when it
  was lost to the replacement (never stolen from elsewhere), and leaving a room clears
  the cache. A monotonic `S.roomSeq` discards a poll response that a newer poll or
  WebSocket push already overtook, so a stale snapshot cannot overwrite newer state;
  every auction decision stays server-side. Verified in Chromium: two real poll ticks
  kept the same chat input node, text, caret and focus, and a simulated push rewrote
  only the auction region.
- **Shipped since**: the room socket is now the primary channel. One socket per open
  room subscribes explicitly (`subscribed` ack), receives targeted pushes and stops the
  3-second poll once it is open, subscribed, synced and on the current room. Fallback
  polling resumes on any failure (connect failed, close, offline, heartbeat timeout,
  refused subscription, failed reconnects) and stops again after one authoritative
  resync. Heartbeat, bounded jittered backoff, per-action verification only when no push
  arrived, and lifecycle cleanup are in `app.js`; server-side revalidation and
  `revoked` closes are in `server/realtime.js`. Measured in Chromium: 0 room-state GETs
  in 26 s while live, 1 per 3 s in fallback, resync in 0.5–1.5 s, 0 GETs after recovery.
- **Not done**: a changed region is still re-rendered as a whole rather than field by
  field.
- **Value**: the room re-rendered its entire content on every 3 s poll and every
  WebSocket message. Typed input, focus and caret were preserved, but the churn cost
  layout work on low-end phones and interrupted text selection.
- **Dependencies**: none; the room payload already contains everything needed.
- **Complexity**: M.
- **Acceptance criteria**:
  - Only the auction panel, member list, tab counters and chat log update on a push
    (done: each is a region and untouched regions are skipped).
  - Focus, selection and scroll position survive an update (done; an open `<select>`
    dropdown still closes when its own region is rewritten).
  - Polling stops when the WebSocket is connected and resumes on disconnect (done:
    measured 0 room GETs over 26 s live and one GET per 3 s while the socket was down).
  - Existing multiplayer and frontend suites pass unchanged (done).

---

## Future major milestone — BIDVERSE LIVE

**Status: planned only. Do not implement before the P0 launch blockers and staging
readiness are complete and approved.** This milestone adds no code, schema, route,
navigation entry, provider account or paid service today. The full plan is in
[bidverse-live.md](bidverse-live.md).

**Product:** a separate, independently designed cricket live-score portal inside
the BIDVERSE ecosystem.

- **Name:** BIDVERSE LIVE
- **Tagline:** Every Match. Every Ball. Everywhere.
- **Experience:** its own homepage, live dashboard, match detail and scorecard
  pages, fixtures, results, series, search and filters, on desktop and mobile.
- **Brand:** original BIDVERSE layout, visual design and wording. Category
  inspiration is allowed; copying another platform's interface or branding is not.
- **Isolation:** the portal is read-only and separate from auctions. Auction
  routes, data and realtime channels must keep working unchanged.

**Coverage target, subject to a licensed provider:** Tests, ODIs, T20Is, ICC and
bilateral series; IPL, WPL, Ranji, Duleep, Vijay Hazare, Syed Mushtaq Ali, County,
The Hundred, BBL, Pakistan domestic and PSL, Bangladesh domestic and BPL, Sri
Lankan domestic and LPL, South African domestic and SA20, Caribbean domestic and
CPL, New Zealand domestic, and other recognised competitions where reliable data
exists. This is not a worldwide coverage claim. A competition is published only
after a recorded coverage and licence check.

**Match data, where the provider supplies it:** live score and innings, runs,
wickets and overs, current and required run rate, target and status, batting and
bowling figures, partnerships, fall of wickets, extras and totals, ball-by-ball
commentary, recent overs, result and player of the match. Every view shows the
source and last-updated time. Missing data stays missing. No score, commentary,
statistic or result is invented, and no sample data is presented as live.

### Sequence after approval

1. **Provider and licence decision.** Evaluate at least two candidates against the
   same international, franchise and domestic sample. Compare coverage, latency,
   accuracy, corrections, quota, price and written reuse rights. No purchase
   without owner approval.
2. **Read-only foundation.** Isolated cricket tables, one internal data shape and
   provider adapters. Load fixtures, results, series and scorecards from an
   approved historical source.
3. **Discovery.** Separate portal shell, homepage, fixtures, results, series,
   search and filters.
4. **Match centre.** Match detail, innings, batting and bowling tables,
   partnerships, fall of wickets and commentary.
5. **Live updates.** Leader-only fetcher, versioned WebSocket snapshots, polling
   fallback, caching, public rate limits and clear delayed/stale/unavailable states.
6. **Pilot and expand.** Start with a small licensed competition set. Add each
   competition only after its coverage and licence checks pass.

### Dependencies and architecture

- **Gate:** P0 items 1–5, browser verification, Git review, remote CI and staging
  approval.
- **Licensing:** written commercial display rights, competition list, live delay,
  caching and storage limits, scorecard and commentary rights, attribution, image
  rights, request limits and cancellation terms. Current research is in
  [cricket-data-licensing.md](../knowledge/cricket-data-licensing.md). No provider
  is selected.
- **Stack:** keep the vanilla SPA, Node.js HTTP/WebSocket server and PostgreSQL.
  No new paid service or broker without approval.
- **Boundaries:** provider adapters, cricket catalogue and match data, ingestion,
  read API, realtime updates, presentation, and search are separate modules. The
  live module cannot read or write auction tables.
- **Isolation:** the portal has its own frontend entry and navigation. It does not
  appear in the auction navigation until a later approved change.
- **Realtime:** a separate channel and match version from auction rooms. A missed
  update is repaired by one snapshot. Polling is the fallback.
- **Data integrity:** stored snapshots, source attribution, last-updated time and
  explicit coverage states. Provider outages must not become invented scores.

### Acceptance criteria

- A visitor can use BIDVERSE LIVE without an auction account.
- Auction behaviour and realtime are unchanged.
- Every published competition has a recorded licence and coverage check.
- Every match shows source, last update and LIVE/UPCOMING/COMPLETED/DELAYED/
  UNAVAILABLE state.
- No fabricated or sample-as-real cricket data is shown.
- WebSocket updates work with polling fallback and survive an update gap.
- Search, filters and scorecards are usable at 360 px and with a keyboard.
- Provider quotas, caching and public rate limits are tested.

---

## Explicitly out of scope for now

- Changing the stack (framework, TypeScript rewrite, GraphQL) — the current
  architecture is small, tested and adequate; a rewrite would delay the roadmap.
- Native mobile apps before the PWA and API are proven.
- Betting, payments or real-money prizes — they add regulatory obligations that the
  current product does not have.
- Multi-region active/active — single-region with backups is the right first step.
