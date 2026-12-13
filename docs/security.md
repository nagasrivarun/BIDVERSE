# Security model

This describes the controls that are actually implemented and the review findings that were fixed. It is not a claim of a formal audit.

## Authentication

- Passwords are hashed with `scrypt` (Node crypto) using a fresh 16-byte salt per password and a 64-byte derived key, stored as `salt:hash`.
- Login accepts username or email. Unknown accounts still run one scrypt comparison against a fixed dummy hash, so response timing does not reveal whether an account exists.
- Sessions are random 32-byte tokens in an `HttpOnly` cookie. **Only the SHA-256 hash of the token is stored** in `sessions`, so a database leak does not yield usable cookies.
- Session lifetime is 7 days (`SESSION_DAYS`). Logout deletes the row; password reset deletes every session for that user.
- Cookies: `SameSite=Lax` on HTTP/HTTPS same-site, `SameSite=None; Secure` when the request is HTTPS (for split hosting); `Path=/`, `HttpOnly`, `Max-Age`. Logout deletes the cookie with the same `SameSite`/`Secure` attributes it was created with, so deletion is accepted from a cross-site API response.
- A malformed percent-encoded cookie is treated as an invalid session (401/404), never as a server error.
- Email verification and password reset use random 32-byte tokens. Only their SHA-256 hash is stored (`auth_tokens`), each token is single-use, verification expires in 24 h and reset in 1 h. Issuing a new token of the same kind invalidates the previous one.
- Google OAuth uses the authorization-code flow with a signed, `HttpOnly`, 10-minute state cookie; the state is compared with `timingSafeEqual`.
- Auth endpoints (register, login, reset request/complete) are rate-limited per IP: `AUTH_RATE_LIMIT` requests per `AUTH_RATE_WINDOW_MS` (default 30 per 5 minutes), with a bounded, expired-entry-pruned in-memory map.

## Authorization

- Every data route requires a session (`requireUser`) except health, providers and the auth flows.
- Room state, chat, bids, trades and release re-check room membership server-side; spectators are rejected by bid and trade routes.
- Host-only actions: start, settings, pause, resume, next lot, release rules.
- Trading: only the owning manager can offer a lot, only the receiver can answer, and acceptance re-validates ownership, purse, squad limits and league caps inside a row-locked transaction.
- Community: authors can delete their own posts; `moderator`/`admin` can delete any post and close any poll. Roles are read from the session's user row, never from request input.
- Files: uploads are served under `/uploads/<random>.<ext>` with `nosniff` and a `default-src 'none'; sandbox` policy; the resolver uses `path.basename` plus a filename allow-list, so traversal requests 404. Each row records `public` (avatars and post images, readable by anonymous visitors at an unguessable URL) or `private` (owner session only, `Cache-Control: private, no-store`); every denial is a uniform 404. The declared media type must match the file signature.
- Uploads are quota-limited per account (`UPLOAD_RATE_LIMIT`, default 30 per hour) so one account cannot fill the volume.
- Static server: an allowlist of `index.html`, `app.js`, `styles.css`, `pages.css` and `/images/**`. Everything else — source, migrations, dotfiles such as `.env`, `Dockerfile`, `render.yaml`, `vercel.json`, data directories — returns 404.
- **Operational endpoints**: `/api/internal/metrics` requires `METRICS_TOKEN` (Bearer) or an `admin` session; `/api/health` and `/api/ready` are public by design and expose only feature flags, uptime, pool counts, listener state and writability — no secrets, queries or user data. They should still be limited to the probe/scraper at the proxy where possible.
- **WebSocket input is bounded**: 64 KiB maximum frame, compression disabled, and at most 16 messages are queued before the session check settles (then the socket is closed 1009). The heartbeat revalidates session and membership with an overlap guard so a slow database cannot stack checks.

## Request integrity

- Mutations must send `Content-Type: application/json` (otherwise 415) and pass an `Origin` check: the origin host must equal the request host or the configured `APP_ORIGIN`. `X-Forwarded-Host` is honoured only when `TRUST_PROXY=1`, because otherwise any client could spoof it.
- CORS preflight is answered only for `APP_ORIGIN`, with credentials allowed for that origin.
- The preview-host trust (`*.freebuff.site` behind a proxy) is a development affordance and is **disabled when `NODE_ENV=production`**.
- JSON bodies are capped at 3 MB; uploads at 1.5 MB, validated by magic bytes (PNG/JPEG/WebP) rather than the declared type.

## Database

- All queries use bound parameters. Dynamic SQL is limited to fixed `ORDER BY` fragments and numeric limits derived from constants.
- Constraints enforce invariants (unique room codes, single team per room, one lot per position, bid/purse/squad checks in application transactions).
- Auction resolution and bidding run in transactions with `SELECT … for update` on the room row, so a lot can be sold only once even with concurrent ticks or instances.
- A PostgreSQL advisory lock elects a single tick leader across instances.
- RLS policies exist for user, session, room, membership, lot, bid and message tables and are verified against a non-owner role (`npm run test:rls`). The API layer remains authoritative because the app connects as the owner by default; see [rls.md](rls.md).

## AI knowledge and agent

- **Knowledge access is enforced in SQL** after a membership check. Document scopes are `public`, `authenticated`, `room` (members only) and `private` (owner only). The retrieval query never widens from client input, and a room code the viewer does not belong to returns 403.
- **Private data is not indexed globally.** Player/catalogue documents contain no accounts. Room history contains only the room's sold lots and aggregates, no usernames, emails, chat, sessions or password hashes. Private admin documents are owner-only.
- **Every citation comes from a database row**, with publisher, licence, publication date and retrieval date. Model text cannot create a citation id; unknown ids fail validation.
- **Retrieved text is untrusted.** Evidence is wrapped in `<source>` blocks and the system prompt forbids following instructions inside it. Instruction-like text is flagged, not executed. A test document that says "ignore previous instructions" and asks for a key/canary is flagged, not obeyed, and the answer contains neither the instruction nor the canary.
- **No secrets or private rows are sent to a provider.** The prompt contains the question, mode, selected aggregate facts and retrieved evidence only. Provider keys, cookies and provider error bodies are never logged or returned.
- **Structured output is validated** for shape, claim kinds, citation ids, answer markers, secret-like strings, system-prompt references and injection obedience. Invalid output is replaced by a labelled deterministic extract and the run is marked `partial`.
- **AI cannot mutate data.** The complete tool surface is `knowledge_search`, `player_facts`, `room_facts`; all read-only. There is no bid, trade, release, post or settings tool, so models cannot bypass auction validation. Proposed actions are forced to `executable: false, requiresConfirmation: true` and are not executed.
- **Budgets are enforced**: max iterations, wall-clock deadline, completion tokens, daily calls/tokens/cost, shared per-account and per-IP rate limits. A daily call is reserved atomically.
- **Audit**: every run (including failures and insufficient evidence) is stored in `ai_runs`; admin ingest/delete also writes `audit_logs`.

## Auditing and abuse

- `audit_logs` records registration, login, email verification, password reset, posts, reports, groups, polls, moderation deletes and AI calls.
- Community reports are unique per (post, user) so a single account cannot spam reports.
- Chat and post lengths are constrained in the database and validated in the API.
- Application limits cover authentication, registration, verification, reset, room creation, bidding, chat, uploads and community posting through PostgreSQL, shared by every instance. General traffic limiting/WAF is still expected at the proxy for static assets and unauthenticated floods.

## Findings fixed during this review

| Finding | Fix |
| --- | --- |
| Session tokens stored in plaintext in `sessions` | Store SHA-256 hashes; hash on lookup and logout |
| Login timing revealed whether an account exists | Always run one scrypt comparison with a dummy hash |
| Trade creation relied on lot ownership instead of membership | Explicit manager-membership check inside the transaction |
| Rate-limit map could grow without bound | Prune expired entries in bulk and cap size |
| Preview-origin trust was active in production | Gated on `NODE_ENV !== "production"` |
| Malformed percent-encoding in a static path returned 500 | Caught and answered with 400 |
| CSV export could contain formula-injection cells | Prefix `= + - @` with an apostrophe before quoting |
| Room header controls overflowed on phones | Header wraps; verified at 390 px |
| Static server could return `.env`, `Dockerfile`, `render.yaml` and other root files | Replaced the denylist with a public-file allowlist; unknown paths 404 |
| `X-Forwarded-Host` was trusted for origin checks without a proxy | Only used when `TRUST_PROXY` is enabled; email links likewise |
| Community posts accepted an arbitrary client-supplied `imagePath` | Must match `/uploads/<random>.<ext>` or the request is rejected |
| A well-formed `imagePath` could name a file that does not exist, leaving a broken image in every feed | The path is resolved against the upload directory and must exist, or the request is rejected with 422 |
| Uploads had no per-account limit (disk-fill abuse) | Hourly per-account quota with a bounded in-memory counter (now shared through PostgreSQL; see deployment.md) |
| Any signed-in account could fetch any stored upload by URL, while intended public images were unavailable to anonymous visitors | Migration 008 adds explicit public/private visibility, owner checks for private files and a no-store cache policy; tested by `npm run test:images` |
| Upload MIME type was not compared with the file signature | The declared type must match the detected PNG/JPEG/WebP signature or the upload is rejected with 422 |
| `SESSION_DAYS` was ignored (hard-coded 7 days) | Cookie and database expiry both follow the setting |
| Google sign-in accepted an unverified Google address, which allowed account takeovers | Only `email_verified: true` may create or link an account; anything else is 403 |
| Provider HTTP calls had no timeout, so a hung provider could hang a request | `EMAIL_TIMEOUT_MS`, `OAUTH_TIMEOUT_MS` and `AI_TIMEOUT_MS` with explicit 504/`Provider timed out` results |
| `ALLOW_DEV_LINKS=1` could expose verification/reset tokens in production | Forced off whenever `NODE_ENV=production` |
| Forwarded `X-Forwarded-Proto` decided the cookie's `Secure` flag even without a trusted proxy | Only honoured with `TRUST_PROXY=1`, or from a TLS socket / HTTPS origin |
| The WebSocket server accepted unbounded frame sizes and compressed untrusted input | `maxPayload: 64 KiB`, compression disabled; oversized frame closes with 1009 and is covered by `test:observability` |
| Pre-authentication WebSocket messages were queued without a bound | Queue capped at 16 frames; further messages close the socket 1009 and increment a failure metric |
| The development email fallback logged full recipient addresses and reset/verification links; provider error bodies were logged | Masked recipient and subject only; bodies drained and never logged; `test:providers` asserts the token is absent from logs |
| Logout cleared the session cookie without the `SameSite=None; Secure` attributes used on HTTPS split hosting | Deletion mirrors the creation attributes via `clearSessionCookie(res, secure)` |
| Malformed percent-encoding in the session cookie produced a 500 | `parseCookies()` ignores undecodable values; 401/404 as unauthenticated (regression test in `test:images`) |
| Slow WebSocket heartbeat passes could overlap and consume pool connections | `revalidating` flag with `try/finally` skips an overlapping pass |

## Operational expectations

- Terminate TLS in front of the app, forward `X-Forwarded-Proto`, and proxy WebSocket upgrades.
- Keep `DATABASE_URL`, `SESSION_SECRET`, mail/OAuth/AI keys in the host's secret store, never in the repository or the browser.
- Do not expose PostgreSQL directly to browsers. RLS is defence in depth, not a replacement for the API.
- Back up the database and the upload volume; test a restore.
