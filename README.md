# BIDVERSE — The Sports Auction Arena

BIDVERSE is a multi-sport player-auction platform for cricket, kabaddi and football. It is a real full-stack application: a browser SPA, an authenticated HTTP + WebSocket server, PostgreSQL, server-authoritative auctions, trading, custom leagues, uploads and a community area.

Every page reads data from PostgreSQL, and every auction decision (bids, timers, sold/unsold, purses, squads, trades) is made by the server.

> **Deployment status:** this build runs locally and has been verified locally. It has **not** been deployed to a public URL from this environment. See [docs/deployment.md](docs/deployment.md) for the verified deployment path and what still needs your accounts/credentials.

## Implemented features

| Area | Status |
| --- | --- |
| Home, Auctions, My Teams, Leagues, Players, Analytics, Leaderboard, Community | Working, each with its own layout and real data |
| Registration / login / logout, server-side sessions, roles | Working (scrypt, hashed session tokens, HttpOnly cookies) |
| Email verification | Working; delivery needs a mail provider (dev shows the link) |
| Password reset | Working, single-use hashed tokens, invalidates all sessions |
| Google sign-in | Implemented OAuth 2.0 code flow; enabled by `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` |
| Room creation: public/private, invite code + link, optional room password | Working (scrypt-hashed passwords, never returned by the API) |
| Live multiplayer auction with WebSocket push + polling fallback | Working, server-authoritative, cross-instance via PostgreSQL `LISTEN/NOTIFY` |
| Host controls: start, pause/resume, manual next player | Working; pause freezes the lot timer |
| Spectator mode | Working: watch and chat without a team, bids refused by the server |
| Bids, increments, purse, squad and league limits, sold/unsold | Working, validated inside a database transaction |
| Player trading between managers | Working, with purse/squad/league-rule re-validation on accept |
| Custom league creation with squad rules | Working; uses the seeded franchises of the chosen sport |
| Profile photos and community post images | Working: magic-byte validation, 1.5 MB limit, served with `nosniff` |
| Post-auction release/refund | Working when the auction is not live |
| Analytics + AI insights | Deterministic analytics always; optional legacy AI text when a provider is set |
| AI Analyst: RAG, citations, ten modes, bounded agent | Working; runs in labelled demo mode with no key, provider mode when configured. Read-only, no auction mutation tools |
| Leaderboard, notifications, player catalogue with demo stats | Working, computed from the database |
| Community posts/likes/comments/report/delete, groups, polls, events, audit log | Working |
| Row Level Security policies | Applied and verified against a non-owner role (see [docs/rls.md](docs/rls.md)) |
| Multi-instance auction timers | PostgreSQL advisory-lock leader; one instance drives timers |
| Responsive dark UI | Verified at 390, 768 and 1440 px with no horizontal overflow |

Remaining gaps are listed honestly in [docs/limitations.md](docs/limitations.md).

## Quick start (local)

Requirements: Node.js 20+ and network access for the first `npm install`.

```bash
npm install
npm start
```

Open http://localhost:3000 and register. The server starts an embedded PostgreSQL cluster in `.pgdata/` on port 54329, applies `db/schema.sql`, every file in `db/migrations/`, and seeds leagues/franchises/players when the teams table is empty.

Using your own PostgreSQL:

```bash
export DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/bidverse'
node scripts/migrate.mjs --seed   # optional: apply + seed explicitly
npm start
```

### Quick start with Docker Compose

```bash
cp .env.docker.example .env   # set SESSION_SECRET and POSTGRES_PASSWORD
docker compose up -d --build  # PostgreSQL + migrations + app on http://localhost:3000
docker compose ps             # app healthy, migrate exited 0
```

The stack uses named volumes for PostgreSQL data and uploads (separate from
`.pgdata/` and `.uploads/`), runs the existing migration script, and supports the
HTTP API, SPA and WebSocket routes. Full operations, backup, reset and the smoke
test are in [docs/docker.md](docs/docker.md).

Docker is not installed in the environment where this build was produced, so the
Compose stack has not been started here; run the documented smoke test before
relying on it.

### Environment variables

Copy `.env.example`. Everything is optional for local development; production needs at least `DATABASE_URL`, `NODE_ENV=production`, `APP_ORIGIN`, `PUBLIC_BASE_URL` and `SESSION_SECRET`.

| Variable | Purpose |
| --- | --- |
| `PORT`, `HOST` | HTTP bind (default `3000`, `0.0.0.0`) |
| `DATABASE_URL` | PostgreSQL connection; unset uses embedded PostgreSQL |
| `APP_ORIGIN` | Public SPA origin: CORS allow-list and cross-origin request validation |
| `PUBLIC_BASE_URL` | Base URL used in verification/reset links (defaults to `APP_ORIGIN`) |
| `SESSION_SECRET` | Signs OAuth state cookies |
| `TRUST_PROXY` | Trust `X-Forwarded-Proto`/`X-Forwarded-Host` from your proxy (default off) |
| `UPLOAD_DIR`, `MAX_UPLOAD_BYTES` | Upload storage and size limit (default `.uploads`, 1.5 MB) |
| `UPLOAD_RATE_LIMIT`, `UPLOAD_WINDOW_MS`, `UPLOAD_IP_LIMIT` | Upload frequency per account (30/hour) and per address (60/hour) |
| `UPLOAD_USER_FILES`, `UPLOAD_USER_BYTES`, `UPLOAD_TOTAL_FILES`, `UPLOAD_TOTAL_BYTES` | Shared storage quotas per account and globally (200 files / 50 MB, 10000 files / 5 GB) |
| `AUTH_RATE_LIMIT`, `AUTH_RATE_WINDOW_MS`, `AUTH_ACCOUNT_LIMIT` | Per-IP auth throttle (30/5 min) and per-account login budget (10/15 min) |
| `BID_RATE_LIMIT`, `CHAT_RATE_LIMIT`, `ROOM_CREATE_LIMIT`, `POST_RATE_LIMIT` | Per-account limits for bidding (60/min per room), chat (20/min per room), room creation (40/hour) and community posting (20/hour) |
| `PG_POOL_MAX` | Database pool size per instance (default 20) |
| `RATE_LIMIT_SALT` | Optional namespace for hashed rate-limit buckets; must match on every instance (empty by default) |
| `RESEND_API_KEY`, `MAIL_FROM` | Email delivery (or `EMAIL_API_URL` + `EMAIL_API_KEY`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in |
| `OPENAI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` | Optional AI provider; without a key the AI Analyst uses labelled demo mode |
| `AI_DEMO_MODE`, `AI_MAX_ITERATIONS`, `AI_DAILY_CALLS`, `AI_DAILY_TOKENS`, `AI_DAILY_COST_USD` | AI budgets: force demo, iteration/time/token/cost caps |
| `AI_RATE_LIMIT`, `AI_IP_LIMIT` | Shared AI request limit per account (30/hour) and per address (60/hour) |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_API_KEY` | `local` hashed vectors (free default) or `openai` neural embeddings |
| `EMAIL_TIMEOUT_MS`, `OAUTH_TIMEOUT_MS`, `AI_TIMEOUT_MS` | Provider request timeouts (defaults 10 s / 15 s / 20 s) |
| `RESEND_API_URL`, `GOOGLE_AUTH_URL`, `GOOGLE_TOKEN_URL`, `GOOGLE_USERINFO_URL` | Optional endpoint overrides, used by the mocked provider suite |
| `TICK_LEADERSHIP` | Advisory-lock timer leadership (default on) |

Unconfigured integrations are disabled explicitly in the UI/API instead of pretending to work.

## Architecture

```
index.html, app.js, styles.css, pages.css   browser SPA (vanilla ES2020, no build step)
server.js                                   static + API + WebSocket + auction tick + uploads
server/api.js                               routing, validation, CORS/CSRF, auth flows
server/auth.js                              scrypt hashes, hashed session tokens, cookies
server/auction.js                           rooms, bids, pause/resume/next, lot resolution
server/trade.js                             player trading with league-rule validation
server/state.js                             room/team/player/analytics/leaderboard serializers
server/community.js                         posts, likes, comments, groups, polls, events, audit
server/realtime.js                          authenticated WebSocket subscriptions + room versions
server/bus.js                               cross-instance LISTEN/NOTIFY fan-out and recovery
server/tokens.js, mailer.js, oauth.js       verification/reset tokens, email, Google OAuth
server/uploads.js                           image validation + storage + serving
server/ai.js                                optional legacy AI analytics (no fabricated fallback)
server/ai/knowledge.js                      provenance, chunking, embeddings, access-filtered retrieval
server/ai/provider.js                       OpenAI-compatible call, timeouts, cost estimate
server/ai/agent.js                          ten modes, bounded loop, validation, audit
knowledge/*.md                              public/app sources with front-matter provenance
server/leader.js                            PostgreSQL advisory-lock tick leadership
server/config.js                            environment parsing + production warnings
db/schema.sql, db/migrations/*.sql          schema, features, RLS policies
scripts/migrate.mjs                         production migration runner
scripts/vercel-build.mjs                    static frontend build for split hosting
scripts/test-guards.mjs                     security-guard regressions on isolated server instances
scripts/test-providers.mjs                  email/Google/AI against a local mock provider
docker-compose.yml, Dockerfile             self-hosted stack: PostgreSQL + migrate + app
.github/workflows/ci.yml                    GitHub Actions: lint, all suites, build, audit
```

### Data model highlights

- Core: `users`, `sessions`, `auth_tokens`, `teams`, `players`, `leagues`, `league_teams`, `rooms`, `room_members`, `room_lots`, `bids`, `messages`, `trades`.
- Community: `community_posts` (with `image_path`), `community_comments`, `community_likes`, `community_reports`, `community_groups`, `community_group_members`, `community_polls`, `community_poll_options`, `community_poll_votes`, `community_events`, `community_event_registrations`, `achievements`, `audit_logs`.
- AI: `knowledge_documents` (provenance + visibility), `knowledge_chunks` (text, jsonb embedding, full-text index), `ai_runs` (audit), `ai_usage` (daily budgets).

AI design, sources, cost controls and limitations: [docs/ai-architecture.md](docs/ai-architecture.md). Competitive research and auction workflow: [docs/competitive-analysis.md](docs/competitive-analysis.md), [docs/auction-workflow.md](docs/auction-workflow.md).
- `room_lots` is the single source of truth for ownership: `pending`, `sold` (buyer + price) or `unsold`. A lot cannot be sold twice because it is updated once inside a transaction holding `select … for update` on the room.

## Auction and trading rules (server-enforced)

- Only the host starts the auction, changes settings, pauses/resumes, skips a lot, or removes a player.
- Joining is locked once the room is live; teams are unique per room; password-protected rooms verify a scrypt hash.
- A bid must be ≥ base price and ≥ previous bid + room increment; a manager cannot outbid themselves.
- Purse, squad size and league caps (max squad, max overseas) are checked in the same transaction as the bid.
- Spectators are room members with `member_role='spectator'` and no team; every bid route re-checks the role.
- Pause stores the remaining milliseconds and freezes the lot; resolution skips paused rooms.
- Manual "next player" settles the current lot immediately, then advances or completes the auction.
- Trading is available when the auction is not live/still running; accept re-checks ownership, receiver purse, both squad limits and league rules inside a row-locked transaction.
- A 500 ms tick resolves expired lots. A PostgreSQL advisory lock selects one tick leader across instances; room row locks prevent duplicate sales.
- Reconnecting clients re-subscribe with their session cookie and receive the current state; 3 s polling is the fallback.
- A room change committed on any instance is pushed to every instance through PostgreSQL `LISTEN/NOTIFY`. Each push carries the persisted `rooms.rev`; a client that sees a gap, or a heartbeat that reports a different version, fetches one authoritative snapshot. See [docs/realtime.md](docs/realtime.md).

## Security summary

- scrypt password hashing with per-password salt; dummy comparison on unknown logins to equalise timing.
- Session tokens are random 32-byte values; only a SHA-256 hash is stored in the database.
- Cookies are `HttpOnly`, `SameSite=Lax` (or `SameSite=None; Secure` over HTTPS for split hosting).
- Mutations require a JSON content type and a same-origin (or configured `APP_ORIGIN`) `Origin`; CORS is limited to `APP_ORIGIN`.
- Auth endpoints are rate-limited per IP; the counter is bounded and expires.
- Uploads are validated by magic bytes, size-limited, quota-limited per account, stored under random names and served with `nosniff`; path traversal is rejected, and a community post may only reference an upload that really exists.
- Static hosting is an allowlist (SPA shell, its bundle and `/images`); source, migrations, `.env` files and deployment configs return 404.
- Every privileged action is checked server-side; moderation actions are written to `audit_logs`.
- RLS policies exist for user/room/bid/message tables and are verified with a restricted role. The API layer remains authoritative because the app connects as the table owner by default — see [docs/rls.md](docs/rls.md).
- Secrets are read from the environment only; nothing is committed.

More detail: [docs/security.md](docs/security.md).

## Tests

```bash
npm test                  # HTTP API + auction integration (102 assertions)
npm run test:multiplayer   # two independent sessions over WebSocket (34 assertions)
npm run test:features      # every new feature (106 assertions)
npm run test:rls           # RLS policies with a non-owner role (10 assertions)
npm run test:guards        # the six security guards, isolated server configs (79 assertions)
npm run test:providers     # email/Google/AI against a local mock provider (73 assertions)
npm run test:frontend      # SPA helpers against a fake document, no browser (202 assertions)
npm run test:cluster       # two backend processes, one database, LISTEN/NOTIFY (80 assertions)
npm run test:distributed   # shared limits and upload quotas across two processes (46 assertions)
npm run test:images        # anonymous image access and upload security (55 assertions)
npm run test:headers       # rate-limit headers across two processes (34 assertions)
npm run test:observability # logs, metrics, health and readiness (60 assertions)
npm run test:recovery      # killed connections and process restart (27 assertions)
npm run test:ai            # AI knowledge and agent, demo mode + local mock (66 assertions)
npm run lint               # syntax + inline-handler reference checks
npm run build              # static SPA build into public/ (needs API_ORIGIN in production)
npm run test:all           # all fourteen suites in sequence
```

The first four suites need the server on `http://127.0.0.1:3000` (`BASE_URL`
overrides); `test:guards` and `test:providers` start their own short-lived server
instances. All of them need a PostgreSQL database (`DATABASE_URL`). No provider
credentials are used: the provider suite runs against a local mock. `test:frontend`
needs neither a server nor a database. Exact results, what is mocked and what still
needs real credentials are recorded in [docs/testing.md](docs/testing.md) and
[docs/provider-testing.md](docs/provider-testing.md); the independent review and
browser session are in [docs/qa-review.md](docs/qa-review.md).

GitHub Actions runs the same commands on every push and pull request: [`.github/workflows/ci.yml`](.github/workflows/ci.yml). It provisions a throwaway PostgreSQL service container, so no secrets are required for lint, tests, build or the dependency audit.

## Documentation

- [Testing](docs/testing.md)
- [Realtime architecture (cross-instance)](docs/realtime.md)
- [Code review and browser QA](docs/qa-review.md)
- [Provider testing (mocked vs real)](docs/provider-testing.md)
- [Docker Compose](docs/docker.md)
- [Deployment](docs/deployment.md)
- [Roadmap](docs/roadmap.md)
- [BIDVERSE LIVE future plan](docs/bidverse-live.md)
- [Security](docs/security.md)
- [Row Level Security](docs/rls.md)
- [Known limitations](docs/limitations.md)
- [Assets and logo policy](docs/assets.md)
- [`.env.example`](.env.example)
