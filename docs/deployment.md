# Deploying BIDVERSE

**Status: not deployed.** This repository has been built and verified locally; no public production URL exists yet. Nothing below claims otherwise. A local preview is not a deployment.

The application is two deployable pieces:

1. **API + realtime server** (Node.js, `server.js`): REST, WebSocket, auction tick, uploads, email/OAuth/AI calls.
2. **Frontend** (static SPA): can be served by the same Node process (simplest, same origin) or built for Vercel from `vercel.json`.

PostgreSQL is external in production; the bundled embedded cluster is development-only.

---

## Option A (recommended): one Node host serves everything

Everything shares one origin, so cookies, CSRF checks and `/ws` need no extra configuration.

### Render

`render.yaml` is a blueprint for the API service. It expects you to set `DATABASE_URL`, `APP_ORIGIN`, `PUBLIC_BASE_URL`, `SESSION_SECRET`, optional integration keys, and mounts a 1 GB disk for uploads at `/var/data` (`UPLOAD_DIR=/var/data/uploads`). After creating the service:

```bash
# from your machine, against the production database
DATABASE_URL='postgres://...' node scripts/migrate.mjs --seed
```

The server also applies schema and migrations on boot (idempotent), so the command above is optional but recommended before the first health check.

### Docker / any VM

For a self-hosted stack (PostgreSQL + migrations + app) use `docker-compose.yml`:
see [docker.md](docker.md) for startup, health checks, persistence, reset and the
smoke test. The single-container form below assumes an external database.

```bash
docker build -t bidverse .
docker run -d -p 3000:3000 \
  -e NODE_ENV=production \
  -e DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/bidverse?sslmode=require' \
  -e APP_ORIGIN='https://auction.example.com' \
  -e PUBLIC_BASE_URL='https://auction.example.com' \
  -e SESSION_SECRET='<long random value>' \
  -e UPLOAD_DIR=/data/uploads \
  -v bidverse-uploads:/data/uploads \
  bidverse
```

TLS reverse proxy (Nginx) must forward WebSocket upgrades:

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
location /ws {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 3600s;
}
```

---

## Option B: Vercel frontend + separate API host

`vercel.json` builds the SPA into `public/` using `scripts/vercel-build.mjs` and injects the API origin into `<meta name="bidverse-api">`. In production the build fails without `API_ORIGIN`.

1. **API host** (Render/Railway/Fly/VM): follow Option A. Set:
   - `APP_ORIGIN=https://your-app.vercel.app` — required: it is the only cross-origin allowed, it receives CORS headers, and it is accepted by the CSRF origin check.
   - `PUBLIC_BASE_URL` — preferably the API URL or the Vercel URL; it is used to build verification/reset links.
   - `NODE_ENV=production`.
2. **Vercel project**: framework preset “Other”, install `npm ci`, build command from `vercel.json`, output `public`. Environment variable:
   - `API_ORIGIN=https://your-api-host` (no trailing slash).
3. **Cookies**: over HTTPS the server issues `SameSite=None; Secure` sessions, so the Vercel origin can call the API with credentials. WebSockets connect to `wss://your-api-host/ws` (derived from the API origin) and are not subject to CORS.
4. **Uploads**: images are served from the API host (`/uploads/...`), so the SPA must use `UPLOAD_DIR` storage on that host, not on Vercel.

Vercel serverless functions cannot host this WebSocket/tick server; do not attempt to deploy `server.js` there.

---

## Database

- PostgreSQL 14+. Managed: Neon, Supabase (direct connection string), Railway, RDS, Render Postgres.
- Set `DATABASE_URL`, including `sslmode=require` where the provider demands TLS.
- Apply schema/migrations: `node scripts/migrate.mjs` (add `--seed` for demo catalogue data).
- Back up with provider snapshots or `pg_dump`, and test a restore. This repository also ships a driver-based logical backup and a restore drill (`npm run db:backup`, `npm run db:drill`) for environments without `pg_dump`; procedure, permissions, retention and RPO/RTO are in [database-recovery.md](database-recovery.md). A local drill is not a managed backup service.
- Optional hardening: enable the restricted role from `scripts/rls-setup.sql` and read [rls.md](rls.md). The API layer remains authoritative either way.

---

## Uploads

- Stored on disk under `UPLOAD_DIR` with random names; only PNG/JPEG/WebP up to `MAX_UPLOAD_BYTES` (1.5 MB) are accepted. The declared media type must match the real file signature.
- **Access policy (migration 008)**: avatars and community post images are `public` — any visitor, including an anonymous one, may fetch the unguessable URL, because they appear on shared profile/feed surfaces. Every other upload is `private`: only its signed-in owner may read it, and private responses are `Cache-Control: private, no-store`. A missing row or a foreign name returns the same 404. The full rationale is in [limitations.md](limitations.md) and `server/uploads.js`.
- Use a persistent volume (Render disk, Fly volume, EBS) — container-local disk is lost on redeploy.
- No CDN, virus scanning or EXIF stripping is included; put the API behind a WAF/CDN if that matters to you.
- `DELETE /api/me/avatar` and re-uploads remove the previous file and refund the quota; deleting a post removes its image. Reserve storage is released when any upload fails.
- Upload volume backup/restore is separate from the database; treat it as user data.

---

## Email (verification and password reset)

Without a provider, the server logs only a masked recipient and the subject — never the link or token. Outside production the link is returned as `devLink` when `ALLOW_DEV_LINKS=1`; in production that flag is forced off. Configure one of:

- **Resend**: create an API key, verify your sending domain, set `RESEND_API_KEY` and `MAIL_FROM="BIDVERSE <no-reply@yourdomain.com>"`.
- **Generic HTTP API**: `EMAIL_API_URL` (accepts JSON `{from,to,subject,text}` with a bearer token) and `EMAIL_API_KEY`.

Check `GET /api/health` → `features.email`. There is no delivery queue or retry; a provider failure is reported to the caller. Automated coverage of the provider contract (mocked) and the manual live checklist are in [provider-testing.md](provider-testing.md).

---

## Google sign-in

1. Google Cloud Console → APIs & Services → Credentials → Create OAuth client ID (Web application).
2. Authorized redirect URI: `https://YOUR_PUBLIC_BASE_URL/api/auth/google/callback`.
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and make sure `PUBLIC_BASE_URL` is the exact public origin (the callback URL is built from it).
4. `GET /api/auth/providers` → `{ "google": true }`. Only a **verified** Google email is accepted; accounts are matched by verified email and an existing password account with the same address is linked. A new Google user gets a generated username. Live verification steps: [provider-testing.md](provider-testing.md).

---

## AI Analyst (RAG and bounded agent)

The AI Analyst works without a provider. With no `OPENAI_API_KEY`/`AI_API_KEY` it runs in labelled demo mode: deterministic answers over cited records, zero model calls, zero cost. This is the default and is safe for a free deployment.

To use a provider, set `OPENAI_API_KEY` (optionally `AI_MODEL`, `AI_BASE_URL` for an OpenAI-compatible `/chat/completions`). Set the budgets: `AI_MAX_ITERATIONS`, `AI_MAX_TOKENS`, `AI_DAILY_CALLS`, `AI_DAILY_TOKENS`, `AI_DAILY_COST_USD`, and the shared `AI_RATE_LIMIT`/`AI_IP_LIMIT`. The status endpoint (`GET /api/ai/status`) reports demo/provider, model, embeddings, tools and limits without exposing a key. `GET /api/health` → `features.ai` still indicates whether a provider key exists; the AI page does not depend on it.

Embeddings default to free local hashed vectors. `EMBEDDING_PROVIDER=openai` enables neural embeddings and sends chunk text to that endpoint; set `EMBEDDING_API_KEY`/`EMBEDDING_MODEL` and review the provider's data terms. There is no pgvector requirement: vectors are jsonb and cosine runs in Node over a bounded candidate set.

Only selected evidence and aggregate facts are sent to a model: no emails, sessions, chat or other users' private rows. The analyst has read-only tools and cannot bid, trade or change data. Every run is audited in `ai_runs`; daily usage is tracked in `ai_usage`. See [ai-architecture.md](ai-architecture.md).

---

## Scaling and timers

- The 500 ms tick is driven by whichever instance holds the PostgreSQL advisory lock (`server/leader.js`). If the leader dies, its connection closes, the lock releases, and another instance takes over.
- Room row locks (`select … for update`) prevent double sales even if two ticks overlap.
- **Room fan-out is shared through PostgreSQL `LISTEN/NOTIFY`** (`server/bus.js`, design in [realtime.md](realtime.md)). Each instance holds one `LISTEN bidverse_rooms` connection; a committed room change bumps `rooms.rev`, pushes to local sockets, and is republished to every other instance, which rebuilds the authoritative per-viewer snapshot. No broker is required.
- **Budget one extra PostgreSQL connection per instance** for `LISTEN`, on top of the pool (`PG_POOL_MAX`, default 20). With 4 instances that is 4 listener connections + up to 80 pool connections; set the pool and the server's `max_connections` accordingly, and keep a few connections spare for migrations and the rate-limit sweeper.
- **Notifications are hints, not a queue.** A missed message is repaired by the room version: the client heartbeat (20 s) compares it and fetches one authoritative snapshot, and a reconnecting listener re-pushes every locally subscribed room. A lost notification therefore costs latency, never correctness. Do not add logic that assumes every NOTIFY arrives.
- **Schema and migrations are serialised** by a PostgreSQL advisory lock in `server/db.js`, so several instances can start together (or restart) without a DDL deadlock. The first boot on an empty database also seeds inside that lock.
- **Graceful shutdown** (`SIGTERM`): the server stops the timer tick, closes the listener and WebSocket server, releases the advisory-lock leadership and ends the pool. Under a load balancer, send `SIGTERM` and allow ~10 s for `/ws` clients to reconnect elsewhere; the SPA retries with jittered backoff and resumes polling meanwhile.
- A restarted instance reconnects its listener automatically with backoff (500 ms → 10 s) and repushes the rooms it has subscribers for. No manual step is needed after a database restart.
- **Sticky sessions are recommended, not required**: any instance can serve a room. WebSocket upgrades must be proxied with HTTP/1.1 and a read timeout longer than the 20 s client heartbeat (see the nginx block above).
- `GET /api/health` is a liveness check and reports `realtime.listening`; `GET /api/ready` is the readiness check (database probe plus listener state, 503 when the database is unreachable). See [observability.md](observability.md).

### Distributed rate limits and upload quotas

- Every limit is enforced through PostgreSQL (`server/ratelimit.js`, migration
  `007_distributed_limits.sql`): one atomic upsert per check into `rate_limits`, keyed by
  `scope:sha256(subject)` — no raw IP, username, e-mail or token is stored. All instances
  therefore share one budget; **`RATE_LIMIT_SALT` must be identical on every instance**
  (empty by default) or counters will not match.
- Covered: login (per IP and per account), registration, e-mail verification, password
  reset (per IP and per address), room creation, bidding (per manager and per IP, both
  room-scoped), chat (per manager and per IP, room-scoped), uploads (per account and per
  address) and community posting/commenting. Defaults and windows are in
  [.env.example](../.env.example); a 429 carries `Retry-After` and `RateLimit-*` headers.
- Account- and IP-scoped rules are checked together, so rotating one of the two does not
  reset a budget. Bid and chat limits are scoped to a room, so a busy auction cannot
  exhaust another room's allowance.
- Upload storage is shared through `upload_usage` (one row per account plus a `global`
  row). A reservation is a transaction with a guarded upsert, so two concurrent uploads
  cannot both take the last slot; a failed or rejected upload releases it, and deleting
  an avatar or a stored image refunds it.
- During a database outage the limiter logs and falls back to a **process-local** counter
  with the same rule, and uploads fail with 503. Protections degrade, they are never
  silently switched off. Expired buckets are swept every 60 s by every instance, so the
  table stays bounded.
- Behind a reverse proxy set `TRUST_PROXY=1`, otherwise every client shares one address
  bucket. Do not enable it if clients can reach the app directly.

### Rate-limit response headers

A request can be counted against two rules at once (account and address, for
example). The headers describe **one** rule: the most restrictive applicable one,
measured by the lowest remaining/limit ratio. They never add or average different
budgets, which would overstate what is left.

| Header | Meaning |
| --- | --- |
| `RateLimit-Limit` | limit of the governing rule |
| `RateLimit-Remaining` | remaining requests for that rule |
| `RateLimit-Reset` | seconds until that rule's window ends |
| `RateLimit-Policy` | `limit;w=windowSeconds` (IETF draft format, no rule name) |
| `Retry-After` | on 429 only: seconds from the blocking rule that resets first |

Headers carry no username, e-mail, IP address, rule name or bucket id. This is
the IETF `RateLimit` header-field shape with one documented choice: a single
governing policy per response. Example (account rule of 2 per 600 s is stricter
than the 1000-per-window IP rule):

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 587
RateLimit-Limit: 2
RateLimit-Remaining: 0
RateLimit-Reset: 587
RateLimit-Policy: 2;w=600
Content-Type: application/json

{"error":"Too many requests. Try again later.","retryAfter":587}
```

The header correctness across two instances is tested by `npm run test:headers`.

---

## Production checklist

- [ ] `NODE_ENV=production`, `DATABASE_URL`, `APP_ORIGIN`, `PUBLIC_BASE_URL`, `SESSION_SECRET` set.
- [ ] `METRICS_TOKEN` set, `/api/internal/metrics` reachable only from the scraper (never public), `LOG_LEVEL` and `INSTANCE_ID` set.
- [ ] Probes: liveness on `/api/health`, readiness on `/api/ready`; alerts from [monitoring/alerts.yml](monitoring/alerts.yml) wired to a human.
- [ ] Metrics scraped from every instance; dashboard imported from [monitoring/grafana-dashboard.json](monitoring/grafana-dashboard.json).
- [ ] HTTPS terminated; `/ws` upgrade proxied; `X-Forwarded-Proto` forwarded.
- [ ] `node scripts/migrate.mjs` run against the production database; `GET /api/health` is 200.
- [ ] `APP_ORIGIN` exactly matches the browser origin (scheme + host), or mutations will be rejected with 403.
- [ ] `UPLOAD_DIR` on a persistent volume and writable by the process; `UPLOAD_RATE_LIMIT` suits your traffic.
- [ ] Email provider configured and a verification email received; Google/AI keys only if wanted. Complete the live checklist in [provider-testing.md](provider-testing.md).
- [ ] AI: decide demo or provider, set the AI budgets and rate limits, and decide whether neural embeddings are allowed to receive chunk text. The AI Analyst works in demo mode without any key.
- [ ] Run `npm run test:ai` against a staging database; it starts its own server and a local mock provider (no paid call).
- [ ] Backups configured **and a restore executed into a separate database**; retention and RPO agreed ([database-recovery.md](database-recovery.md)). The local drill is 47/47 but is not a managed-service test.
- [ ] DNS points at the load balancer/proxy; certificate renewal is automated; HSTS considered after HTTPS is stable.
- [ ] Every instance shares the same `UPLOAD_DIR` (network volume or object-backed mount), not container-local disk.
- [ ] Session cookie is `Secure` on the real HTTPS origin (check DevTools → Application → Cookies).
- [ ] Rollback image/commit and pre-deploy backup are identified and reachable.
- [ ] `npm run db:drill` and the browser logout/cache test were run against this release; `npm run test:browser` still needs Playwright installed.
- [ ] `RATE_LIMIT_SALT` identical on every instance; `PG_POOL_MAX` and PostgreSQL `max_connections` sized for one LISTEN connection plus the pool per instance.
- [ ] Distributed limits reflect your traffic (start from `.env.example`: 30 logins/5 min per IP, 10 per account/15 min, 60 bids/min per manager per room, 30 uploads/h per account, 50 MB and 200 files per account).
- [ ] A reverse-proxy rate limit / WAF is still worthwhile for unauthenticated floods (static assets, `/api/health`); application limits cover the sensitive endpoints listed above.
- [ ] PostgreSQL `max_connections` accounts for one LISTEN connection per instance plus each pool's `max`.
- [ ] `/api/health` on every instance reports `realtime.listening: true` after a database restart; `/api/ready` returns 200.
- [ ] No secrets in the repository, client bundle or logs.
- [ ] Promote staff with `update users set role='moderator' where username='…';`.
- [ ] Verify the live origin in a browser: register, verify email, create a room, two sessions bid, pause/resume, trade, upload an image.

- [ ] `TRUST_PROXY=1` only if a reverse proxy you control overwrites `X-Forwarded-*`.

### Production configuration check (executed)

A second instance was started locally with `NODE_ENV=production`, `TRUST_PROXY=1`,
`APP_ORIGIN`/`PUBLIC_BASE_URL=https://bidverse.example`, a `SESSION_SECRET`,
`METRICS_TOKEN`, and `ALLOW_DEV_LINKS=1` to prove the development shortcuts are off:

| Check | Result |
| --- | --- |
| `/api/health`, `/api/ready` | 200, listener connected, database reachable |
| Session cookie over forwarded HTTPS | `HttpOnly; SameSite=None; Secure; Max-Age=604800` |
| Logout deletion cookie | `SameSite=None; Secure; Max-Age=0` (mirrors creation) |
| Registration with `ALLOW_DEV_LINKS=1` in production | 201, response contains **no** `devLink` |
| `/api/internal/metrics` without a token | 401; with `Bearer $METRICS_TOKEN` 200 |
| `features` in `/api/health` | `{email:false, google:false, ai:false}` with no provider keys set |

This proves the production code path starts and refuses development defaults; it does
not replace a real HTTPS deployment.

### Rollback

1. Keep the previous image/commit and the last known-good environment variables.
2. Deploy the previous image (do **not** reverse a migration that has already run;
   migrations in this repository are additive).
3. Point `DATABASE_URL` at the same database; if the new release changed data, restore
   the pre-deploy backup into a new database and verify it before switching.
4. Run `/api/health` and `/api/ready`, then a smoke test: sign in, open a room, load an
   avatar and a private image. Check `server_shutdown_forced` and 5xx rates in the logs.
5. Roll forward with a fix; do not run two schema versions against one database for
   longer than the deploy window.

Not included: DNS, TLS certificates, a hosted monitoring stack, alert delivery, CDN
and a managed backup service. The application-side observability (structured logs,
metrics, liveness/readiness) is implemented and tested; Prometheus rules and a
Grafana dashboard are provided as configuration but have not been deployed. A
reproducible two-instance load test and a backup/restore drill are included and their
measured results are in [testing.md](testing.md). The prioritized plan is in
[roadmap.md](roadmap.md).

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request on Node.js 20 and 22:

1. `npm ci` from the lockfile.
2. Lint: `npm run lint`.
3. Fresh database: `npm run migrate -- --seed`, then `npm run migrate` against a throwaway PostgreSQL 16 service container. The seed runs first so the repeated player-stat backfill in migration 002 finds the seeded players.
4. Start the server on `127.0.0.1:3000` and wait for `GET /api/health`.
5. API and integration tests: `npm test`.
6. Multiplayer tests: `npm run test:multiplayer`.
7. Feature tests: `npm run test:features`.
8. Row Level Security tests: `npm run test:rls`.
9. Security guard regression tests: `npm run test:guards`.
10. Provider tests against a local mock: `npm run test:providers`.
11. Frontend regression tests: `npm run test:frontend`.
12. Multi-instance cluster tests: `npm run test:cluster` on ports 3111 and 3112.
13. Distributed limits and upload quotas: `npm run test:distributed` on ports 3121 and 3122.
14. Anonymous image access and upload security: `npm run test:images`.
15. Rate-limit header correctness across two instances: `npm run test:headers` on ports 3141 and 3142.
16. Observability (logs, metrics, health, readiness): `npm run test:observability`.
17. Operational recovery: `npm run test:recovery` on port 3171.
18. AI knowledge and agent: `npm run test:ai` on port 3161.
19. Backup and restore drill: `npm run db:drill`.
20. Production build: `API_ORIGIN=http://127.0.0.1:3000 npm run build` (the same static build Vercel runs).
21. Dependency audit: `npm audit --omit=dev --audit-level=high`.
22. Install Playwright Chromium: `npm install --no-save playwright` and `npx playwright install --with-deps chromium`.
23. Browser regression (desktop and mobile): `node scripts/test-p0-browser.mjs`, with screenshots written to `/tmp/p0-browser-shots` so the committed evidence is not overwritten.

No repository secrets are required: the database is a disposable service container, the provider suite runs against a local mock, and each integration is otherwise exercised through its unconfigured path. A workflow run proves the code builds and the suites pass; it is not a deployment.

```bash
gh workflow run CI --ref <branch>   # or push / open a pull request
```
