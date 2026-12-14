# Known limitations

This file tracks what the build genuinely does **not** do, so nothing is presented as finished when it is not. The eleven features that were previously missing are now implemented (email verification/reset, Google sign-in, RLS, room passwords, pause/resume/next, spectators, trading, custom leagues, uploads, AI analytics, timer leadership). What follows are the remaining gaps and their practical consequences.

## Not deployed

- **No public production deployment exists.** The app has been verified locally against the preview origin only. Deployment requires your accounts/credentials; see [deployment.md](deployment.md).
- CI exists (`.github/workflows/ci.yml`: lint, schema/migrations, all fourteen suites, the backup/restore drill, static build, dependency audit) but has not run on GitHub yet: this repository has no remote. The app now emits structured logs, metrics and liveness/readiness; a hosted Prometheus/Grafana stack, log aggregation, alert delivery, DNS and TLS certificates are still not configured. See [observability.md](observability.md).
- The Docker Compose stack is documented with a smoke test, but **Docker was not available in the build environment**, so it has not been started. See [docker.md](docker.md).

## Accounts and email

- **Email delivery requires a provider.** With `RESEND_API_KEY` (or `EMAIL_API_URL`/`EMAIL_API_KEY`) verification and reset emails are sent. Without one, the server logs only a masked recipient and the subject (never the link or token); outside production the link is returned as `devLink` when dev links are enabled.
- **Links need a public origin behind a proxy.** Verification and reset links are built from `PUBLIC_BASE_URL`/`APP_ORIGIN`. When neither is set the request's `Host` header is used; behind a proxy that rewrites `Host` to an internal address (as the preview proxy does) the emailed link points at an unreachable host such as `http://10.90.0.8:3000`. Set both variables in every proxied environment, or `TRUST_PROXY=1` when the proxy also overwrites `X-Forwarded-*`. The server warns about this in production only.
- There is no delivery queue, retry or bounce handling; a provider failure is surfaced to the caller.
- **Accounts are usable without a verified email.** Verification is informational today; it is not required to host, bid, trade or post, and there is no "resend after N hours" throttling beyond the auth rate limit.
- **No email change flow**: an account's email is fixed after registration (no `PATCH /api/me` email route).
- Google is the only OAuth provider. Accounts are linked by verified email; there is no manual link/unlink UI and no account-deletion flow.
- Password reset revokes all sessions, which also signs the user out on other devices (intended, but worth knowing).
- **Provider flows are verified against a local mock, not the real services.** Email delivery, Google OAuth and AI responses were not exercised with real credentials while building this repository; the manual checklist is in [provider-testing.md](provider-testing.md).

## Database access and RLS

- RLS policies exist for `users`, `sessions`, `rooms`, `room_members`, `room_lots`, `bids` and `messages` and are verified against a non-owner role.
- **The application still connects as the schema owner by default**, and owners bypass RLS unless `FORCE ROW LEVEL SECURITY` is used (which would break the server's own queries without per-transaction `set_config`). API-layer authorization is therefore the authoritative control. Adopting `scripts/rls-setup.sql` is documented but not enabled by default.
- Community, league, player and audit tables have no RLS policies.
- No column encryption at rest beyond the database provider's guarantees; session tokens are hashed, room passwords are scrypt-hashed.

## Realtime and scaling

- **Room fan-out is shared through PostgreSQL `LISTEN/NOTIFY`** (see [realtime.md](realtime.md)). Every instance holds one `LISTEN` connection, and a committed room change on any instance reaches sockets on every other instance. The channel carries only a room code, a version and a random origin id.
- **NOTIFY is a hint, not a queue.** A missed notification is repaired by the room version: the 20 s client heartbeat reports the current `rev`, a mismatch triggers one authoritative snapshot, and a rejoining listener re-pushes every locally subscribed room. Worst case without a socket: the change is visible after one heartbeat (up to ~20 s) or immediately when the listener reconnects. Millisecond-level delivery is not guaranteed, only convergence.
- **A duplicated or malformed notification cannot corrupt state.** The pushed snapshot's version always comes from the database, not the payload, and duplicate versions are not re-sent. Writes are unaffected because the publish statement runs on the pool, not on the listener connection.
- **Multi-instance startup needs the bootstrap lock.** Two instances applying schema and migrations at the same moment previously deadlocked; `server/db.js` now holds a PostgreSQL advisory lock for schema/migrations/seed. Instances still must share one database, and the first boot of an empty database is serialised.
- **Limits are shared through PostgreSQL, but a database outage degrades them.** Auth, registration, password reset, room creation, bidding, chat, uploads and community posting are counted in a `rate_limits` table (one atomic upsert per check, one row per bucket) and upload storage is counted in `upload_usage`, so N instances share one budget. If the database cannot answer, the limiter logs a line and enforces the same rule with a **process-local** counter: requests are never unchecked, but during an outage each instance has its own allowance and the shared state cannot be updated. Uploads themselves fail while the database is down (503) because ownership and quota are stored there.
- **The limiter is a fixed window, not a sliding one.** A caller can send up to twice the limit across a window boundary (for example 10 logins just before the boundary and 10 just after). This is the usual fixed-window trade-off; a sliding log would need one row per request.
- **Bucket keys are hashed subjects** (`sha256(salt|subject)` truncated), so the table stores no raw IP, username, e-mail or token. This also means buckets cannot be inspected by address; only counts and expiry are visible.
- **`RATE_LIMIT_SALT` must match on every instance** or counters will not be shared. It exists for test isolation and is empty by default.
- **Per-address limits assume the proxy is configured.** `X-Forwarded-For` is honoured only with `TRUST_PROXY=1`; without it every request from behind a proxy shares one address bucket, and with it a misconfigured proxy lets a client pick its own bucket.
- **WebSocket frames are capped at 64 KiB and compression is disabled.** The pre-authentication queue is bounded at 16 frames; a flood is closed with code 1009. Large messages are not supported by design; the protocol carries only small JSON frames.
- Presence dots and typing indicators are not implemented at all.
- The advisory lock guarantees one tick leader, but it is not a job queue; a leader crash is recovered when another instance retries (sub-second in practice).
- **Polling is fallback-only.** A healthy, subscribed and synced socket stops the 3-second room poll completely; a browser run measured 0 room-state requests in 26 s while the auction advanced two lots on pushes. Fallback polling costs one request per client every 3 seconds (~20/min) and runs only while the socket is connecting, reconnecting, offline, refused or stale.
- **Heartbeat interval bounds how fast a dead socket is noticed.** The client pings every 20 s and counts the socket dead when no frame has arrived for 45 s (two missed pings); the server also protocol-pings every 30 s and revalidates the session and room membership at that point. Until that check lands, a revoked or expired session can keep an already-open socket for up to ~30 s (every subsequent push also revalidates and revokes on a 403).

## Auction and trading

- Room rules cover purse, squad size, increment, timer, visibility, password and league caps. There is no per-sport composition rule (minimum bowlers, role quotas) and no retention list.
- **The league minimum is checked before completion.** If any manager has fewer than `min_squad` players, the room does not complete: the host gets an error naming each short squad and the room stays live. Such a room has no more lots, so the host must start a new auction with a feasible minimum. Leagues without a minimum complete as before.
- **Host actions run one at a time, with a bounded wait.** Start, Pause, Resume and Next player disable every host control until the action's snapshot is applied, so a rapid second click cannot send a second `next` and skip a player. Next player no longer asks for confirmation in a modal dialog; the button says "Moving…" instead. A reply that belongs to a room the host has already left is ignored.
- **A silent host action is reconciled, never resent.** After 12 seconds without a response the client refreshes the room and compares the revision, lot and status. If nothing moved it says the action did not reach the server; if anything moved it says the outcome is uncertain and asks the host to check the current player, because the lot timer can advance a lot on its own. If the refresh also fails, the controls stay locked and the message asks for a page reload. The action itself is never retried automatically.
- **A blocked room hides the host Pause and Next player controls.** Once the server reports `completion.blocked` with `completion.atEnd`, the room screen shows only the explanation and the recovery actions (new auction, My Teams, home). The controls return when a fresh auction starts. The server still refuses `next` on a short squad, so the hidden button is not the only guard.
- **Auction modes are a server allowlist.** Mini, Mega, Custom and Practice are accepted and normalised; any other string is refused. **Auction modes differ by lot count, not by regulation.** Practice draws 6 players, Mini 12, Mega and Custom the whole sport pool, and the host purse/squad/increment/timer apply in all of them. "Legends Upgrade" and "Challenge Auction" had no separate rule set, so they were removed from the room picker; rooms already created with those labels keep their stored string. There are no retention lists, no per-sport role quotas.
- Lots advance automatically and can be skipped by the host; there is no bidding war "going once/twice" announcement or anti-snipe extension.
- **A spectator can never become a manager mid-auction.** A late joiner watches with no team or purse, and a spectator may take a team only while the room is still waiting. After the start there is no host-authorized promotion flow: new managers need a room that has not started.
- **Trading** supports direct offers (player + fee), accept/reject/cancel, purse/squad/league validation and row-locked execution. It does **not** support counteroffers, trade windows/expiry, multi-player swaps, or trades while the auction is live. Trade history is limited to the 40 most recent offers per manager per room.
- A trade fee only moves purse room between the two managers via the lot price; there is no separate wallet or instalments.
- Release removes the sold lot entirely (no unsold/re-auction history for that player).
- No undo for a settled lot or a completed trade.

## Demo catalogue data

- **WPL 2027 is hidden from the catalogue.** Its teams are men's IPL franchises and its player pool is men's data, so it cannot stand for a women's league. The league row is kept for old rooms, but it is not listed and new rooms cannot use it.
- **The football competitions are demos.** Premier League 2027, La Liga Draft 2027 and Champions League Draft use fictional clubs. They carry a DEMO label in the league list, league page, auction setup, room, My Teams, Profile room list, Analytics and the AI room selector, and their descriptions say they are not the real competitions.
- **Every player statistic is sample data.** The values are the same for each player in a sport and are labelled DEMO on the player page. Prices are illustrative. No authentic licensed statistics are loaded.
- **Migration 010 is additive and has no down migration.** The columns are safe to leave in place, but rolling the application back before this release makes the old code ignore `is_listed` and `is_demo`, so WPL 2027 becomes visible again and the DEMO labels disappear. Roll forward, or keep this release, after applying 010.

## Custom leagues

- A custom league uses the seeded franchises of the chosen sport (optionally filtered server-side); there is no UI to create franchises, kits or crests.
- No fixtures, standings, seasons, points tables or multi-round auctions — a "league" is a rule container for rooms.
- Deleting or editing a custom league is not exposed (only creation), and rooms keep a reference to it.

## Uploads

- Images only (PNG/JPEG/WebP), 1.5 MB, stored on local disk under `UPLOAD_DIR`; no CDN, image resizing, EXIF stripping, virus scanning or moderation queue.
- Used for profile photos and community post images; there is no gallery, cropping UI or post editing. Deleting a post removes its image and refunds the quota.
- Upload endpoints are authenticated and limited by shared counters (`UPLOAD_RATE_LIMIT` per account, `UPLOAD_IP_LIMIT` per address) and shared storage quotas (`UPLOAD_USER_FILES`, `UPLOAD_USER_BYTES`, `UPLOAD_TOTAL_FILES`, `UPLOAD_TOTAL_BYTES`).
- **Public versus private images (migration 008).** Avatars and community post images are *public*: any visitor, including an anonymous one, may fetch the random `/uploads/<name>` URL because they appear on shared profile and feed surfaces. All other uploads are *private*: only their signed-in owner may fetch them, and the response is `private, no-store`. A private URL cannot be guessed into access, and a file with no database row is never served. There are no signed URLs, expiry, referrer checks or hot-link prevention for public files; treat a public image URL as shareable.
- **Storage is local disk, so a shared quota does not make uploads multi-host safe.** With two instances behind a load balancer, a file written on instance A is not on instance B's disk unless `UPLOAD_DIR` is a shared volume. The quota and visibility rows are shared; the bytes are not.
- **An already-painted private image stays visible in the current DOM until navigation.** No browser can retract pixels it has drawn. After logout, any new request (reload, Back, direct URL, `force-cache`, new `<img>`) is refused with 404 `no-store`, and no production screen keeps a private upload in the DOM after logout. Verified in Chromium; see [qa-review.md](qa-review.md) pass 5.

## AI analytics and AI Analyst

- The legacy `/api/analytics/insights` endpoint requires `OPENAI_API_KEY` (or `AI_API_KEY`); otherwise it returns 503 and its button is hidden. The new AI Analyst does **not** require a key; it runs in clearly labelled demo mode.
- **Demo mode is not a language model.** It extracts and calculates from cited records with fixed rules. It is useful for testing the pipeline and for a free deployment, but it does not interpret like an LLM.
- **The default embedding is local hashed vectors, not neural semantics.** Neural embeddings require `EMBEDDING_PROVIDER=openai` and were **not tested against a real provider**. With local vectors, retrieval is keyword-led; unrelated questions correctly return insufficient evidence.
- **No pgvector.** Cosine similarity runs in Node over at most 400 accessible chunks. The current corpus is small; this is not a vector-database scale claim. Above 400 chunks the query reads the newest accessible chunks first, so older documents can fall out of the candidate set. A production corpus needs pgvector or a keyword-prefiltered two-stage index.
- **Daily token and cost caps reserve before the call.** A run reserves 5,000 prompt tokens plus the maximum completion; with the default 60,000-token cap about ten runs fit, even though the call ceiling is 60. This is deliberate to stop concurrent overspend, but it makes tokens the practical limit.
- **No global provider concurrency limit, queue or retry budget.** Per-account and per-address limits cap a single caller; many accounts can still call one provider at once. There is no background job system.
- **No real provider verification.** The provider path is tested against a local mock. Real model quality, latency and cost are unmeasured. A provider failure is returned as `status: provider_failed` with citations retained and no model text.
- **Player statistics are illustrative demo data**, not official records. The source, answer and UI label them as such. Public IPL/league pages are reference summaries, not licensed data feeds.
- **No multi-turn conversation, user document upload, background re-index or semantic cache.** Each analysis is one request; ingestion happens at boot or through an admin call.
- **The AI cannot change data.** It has no bid/trade/release/post tool. Proposed actions are non-executable and require confirmation. If mutation tools are added later, a confirmation flow and server-side revalidation are mandatory.
- **Knowledge freshness depends on stored dates.** Room history is regenerated on a room-scoped retrieval; public files change only on deployment or an admin update.
- Responses are labelled by evidence type (`historical_fact`, `statistical_estimate`, `ai_opinion`) and carry citations. A model answer that fails validation is replaced by a deterministic extract; unvalidated model text is never shown.

## Community

- No post editing, image gallery, group chat/messages, moderation queue UI, notifications for replies, or engagement ranking.
- Reports are stored and duplicates blocked; moderators can delete posts (roles are promoted via SQL). No report triage UI.
- Polls are single-choice, one vote per user, creator/moderator closable; no deadlines, multi-select or anonymity.
- Events are simple registrations with a capacity; no calendar integration, reminders or cancellation notices.

## Frontend

- Vanilla SPA (`app.js`), no framework, TypeScript, bundler or component tests. The static check is syntax/reference only.
- No automated accessibility audit; keyboard focus states and ARIA labels exist but have not been formally tested with a screen reader.
- **Room updates are region-level, not field-level.** A poll or push rewrites only the regions whose markup changed (auction panel, head, team panel, tabs, tab body, waiting line), so a poll that finds nothing new touches no DOM and typed chat text, focus and caret survive. A changed region is still rebuilt as a whole: an open `<select>` dropdown inside it closes, and a membership change rewrites the head and team regions. Polling now runs only as fallback (connect, reconnect, offline, refused or stale socket); a confirmed live room issues no periodic room GET. The room header shows the channel state (`● Live`, `⟳ Reconnecting`, `Polling`, `Offline`).
- **Analytics and Community no longer scroll sideways below 720 px.** Top buys renders labelled cards, the role chart becomes label/track/value rows, and Community groups, polls and events stack as cards; the desktop tables and row layouts are unchanged. There is still no Community contributor ranking (rankings live on the Leaderboard) and Analytics has no auction-history table, so those lists do not exist to convert.
- The room screen has one `<h1>` and honours `prefers-reduced-motion`; its tab counters and online dot are the only decorative text markers.
- Above 900 px the sidebar and topbar are sticky; below that both are static so a wrapped multi-row header cannot overlap the content.
- No offline mode, service worker or PWA install.
- Player statistics, base prices and event copy are labelled demo/illustrative data, not official records.
- No official team or league logos and no real player photographs; see [assets.md](assets.md).

## Observability gaps

- Structured logs and the metrics endpoint are implemented and tested; **no monitoring stack, dashboard deployment or alert delivery exists**. Prometheus alert rules and a Grafana dashboard are provided as untested configuration in `docs/monitoring/`.
- Metrics are per process and in memory: a restart resets counters, and nothing aggregates instances except the Prometheus scrape itself.
- No log sampling, rotation or shipping; the local disk can fill if stdout is redirected to a file without rotation.
- The readiness probe checks database connectivity, the notification listener and that the upload directory is writable, but it does not verify that a real file can be written and read back.

## Security caveats

- Application rate limiting covers register/login/reset, room creation, bidding, chat, uploads and community posting, shared across instances through PostgreSQL. Response headers describe the single most restrictive applicable rule (see [deployment.md](deployment.md#rate-limit-response-headers)). Add a proxy-level limiter for public traffic.
- No 2FA, no device/session management UI, no security-event notifications to users.
- CSRF protection relies on JSON content type + origin checks (no per-form CSRF tokens); this is appropriate for a JSON-only API but not a substitute for review.
- `npm audit --omit=dev --audit-level=high` runs in CI, but there is no automated dependency-update bot or scheduled audit outside CI. The dependency surface is deliberately tiny (`pg`, `ws`, `embedded-postgres`).
