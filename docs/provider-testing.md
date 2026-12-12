# Provider testing: mocked versus real

BIDVERSE talks to four external providers: an email API (Resend or a generic HTTP
API), Google OAuth, and an OpenAI-compatible AI endpoint. None of them can be
verified from CI without credentials, and CI must never spend money or send mail.

`npm run test:providers` therefore runs the real application code against a local
mock HTTP server that speaks the same contracts. It proves BIDVERSE handles every
response shape correctly; it does **not** prove the real provider accepts our
requests.

## What is mocked (automated, no credentials, no network)

`scripts/test-providers.mjs` starts one local mock server and:

**Email**
- a successful send is reported as sent, with `from`/`to`/`subject`/`text` and the bearer key
- HTTP 500 is reported as a failure with the status
- a timeout is reported as `Provider timed out`
- an unreachable host is reported as `Provider unreachable`
- no transport configured is reported as `sent: false` (never a fake success)
- the Resend code path is exercised separately (`RESEND_API_KEY` + `RESEND_API_URL`)
- failure logs never contain an API key

**Verification and reset tokens**
- a verification token works once and cannot be replayed
- requesting a new verification email invalidates the previous token
- an expired token (forced by updating `auth_tokens.expires_at`) is refused
- a token cannot be used for the other purpose (verify token on reset, and vice versa)
- reset changes the password, invalidates sessions, rejects replay, and the old password stops working
- an unknown email gets the same response and no link
- the verification link uses `PUBLIC_BASE_URL`

**Google OAuth**
- `/api/auth/google/start` redirects to the configured authorization endpoint with a signed state cookie (HttpOnly, scoped to the callback)
- a valid callback creates a verified account with the provider subject
- the token exchange sends the client id, secret and exact redirect URI
- a replayed authorization code is refused
- a state that does not match the cookie, a missing state cookie and a tampered signature are refused
- a cancelled consent screen and a missing code are refused
- token endpoint 4xx, timeout and non-JSON responses produce 502/504
- userinfo 5xx, timeout, non-JSON and missing email produce 502/504
- an unverified Google email cannot sign in and cannot be linked (403)
- a Google login links to an existing password account with the same verified email

**AI analytics**
- missing `OPENAI_API_KEY` returns the documented 503 naming the variable
- success returns the trimmed provider text and the configured model
- provider 500 and 429 become 502 with the status in the message
- non-JSON, missing choices and empty text become 502
- a timeout becomes 504
- an unreachable host becomes 502
- the prompt contains only squad aggregates, never the key
- error messages and server logs never contain the key

**Unconfigured integrations**
- `/api/auth/providers` reports all three as disabled
- Google start/callback return the documented 503 messages
- registration reports the email as undelivered and only exposes a development `devLink`

This suite runs on every CI build.

## What needs real credentials (manual, not run in CI)

Do these once per environment (preview and production). Record the results; do not
claim them passed without doing them.

### Email delivery

1. Set `RESEND_API_KEY` and a verified `MAIL_FROM` (or `EMAIL_API_URL` + `EMAIL_API_KEY`).
2. `GET /api/health` → `features.email: true`.
3. Register a new account with a real address you can open.
4. Confirm the email arrives, the sender is correct, and the link points at `PUBLIC_BASE_URL`.
5. Open the link: the account becomes verified (`GET /api/me` → `email_verified: true`).
6. Open the same link again: it must show an error, not verify twice.
7. Request a password reset, receive it, reset, and confirm the old password no longer works.
8. Request a reset for an address that does not exist: no email arrives, same response.
9. Check the provider dashboard: exactly the messages you expected were sent (no duplicates).

### Google sign-in

1. In Google Cloud Console create an OAuth client of type "Web application".
2. Authorized redirect URI: `https://<PUBLIC_BASE_URL>/api/auth/google/callback` (exact match).
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`; `GET /api/auth/providers` → `google: true`.
4. Sign in with a Google account you control. It creates a verified BIDVERSE account.
5. Sign out, sign in again: the same BIDVERSE account is reused (no duplicate).
6. Register a password account with the same address, then use Google sign-in: it links to that account.
7. Cancel the consent screen: the app returns to sign-in with an error, no session.
8. Tamper with the `state` query parameter in the callback URL: rejected.
9. Sign in with a Google account whose email is not verified (rare): rejected with the "not verified" error.

### AI analytics

1. Set `OPENAI_API_KEY` (and `AI_MODEL` if not `gpt-4o-mini`); `GET /api/health` → `features.ai: true`.
2. Buy at least one player in an auction, open Analytics, generate insights.
3. Check the response is about the squad numbers shown and contains no invented statistics.
4. Temporarily set an invalid key: the endpoint returns 502/503 with a clear message and no key in the response or logs.
5. Check provider usage: exactly one request per click.

## Safety rules for these tests

- Never commit keys or paste them into the repository, CI configuration or logs.
- Use test/sandbox keys where the provider offers them; AI calls cost money.
- Do not add provider keys as GitHub Actions secrets expecting CI to call the providers:
  the suites only assert the unconfigured and mocked paths.
- Provider keys belong in the host's secret store (Render/Fly/Compose `.env` that is
  not committed). See [deployment.md](deployment.md).

## Result of the automated suite in this build

`npm run test:providers` → **73 passed, 0 failed** (mocked provider only).
No real provider account was configured while building this repository, so the
manual checks above remain unperformed for this build.
