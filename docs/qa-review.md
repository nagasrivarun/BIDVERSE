# Independent review, browser QA and follow-up planning

This file records six review passes. The latest (pass 6, AI intelligence layer) was performed
on branch `freebuff/72ceeff9fac22dbea7c90141` starting from commit `a614640`, with the
fixes described below. It covers the repository as it actually is: a vanilla SPA
(`app.js`), a Node HTTP/WebSocket server (`server.js`, `server/*.js`), PostgreSQL
(`db/schema.sql`, `db/migrations/*.sql`) and the test suites in `scripts/`.

Every result in this file was produced during the review. Nothing is reported as
verified that was not run, and the gaps are listed at the end.

---

## 1. Findings

Severity: **Critical** (data loss, auth bypass, money-like loss), **High** (breaks a
core flow for some users), **Medium** (breaks a flow in a specific situation or
deployment), **Low** (polish, semantics, hygiene).

### High

#### H1. The room screen discarded whatever the user was typing every three seconds

- **Where**: `app.js` — `renderRoomState()` (whole `#app` replaced) driven by
  `startPolling()` (`setInterval(..., 3000)`) and by every WebSocket `room` message.
- **Reproduce**: open a room, switch to the Chat tab, type a message, wait three
  seconds without touching the keyboard, then press Send. The input is empty.
  The same happens to a half-filled trade form (player/fee) and to the bid-timer
  setting.
- **Evidence**: filling `#chatinput` with `hello there, typing a message` and reading
  it back after 4 s returned `""`; the trade form's fee field went through as `0`
  because the value had been cleared before the click.
- **Impact**: messages are lost mid-typing and a trade can be submitted at the wrong
  fee — the highest-impact usability defect found.
- **Correction**: `roomInputSnapshot()` / `restoreRoomInputs()` capture the value,
  focus and caret of every named control inside `#app` before the innerHTML swap and
  restore them afterwards. Both are plain functions so they are unit-tested against a
  fake document (`scripts/test-frontend.mjs`).
- **Verified**: the same browser test now keeps `this text must survive the 3s poll`
  and the caret position, and the message sends correctly.

#### H2. Squads and "you hold the highest bid" were decided by display name

- **Where**: `app.js` (squad list, trade form, bid button state, `bidFromPlayer()`);
  `server/state.js` returned `buyer`/`bidderName` but not the user id.
- **Reproduce**: two managers with the same display name (allowed — display names are
  not unique) join one room. Each sees the other's purchased players in "Your squad",
  and once one of them holds the top bid the other's Bid button disappears with
  "You hold the highest bid", so they cannot bid at all.
- **Impact**: wrong squad contents and a blocked bidding flow for legitimate accounts.
- **Correction**: the room payload now carries `decided[].buyerId` and
  `auction.bidderId`; the SPA compares those ids (`d.buyerId === me.userId`,
  `a.bidderId === me.userId`) instead of names.
- **Verified**: `npm test` asserts both fields, and `test:frontend` fails if the
  display-name comparisons come back.

### Medium

#### M1. Community posts could point at an upload that does not exist

- **Where**: `server/community.js` — `createPost()` only validated the *shape*
  `/uploads/<name>.(png|jpg|webp)`.
- **Reproduce**: `POST /api/community/posts` with
  `{"imagePath":"/uploads/anything.png"}` returned 201 and the feed rendered a broken
  image for everyone.
- **Evidence**: three such posts existed in the development database and produced
  `404 /uploads/valid-*.png` on the Community page — the only failed requests seen in
  the browser.
- **Impact**: permanent broken images in a shared feed; a trivial way to make the page
  look broken; the guard suite itself polluted the database this way.
- **Correction**: `createPost()` now resolves the referenced file through
  `uploads.resolveUpload()` and returns 422 when no such upload exists. The guard test
  uploads a real PNG first, then references it, and a new assertion covers the
  missing-file case. The three polluted development rows were deleted.

#### M2. Behind a proxy, emailed links pointed at an internal address

- **Where**: `server/config.js` — `absoluteUrl()` falls back to the request's `Host`
  when neither `PUBLIC_BASE_URL` nor `APP_ORIGIN` is set.
- **Reproduce**: run behind a proxy that rewrites `Host` to the upstream address and
  omit both variables. Request a password reset: the link is
  `http://10.90.0.8:3000/?reset=…`, which no user can open (observed in the browser as
  `ERR_CONNECTION_REFUSED` after clicking the development link).
- **Impact**: verification and password-reset links are dead in exactly the
  deployments (preview, hosted, container) where they matter most.
- **Correction**: configuration, not code — `APP_ORIGIN` and `PUBLIC_BASE_URL` must be
  set to the public origin in every proxied environment (or `TRUST_PROXY=1` when the
  proxy overwrites `X-Forwarded-*`). With both set, the link became
  `https://<public-origin>/?reset=…` and the reset flow completed. Documented in
  [limitations.md](limitations.md) and kept as a P0 acceptance criterion in
  [roadmap.md](roadmap.md); the server already warns about it in production.
- **Verified**: full reset journey through the UI after setting the variables.

#### M3. A spectator cannot join an auction that has already started

- **Where**: `server/auction.js` — `joinRoom()` rejects every join with 409
  "This auction has already started", before the `spectate` branch.
- **Reproduce**: start an auction, then open its invite link in a third account and
  press "Watch as spectator" → 409 toast, no room.
- **Impact**: nobody can watch a live auction they were not already in; for a
  spectator-facing product this is a missing capability rather than a bug in an
  existing one.
- **Status**: **fixed** (roadmap item 18). `joinRoom()` now verifies the password
  outside the transaction, then locks the room row with `SELECT … FOR UPDATE` and
  re-reads its status, so a join and `startAuction()` serialise. A spectator join is
  accepted in every status and returns `late: true`; a non-member manager join after
  the start is still refused with 409. Spectators receive no team and no purse, the
  database enforces the invariant with a check constraint, and the join screen shows a
  spectator-only panel instead of the team picker. Re-verified end to end in Chromium
  and covered by the feature suite, including join/start races.

#### M4. Mobile navigation was a strip with a hidden scrollbar

- **Where**: `styles.css` `@media(max-width:900px)` — `.sidenav{overflow-x:auto;
  scrollbar-width:none}` plus `.nav-item{flex:none}`.
- **Reproduce**: 390×844. Only "Home" is visible; Auctions…Community sit off-screen
  with no affordance that more exists (measured: nav items right edge at 416–508 px in
  a 390 px viewport).
- **Impact**: most of the product is undiscoverable on a phone, which is the primary
  device for the audience.
- **Correction**: at ≤900 px the nav wraps (`flex-wrap:wrap`, `.nav-item` sized to a
  quarter of the row, a third at ≤560 px); the sidebar and topbar stop being sticky so
  the taller header cannot overlap the content.
- **Verified**: at 768, 390 and 360 px all eight destinations are inside the viewport,
  `sidenav.scrollWidth === clientWidth` (nothing to scroll sideways), and the sidebar
  bottom equals the topbar top (no overlap).

#### M5. Analytics and Community still scrolled sideways on a phone

- **Where**: `app.js` `renderAnalytics()` and `renderCommunity()`, `pages.css`
  (`.panel{overflow-x:auto}`, `.dt{min-width:460px}`).
- **Reproduce**: 390×844, Analytics → the Top buys table starts off-screen and the role
  chart squeezes into a 150 px column; Community → group, poll and event rows keep a
  desktop row layout with a 46 px action button.
- **Impact**: the two screens the audience opens most on a phone hid their right-hand
  columns and gave small tap targets.
- **Correction**: Top buys renders a labelled `.data-card` list below 720 px (desktop
  table kept, both mutually exclusive with `display:none`), the role chart turns from
  columns into labelled rows using one `--v` CSS custom property instead of duplicated
  markup, KPI values wrap, and Community groups/events/polls become stacked cards with
  full-width 40 px actions. AI insights only render when a provider is configured.
- **Verified**: measured in Chromium at 1440, 1280, 768, 720, 600, 430, 390 and 360 px:
  `scrollWidth − innerWidth ≤ 0` on every width, table visible at 720 and above, cards
  from 600 down, no clipped chart labels.

#### M6. The room panel was replaced wholesale on every poll

- **Where**: `app.js` `renderRoomState()` — one `app.innerHTML = …` assignment per poll
  tick (3 s) and per WebSocket push.
- **Reproduce**: 390×844 room, type half a chat message, wait one poll: the text, caret
  and focus survived the snapshot/restore helper, but the DOM, scroll position and
  screen-reader context around the input were replaced ~20 times a minute.
- **Impact**: layout churn on low-end phones, interrupted text selection, and any
  assistive technology lost its place in the panel.
- **Correction**: the room builds a stable shell once per room and patches seven
  regions (`roomRegion-head`, `-spectator`, `-team`, `-auction`, `-tabs`, `roomTabBody`,
  `-waiting`) only when their markup changed, so a poll that finds nothing new touches
  no DOM at all. Inputs are restored only inside a region that changed, focus returns
  only when it was lost to the replacement, actions stay inline handlers (no listener
  can stack) and a monotonic `S.roomSeq` discards a poll response overtaken by a newer
  poll or socket push.
- **Verified**: in Chromium, two real poll ticks left the same `#chatinput` DOM node,
  its text, caret (5–9) and focus intact; a simulated auction push rewrote only the
  auction region (chat node identity unchanged) while the live region announced the
  new lot; a deliberately stale poll did not overwrite the newer state.

### Low

| # | Finding | Where | Status |
| --- | --- | --- | --- |
| L1 | 22 form controls had no accessible name (player filters, analytics room picker, post category/title/body, avatar input, invite link) and 21 `<label>`s were not associated with their input. | `app.js` | **Fixed** with `for=`/`aria-label`; a re-audit reports 0 unnamed controls across 8 screens, and `test:frontend` fails if a bare `<label>` returns. |
| L2 | The room screen has no `<h1>`; its headings started at `<h2>`. | `app.js` `renderRoomState()` | **Fixed** with `<h1 class="room-h1">Auction room <code> · competition</h1>`; the room's own sections stay at `<h2>`. |
| L3 | Tables are 460 px wide and scroll horizontally inside their panel below 720 px, so the price/points column starts off-screen. | `pages.css` (`.dt{min-width:460px}`, `.panel{overflow-x:auto}`) | **Fixed** (roadmap item 19): Players, My Teams, squads, Leaderboard, Analytics top buys and the Community lists all switch to cards below 720 px; no page or panel scrolls sideways at 600, 430, 390 or 360 px. |
| L4 | Body and muted text render at 10.5–12.5 px (contrast is fine: 6.9:1–20:1). | `styles.css` | Reported; small type is a deliberate dense-dashboard style. |
| L5 | An empty `.side-user` box drew a small empty circle beside the brand on the sign-in screen at mobile widths. | `styles.css` | **Fixed** with `.side-user:empty{display:none}`. |
| L6 | The guard suite created community posts pointing at fabricated `/uploads/valid-*.png` paths, leaving broken images in the development database. | `scripts/test-guards.mjs` | **Fixed** as part of M1: the test uploads a real file first. |

### Reviewed without findings

These areas were read line by line and exercised; no defect was found, so nothing was
changed:

- **SQL safety**: every query is parameterised. The only interpolated fragments are
  whitelisted (`players` filters, sort order, `perPage`/`offset` constants, RLS
  `set_config` values passed as parameters).
- **Auction correctness**: `SELECT … FOR UPDATE` on the room row serialises bids;
  purse, squad and overseas limits are recomputed inside the same transaction; the
  lot is settled once and only when `lot_ends_at` has passed; `decideLot()` guards on
  `status='pending'`; the 500 ms tick runs only under the advisory-lock leader.
- **Authorization**: host-only start/pause/resume/next/settings/release, spectator
  bidding refusal, membership checks for room read, chat and trades, moderator-only
  delete, receiver-only trade response (all covered by the guard and feature suites).
- **Sessions and passwords**: scrypt with per-user salt, `timingSafeEqual`, a dummy
  hash on unknown accounts, hashed session tokens, `HttpOnly` cookie, `Secure` only
  when the connection is HTTPS or a trusted proxy says so, all sessions revoked on
  password reset.
- **OAuth**: signed, single-use `state` cookie; verified-email requirement;
  link-by-email only for verified addresses; timeouts and malformed-payload handling.
- **Uploads**: magic-byte validation, size cap, random names, `path.basename`
  resolution with a filename allow-list, `nosniff`, per-account quota, deletion of the
  previous avatar.
- **Static serving**: positive allow-list; `.env`, `server/`, `db/`, `scripts/`,
  `Dockerfile`, deployment configs and dotfiles all 404 (guard suite).
- **Providers**: timeouts on every outbound call, no key in any error message or log,
  explicit 503s when unconfigured.
- **Dependencies**: only `pg`, `ws` and `embedded-postgres`; `npm audit --omit=dev`
  reports 0 vulnerabilities.

---

## 2. Browser QA

Chromium, driven through Playwright, against the running application on its preview
origin (`https://<preview-host>/`), with a real PostgreSQL database and the real
server (`node server.js`).

### Sessions

- **Session A** — a registered manager (host of the test room).
- **Session B** — a second, independent browser context with its own `bv_session`
  cookie (registered through the UI, joined by invite link).
- **Session C** — a third context used for the spectator attempt.

The preview origin itself requires the project owner's session cookie; the second and
third contexts were given that cookie (not the app's session cookie), which is what a
second signed-in person would have. These are real, separate application sessions, not
one session in two tabs.

### Pages opened

Home, Auctions, My Teams, Leagues, Players, Analytics, Leaderboard, Community,
Account/Settings, Help/Support surface (footer + how-to-play), the sign-in/register/
forgot/reset screens, the team-picker and room-setup screens, the league detail page,
the full-squad page and the room (Players/Trades/Chat/Settings tabs). Each sidebar item
opened its own distinct screen with the correct active state; no screen showed the
"Could not load this screen" fallback.

### Viewports

1440×900, 1366×768, 768×1024, 390×844, 360×800 — 29 page/viewport combinations
measured for `document.documentElement.scrollWidth − innerWidth`, controls whose right
edge exceeded the viewport, and header overlap.

| Viewport | Result |
| --- | --- |
| 1440×900 | No page overflow, no clipped controls, sidebar/topbar correct. |
| 1366×768 | Same as desktop; content reflows without truncation. |
| 768×1024 | Nav wraps to two rows of four after the fix; previously 2 items were clipped. No overflow. |
| 390×844 | Nav wraps to three rows; all 8 destinations visible and tappable; no overflow; room header and invite row wrap instead of overflowing. |
| 360×800 | Same as 390 with slightly tighter nav labels; no overflow. |

Horizontal overflow never existed at page level (the old nav clipped inside its own
scroll container); the table panels still scroll horizontally below 720 px (L3).

### Journeys completed in the browser

1. **Accounts** — register (username, display name, optional email), sign out, wrong
   password error, sign in, forgot password → development link → "Choose a new
   password" → old password rejected → new password accepted.
2. **Room creation** — private, password-protected, Practice mode, purse 60, squad 6,
   increment 0.25, 5 s timer (later raised to 25 s through the room settings API).
3. **Second session joins** — invite link, team pick, room password field shown and
   accepted; host badge on the creator, manager role for the joiner.
4. **Host permissions** — Start/Pause controls rendered only for the host; the joining
   manager's `POST /start` and `POST /pause` both returned **403**.
5. **Bidding** — opening bid at base, next bid enforced the +0.25 increment, both
   clients converged on the same bidder and `nextMin` without a reload.
6. **Pause/resume** — clock hidden, "Auction paused" panel, bids refused while paused,
   resume restored the live clock.
7. **Outcomes and purse arithmetic** — host settled all six lots: 1 sold, 5 unsold;
   spent 1.25 of 60, remaining 58.75, squad 1 — matching the database.
8. **Reconnect** — session B went offline for 4 s, came back, reloaded and showed the
   same completed state as A.
9. **Chat** — B's message appeared for A; A's reply persisted through the 3 s poll.
10. **Trades** — A offered the bought player to B, B accepted; the player moved to B's
    squad and left A's, with purse recalculated on both sides.
11. **Spectator** — the third session opened the invite link after the auction had
    started and got the spectator-only screen (room code, host, live status and one
    "Watch as spectator" button, no team picker). Clicking it loaded the room as a
    spectator: banner present, no bid button, current lot and timer visible, "1
    spectator" counter, and the polite live region announcing the lot. A manager join
    in the same state is still a clean 409 toast.
12. **Community and uploads** — published a post with a real PNG (stored under
    `/uploads/…`, rendered and painted), a text file renamed `.png` (rejected: "That
    file is not a valid PNG, JPEG or WebP image", no post created) and a forged
    `/uploads/does-not-exist.png` (422 after the fix).
13. **Account screen** — profile name, avatar control, email/verification state,
    room list, reset link and sign out all present and working.

### Console and network

- Console: one `401` from `/api/me` before sign-in (expected probe), otherwise clean.
  No page errors, no uncaught exceptions, no WebSocket errors across the whole run.
- Network: no failed requests after the broken-image rows were removed (M1). The only
  4xx responses were the deliberate ones above (401 probe, 403 host-only attempts,
  409 spectator after start, 422 forged upload, 422 invalid image).

### Analytics, Community and live-room pass

A fresh Chromium session signed in as a seeded manager with a completed four-player
auction and 28 posts, 17 groups, 17 polls and 3 events, then measured the rendered page
rather than reading CSS:

- **Analytics** at 1440, 1280, 768, 720, 600, 430, 390 and 360 px: `.dt-wrap` was
  `block` and `.card-list` `none` at 720 and above (4 table rows), and from 600 px down
  the table was `none` with four labelled top-buy cards (`Rank`, `Role`, `Price paid`,
  `Base price`) and the role chart switched from `flex` columns to a `grid` of rows
  (`bar-track` height 100 px → 10 px, bar width driven by `--v`). Six KPIs fitted two
  columns at 360 px. `scrollWidth − innerWidth ≤ 0` at every width and no element
  crossed the viewport edge. The AI panel was absent because no provider is configured,
  and Top buys took the full row.
- **Community** at 768, 720, 600, 430 and 360 px: groups laid out as a `row` at 720 and
  above and stacked (`column`) with a full-width button below (509 px at 600, 339 px at
  430, 269 px at 360), events and polls stacked as cards, feed actions 36 px tall, no
  horizontal overflow at any width. Feed, Groups, Polls and Events were each opened and
  screenshotted.
- **Existing cards**: Players (9 cards), My Teams (4) and the Leaderboard (50) still
  report `card-list: grid` / `dt-wrap: none` at 600 and 360 px.
- **Live room**: typed into the chat, waited through two real 3 s polls — same
  `#chatinput` element, same text, caret 5–9 and focus. A simulated push then rewrote
  only the auction region (the chat node and auction wrapper kept their identity) and
  the polite live region announced the new lot.
- **Keyboard**: `ArrowRight` on the room tabs moved to Trades with focus on
  `roomTab-trades`, `End` moved to Settings; the room has one `<h1>`; every interactive
  element on Analytics had an accessible name (19 checked, 0 unnamed).
- **Screenshots** (`qa/`, gitignored): `analytics-1440/720/390/360.png`,
  `community-feed/groups/polls/events-390.png`, `community-groups-360.png`,
  `community-feed-1440.png`, `players-390.png`, `myteams-390.png`,
  `leaderboard-390.png`, `room-1440.png`, `room-chat-1440.png`,
  `room-live-poll-390.png`.

### WebSocket-first room feed (this pass)

Measured in the running app with Chromium, a real server and PostgreSQL, and a
second isolated browser context signed in as another manager:

- **Healthy room, no polling.** With the host and the guest both live on a room, the
  host page issued **0** room-state GETs over a 26 s window while the auction advanced
  from lot 2 to lot 4; the header read `● Live`, diagnostics reported
  `{state: live, polling: false, socket: 1, attempts: 0}` and `lastSnapshotAgoMs` grew
  past 14 s without a request. Two later rooms reproduced `0` GETs over further 4 s,
  5 s, 7 s and 10 s windows.
- **Live convergence.** A guest bid placed through the UI appeared on the host within
  one push (host had to make no request; the verification GET was removed after the
  first run showed it firing once per action), and a host pause/resume reached the
  guest with the socket still `live` on both sides. Chat text, focus and caret survived
  a push: `#chatinput` kept `half typed message`, focus and selection 5–5, and the
  guest's message appeared exactly once.
- **Fallback.** With the host's WebSocket forced to fail on every create, diagnostics
  moved to `{state: reconnecting, polling: true}` and the header to `⟳ Reconnecting`.
  A cleanly instrumented run recorded one GET at the disconnect plus one every 3.0 s
  (a longer run: 16 GETs at 3000 ms spacing over 45 s ≈ 20/min). A guest bid submitted
  during that window reached the polling host in **2509 ms** with the correct bidder
  and amount.
- **Recovery.** Restoring the real socket reached `live` in **682 ms** (other runs
  506 ms and 1081 ms and 1464 ms), applied one authoritative resync snapshot, reset
  `attempts` to 0, and then issued **0** room GETs over the following 5 s / 7 s / 10 s.
- **Browser offline/online.** `context.setOffline(true)` produced `reconnecting` with
  polling on; going back online reached `live` in **1081 ms** with 0 extra GETs over the
  next 7 s.
- **Lifecycle.** `go("home")` left `poll`, `wsHeartbeat`, `wsRetry` and `ws` all null,
  state `offline`, and 0 requests over the next 5 s. Switching to another room closed
  the first channel (`socket: 1`, `subscribedRoom` = the new code); a chat sent to the
  old room while the host was elsewhere never appeared.
- **Spectator reconnect.** The spectator stayed `viewerRole: spectator` with
  `purse: null` and **0** bid/trade buttons before the break, during fallback and after
  recovery, with the same `revoked`/resync path as a manager.
- **Console/network.** No page errors or unhandled rejections in these runs; the only
  console error was the expected `401` probe from `/api/me` before sign-in.
- **Screenshots** (`qa/`, gitignored): `realtime-host-1440.png`,
  `realtime-guest-1440.png`, `realtime-fallback-1440.png`,
  `realtime-chat-preserved-1440.png`, `realtime-spectator-1440.png`.

### Accessibility and contrast

Measured in the running page rather than estimated:

- **Accessible names**: 0 unnamed form controls across Home, Auctions, Players,
  Analytics, Community, Account, Setup and Room after the fix (22 before).
- **Landmarks**: `<nav aria-label="Main navigation">`, `<main>`, `<aside>` and a
  `role="status"` toast on every screen; one `<h1>` per content screen, including the
  auction room (`<h1 class="room-h1">Auction room <code> · competition</h1>`), with the
  room's own sections at `<h2>`.
- **Images**: every `<img>` has an `alt`; decorative SVG icons are `aria-hidden`.
- **Focus**: buttons show the browser focus ring
  (`outline: auto 1px rgb(153,200,255)`); inputs and selects show a blue ring
  (`box-shadow` + border). Tab order on the account screen follows the visual order
  (name field → save → verification → rooms → reset → sign out).
- **Contrast** (computed from rendered colours): body 11.7:1, muted 6.9:1, nav label
  20.1:1, primary button text 14.6:1, heading 17.8:1, gold values 15.4:1, table cells
  15.4:1 — all above WCAG AA (4.5:1) and AAA (7:1) for their sizes except muted at
  6.9:1, which passes AA for normal text.
- **Reduced motion**: `@media (prefers-reduced-motion: reduce)` now collapses
  animations and transitions to 0.001 ms, and the SPA's scroll-to-top switches from
  `smooth` to `auto`. The room tabs follow the WAI-ARIA tab pattern (roving tabindex,
  arrow/Home/End), the chat is a labelled `role="log"` with a labelled input and send
  button, the timer is `role="timer"` (not a live region) and auction events go to one
  persistent polite `role="status"` region, de-duplicated by a state key so a 3 s poll
  cannot repeat the same sentence.
- **Focus**: every interactive element now has an explicit `:focus-visible` outline
  (`3px solid #7dd3fc`), including selects and the search field that previously had
  `outline: none`.
- **Lighthouse / axe**: **not run**. No audit tool exists in this environment and the
  preview origin is private (owner cookie only), so an external auditor cannot load
  it. No score is claimed. The page is a single document with a client-rendered body,
  so any future Lighthouse run should target the deployed origin.

---

## 3. Test results for this review

Run against the same working tree that was committed.

| Command | Assertions | Result |
| --- | --- | --- |
| `npm run lint` | 29 JS files + 4 migrations | passed |
| `npm test` | 89 | 89 passed · 0 failed |
| `npm run test:multiplayer` | 24 | 24 passed · 0 failed |
| `npm run test:features` | 95 | 95 passed · 0 failed |
| `npm run test:rls` | 10 | 10 passed · 0 failed |
| `npm run test:guards` | 79 | 79 passed · 0 failed |
| `npm run test:providers` | 73 | 73 passed · 0 failed |
| `npm run test:frontend` | 114 | 114 passed · 0 failed |
| `API_ORIGIN=… npm run build` | — | built `public/` |
| `npm audit --omit=dev --audit-level=high` | — | 0 vulnerabilities |

**484 assertions, 0 failures.** The late-spectator work added 26 feature assertions
(late join, no team/purse, host unchanged, manager join still refused, self-promotion
refused, bid/pause/next/settings/trade/release refusals, chat allowed, database
constraint, websocket bid push, reconnect, two join/start races). The card and
a11y work took `test:frontend` from 22 to 74; this pass took it to 114 with the
Analytics/Community card rules and the targeted room updater (region patching, focus
restoration, stale-response guard).

`test:guards` and `test:providers` start their own server instances and need
`DATABASE_URL` pointing at a running database; without it they boot their own embedded
cluster and fail when one is already running on the same port.

---

## 4. Remaining risks and gaps

- **Not deployed, not pushed.** No remote exists, so CI has still never run on GitHub;
  the new `test:frontend` step is unverified in CI (it runs locally and needs no
  service).
- **Live providers were not exercised** (email, Google, AI): no credentials. The
  checklist in [provider-testing.md](provider-testing.md) is the gate.
- **Docker Compose was not started** — Docker is unavailable here, so the stack and
  its smoke test remain unexecuted.
- **No Lighthouse/axe numbers** (see above); automated accessibility checks are still
  a roadmap item.
- **In-memory limits are per process** (roadmap 7) — *closed in section 6*: the auth
  throttle and upload quota are now shared through PostgreSQL. Room fan-out is no longer per process; it is
  shared through PostgreSQL `LISTEN/NOTIFY` (section 5 and [realtime.md](realtime.md)).
- **Two-browser testing used three Chromium contexts in one browser process**, not two
  separate machines; clock skew between clients was therefore not exercised.
- **No contributor ranking exists in Community**, so there was no ranking list to turn
  into cards; the manager ranking lives on the Leaderboard, which already renders cards.
- **Analytics has no auction-history or transaction table**: history is the My Teams tab,
  which already renders labelled cards. Top buys was the only Analytics table.
- **Room polling now stops while the socket is healthy** (0 room-state GETs measured
  over 26 s) and resumes only as fallback; a changed region is still re-rendered as a
  whole rather than field by field, and the head and team panels are regions too, so a
  membership change rewrites those two. A live socket suppresses polling, so single-
  instance fan-out is now a hard requirement until shared pub/sub exists.
- **Group join/leave and event registration still reload the Community tab** after the
  request; the card layout changed, not the data flow.
- **No axe/Lighthouse run** was possible, so the accessibility results above are
  measured properties, not an audit score.

---

## 5. Release-readiness pass: cross-instance realtime and full audit

This section covers the work after commit `42fa6e2`. It is a separate pass with its
own evidence; the sections above are left as the record of the earlier review.

### 5.1 Findings and fixes

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | Two instances starting together aborted one process with `deadlock detected`: `bootDatabase()` re-applied schema and migrations concurrently, and the seed check raced too. | **Fixed.** `server/db.js` applies schema + migrations + seed under one PostgreSQL advisory lock. Verified by starting both processes at the same moment: both became healthy and both own a LISTEN connection. |
| H2 | High | A room change committed on one instance never reached sockets on another, and a *healthy* socket suppressed polling on the receiving instance, so clients stayed silently stale. | **Fixed.** Cross-instance fan-out through `LISTEN/NOTIFY`; each push carries the persisted room version so a missed notification is detectable. Two-instance suite and two-context Chromium run below. |
| M1 | Medium | "Legends Upgrade" and "Challenge Auction" were offered as auction modes but had no distinct rules (server treated them as Mega), and Mini was described as "Retained players plus a short auction" although retention is not implemented. | **Fixed.** Both modes removed from the picker (existing rooms keep their stored label) and the descriptions now match the engine: Practice 6 lots, Mini 12, Mega/Custom the full sport pool. |
| L1 | Low | The room picker re-rendered the whole step when a mode was selected; already the case before this pass, no data loss observed. | Not changed. |
| M2 | Medium | Auth throttle and upload quota remain per process, so N instances allow N times the budget. | **Closed in section 6** (distributed limits and shared quotas); evidence in [testing.md](testing.md). |

No Critical finding was found in this pass.

### 5.2 Cross-instance architecture

The full design is in [realtime.md](realtime.md). In short: every room mutation bumps
`rooms.rev`, pushes to local subscribers and publishes `{code, rev, origin}` on
`bidverse_rooms`; every instance listens on one dedicated connection and rebuilds the
authoritative per-viewer snapshot from the database. The payload is only a hint, so a
forged/duplicate/late notification cannot corrupt state. Recovery is: listener
reconnect re-pushes all locally subscribed rooms; the 20 s client heartbeat reports the
server's version and a mismatch fetches one snapshot; a pushed `rev` gap does the same,
throttled to one request per five seconds. Fallback polling is untouched.

### 5.3 Evidence

- **Integration** (`npm run test:cluster`, 76 assertions, two OS processes on ports
  3101/3102 against one database): start, bid, pause, resume, next, sale, chat, trade,
  release and settings all cross the instance boundary; spectator and non-member
  attempts are refused; a logged-out session is revoked on the socket; killing instance
  B's LISTEN backend leaves B serving, and a chat written during the outage is recovered
  when the listener reconnects; B is stopped and restarted while A keeps serving and the
  restarted instance returns identical state; duplicate and bogus notifications change
  nothing; two simultaneous bids on different instances produce exactly one winner.
- **Browser** (two isolated Chromium contexts, host routed to instance A and guest to
  instance B through a temporary cookie router; the router log shows `UPGRADE /ws →
  3101` and `UPGRADE /ws → 3102` and the bids hit the matching ports):
  both sides showed `● Live` with `polling: false`; the host's start moved the guest's
  `roomRev` 1→2, the host's bid 2→3, the guest's bid 3→4; no resync was needed and no
  page error occurred. Screenshots: `qa/cluster-a-host.png`, `qa/cluster-b-guest.png`.
- **Version behaviour** (fake socket, fake clock, `test:frontend`): consecutive versions
  need no snapshot, a gap fetches exactly one, an older snapshot is discarded, a
  heartbeat mismatch fetches one snapshot, and the resync is throttled instead of
  polling.

### 5.4 Page and feature audit

Status means: **PASS** = interaction exercised and the stored result checked;
**PARTIAL** = exercised with a limitation or only through the API/suite;
**NOT TESTED** = not exercised; **NOT IMPLEMENTED** = no code for it.

| Area | Checked how | Status |
| --- | --- | --- |
| Registration | UI form (5 fields) then `/api/me` | PASS |
| Login / logout / session | UI login, API logout, revoked socket | PASS |
| Email verification, password reset | mocked provider suite only | PARTIAL (no real provider configured) |
| Google sign-in | not configured | NOT TESTED |
| Profile rename, avatar rules | UI rename verified via `/api/me`; avatar rules in feature suite | PASS |
| Home, Auctions, Players, Leagues, My Teams, Analytics, Leaderboard, Community | rendered at 1366×768, 768×1024, 390×844; content from the API | PASS (no page-level overflow, no console error except the expected pre-login 401) |
| Player catalogue sport switch, sort, pagination | DOM compared with `/api/players` | PASS |
| League search / custom league creation | API + feature suite | PARTIAL (search box exercised only via its input; creation via suite) |
| Room create → start → bid → chat | UI in Chromium, plus suites | PASS |
| Pause, resume, next player, sold/unsold, completion | cluster + API suites | PASS (buttons not clicked through in this pass) |
| Spectators (view, no purse, cannot bid) | cluster suite + feature suite | PASS |
| Room settings (locked after start) | cluster suite + UI assistant | PASS |
| Room closure / archive | — | NOT IMPLEMENTED (no route or control) |
| Trading and player release | cluster suite (cross-instance) | PASS (not clicked through in the browser) |
| Trading: counteroffers, multi-player, trade window | — | NOT IMPLEMENTED |
| My Teams and Analytics numbers | API suites; new account shows the empty state | PARTIAL (no populated squad was inspected in the browser) |
| Leaderboard ranking/points | DOM compared with `/api/leaderboard` | PASS; tie handling NOT TESTED |
| Community post / like / comment | UI + `/api/community` | PASS |
| Community images | feature suite (magic bytes, size, path) | PASS (not uploaded in the browser) |
| Groups, polls, events | not exercised in this pass | NOT TESTED |
| Responsive layout and chat/connection status | 390/768/1366 px, screenshots | PASS for overflow and layout; screenshot reviewed |
| Keyboard and screen reader | earlier review covered focus outlines; not re-run | PARTIAL |

### 5.5 Security review (this pass)

Reviewed: `server/api.js` routes and guards, `server/auth.js`, `server/uploads.js`,
`server/trade.js`, `server/auction.js` transactions, `server/realtime.js`,
`server/bus.js`, and the SPA's rendering.

- **Authorization**: every room route resolves the room then the caller's membership;
  bids re-check the manager role inside the row-locked transaction; a spectator is
  refused on bid, pause, next, settings, trade and release. Verified by the cluster and
  feature suites across instances.
- **WebSocket**: subscription needs a valid unexpired session *and* live membership; the
  same query runs on every heartbeat, so a revoked session or removed member is closed
  with 4003. Non-members receive an error and no snapshot.
- **Notifications**: payload validated (channel, code shape, numeric version), carries no
  user data, and the version clients see always comes from the database, so a hostile or
  duplicated notification cannot desync a client or duplicate a write.
- **Uploads**: magic-byte validation, size cap, random filename, extension allow-list,
  `basename` on delete, `nosniff` and `same-origin` on serve, per-account quota.
- **SQL**: parameterised throughout; the only interpolated fragments are fixed literals
  (column names and ORDER BY choices) in `state.players()`.
- **Request integrity**: JSON content type plus same-origin/`APP_ORIGIN` origin check on
  every mutation; sessions are HttpOnly, hashed at rest, `SameSite=Lax` (or `None;
  Secure` for split hosting, still protected by the origin check).
- **Race conditions**: bids, trades, joins, releases and timer resolution take the room
  row lock; the cross-instance simultaneous-bid test produced one winner and one refusal.
- **Logs**: no tokens, cookies or secrets are logged; the listener logs only room codes
  and connection errors.
- **Dependencies**: `npm audit --omit=dev --audit-level=high` → 0 vulnerabilities.

Residual risks are the per-process rate limits (M2), no WAF/global rate limit, and RLS
not enforced for the app's own role (see [limitations.md](limitations.md)).

### 5.6 Test results for this pass

| Command | Assertions | Result |
| --- | --- | --- |
| `npm run lint` | 31 JS files + 5 migrations | passed |
| `npm test` | 89 | 89 passed · 0 failed |
| `npm run test:multiplayer` | 34 | 34 passed · 0 failed |
| `npm run test:features` | 96 | 96 passed · 0 failed |
| `npm run test:rls` | 10 | 10 passed · 0 failed |
| `npm run test:guards` | 79 | 79 passed · 0 failed |
| `npm run test:providers` | 73 | 73 passed · 0 failed |
| `npm run test:frontend` | 158 | 158 passed · 0 failed |
| `npm run test:cluster` | 76 | 76 passed · 0 failed |
| `npm run build` | — | built `public/` |
| `npm audit --omit=dev --audit-level=high` | — | 0 vulnerabilities |

### 5.7 What is still not proven

- **NOTIFY latency was not benchmarked under load.** The cluster suite proves delivery
  and recovery within generous windows, not a p99 latency or a connection-count ceiling.
- **A PostgreSQL restart was not simulated end to end.** Only the listener backend was
  killed (`pg_terminate_backend`), which is the same failure from the client's side; the
  embedded cluster was not restarted while instances were running.
- **No load test** of the 500 ms tick, room locks or the fan-out — *superseded*: a two-instance load test now exists, see section 6 and [testing.md](testing.md). It is a short local run, not a soak or capacity test.
- **No production deployment, backups, restore drill or monitoring.** The deployment
  documentation was updated for multi-instance operation, but nothing was deployed.
- **Accessibility was not audited with axe/Lighthouse or a screen reader.**
- **Room closure, auction-mode-specific regulations, counteroffers and advanced
  community features do not exist** and are listed as such in
  [limitations.md](limitations.md).

---

## 6. Production-readiness pass 3: distributed limits, quotas, load and recovery

Scope: share the security counters across instances, review the hot queries, build a
reproducible load test, execute a backup/restore drill. Committed after this review
(not pushed, not deployed).

### 6.1 Findings and fixes

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | The auth throttle and upload quota were in-process `Map`s: two instances doubled every budget and a restart reset them. | **Fixed.** `rate_limits` + atomic upsert for ten rules, `upload_usage` for storage; two-instance suite proves sharing. |
| H2 | High | Upload quota was counted per account *before* validation, so a rejected upload consumed the allowance, and nothing recorded ownership, so any client could fetch any stored image by name. | **Fixed.** Validation runs first, reservation is a transaction that is released on failure, and `/uploads/<name>` now requires a signed-in session (404 otherwise). |
| M1 | Medium | Two queries per room snapshot were avoidable: a separate `display_name` lookup for the current bidder and a separate lot count. | **Fixed.** Both are joined into the room row query: 10 → 8 round trips per snapshot. Latency measurements are noisy on a growing local database, so no percentage is claimed. |
| M2 | Medium | Indexes were missing for buyer totals, member roles, session expiry, player catalogue filters, public room lists and trade lookups. | **Added** in migration 007. At the current catalogue size (53 players) PostgreSQL still chooses sequential scans, so no speed-up can be attributed yet. |
| M3 | Medium | The pool was fixed at 10 connections per instance while every push rebuilds a snapshot per subscriber. | **Fixed.** `PG_POOL_MAX` (default 20); documented against `max_connections` including the LISTEN connection. |
| M4 | Medium | No reproducible load test or backup procedure existed, so capacity and recovery claims were untestable. | **Added.** Two-instance load profiles with measured numbers and a restore drill that boots the app against the copy. |
| L1 | Low | A shared counter survives a restart, so the test suites inherited exhausted buckets from an earlier run and failed with 429s. | **Fixed for tests** with `RATE_LIMIT_SALT` per server/run; documented as an isolation knob that must match across instances in production. |
| L2 | Low | An anonymous `GET` of an uploaded image returned 200, so profile photos were public to anyone with the URL. | **Changed** to 404 without a session; the feature suite now asserts both the signed-in 200 and the anonymous 404. **Superseded in pass 4**: images now carry an explicit public/private visibility (see 7.1 H2), so intended public avatars are anonymous again while private uploads stay owner-only. |

No Critical finding in this pass.

### 6.2 What changed

- **Schema** (`db/migrations/007_distributed_limits.sql`): `rate_limits` (bucket pk, hits,
  window start/expiry), `upload_usage` (scope pk, files, bytes), `uploads` (owner, path,
  size) and nine indexes. No existing table is altered, so the migration is additive and
  idempotent.
- **Limiter** (`server/ratelimit.js`): one `insert … on conflict do update` per check
  (fixed window, millisecond precision), hashed bucket keys, `RateLimit-*` and
  `Retry-After` headers, 60 s sweep, process-local fallback that logs and never fails
  open.
- **Uploads** (`server/uploads.js`): magic-byte decoding unchanged, then a guarded
  reservation (`files + 1 <= limit and bytes + size <= limit`) inside a transaction;
  release on failure; ownership row written with the file; deletion refunds; serving
  requires a session.
- **Wiring** (`server/api.js`, `server.js`): limits on login, registration, verification,
  reset, room creation, bidding, chat, avatars, community posts/comments; janitor started
  at boot; upload serving receives the pool.
- **Performance**: room snapshot 10 → 8 queries; `PG_POOL_MAX`; new indexes.

### 6.3 Evidence

| Command | Result |
| --- | --- |
| `npm run lint` | 38 JS files + 6 migrations, passed |
| `npm test` | 89 passed · 0 failed |
| `npm run test:multiplayer` | 34 passed · 0 failed |
| `npm run test:features` | 97 passed · 0 failed (one new anonymous-image check) |
| `npm run test:rls` | 10 passed · 0 failed |
| `npm run test:guards` | 79 passed · 0 failed |
| `npm run test:providers` | 73 passed · 0 failed |
| `npm run test:frontend` | 158 passed · 0 failed |
| `npm run test:cluster` | 76 passed · 0 failed |
| `npm run test:distributed` | 46 passed · 0 failed |
| `npm run db:drill` | 26 checks passed · 0 failed (13,870 rows, 1.96 s) |
| `npm run load:test` | 3 profiles, 0 errors, 80 WS / 432 bids in the largest |
| `npm run build` | built `public/` |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |

Load numbers, profiles and their caveats: [testing.md](testing.md). Restore evidence:
[database-recovery.md](database-recovery.md).

### 6.4 What is still not proven

- **Load numbers come from simulated Node clients on one VM** with the database on the
  same host. They show that the fan-out and the tick hold up at 16 rooms / 80 sockets /
  432 bids with no errors; they are **not** a capacity ceiling and do not include real
  browsers, TLS, a load balancer or a managed database.
- **No soak test.** Runs lasted seconds, not hours; nothing proves memory stability over
  a day.
- **The load test raises the limits on purpose**, so it does not measure the limiter
  under sustained abuse. The distributed suite measures enforcement, not throughput.
- **PostgreSQL CPU is measured from `/proc`, not a managed-database dashboard**; the
  embedded cluster shares the machine with the clients.
- **The drill restores into a database on the same server** with the same credentials. It
  proves the scripts and the procedure, not protection against losing the host.
- **`pg_dump` was unavailable**, so the backup is the driver-based logical dump described
  in [database-recovery.md](database-recovery.md); schema recovery depends on the code's
  own migrations.
- **No encryption, scheduling, retention or alerting for backups**, and no restore of a
  production-sized dataset.
- **Fixed-window limit boundaries** allow up to twice the configured limit across a
  window edge, and a database outage degrades limits to per-instance counters.

---

## 7. Production-readiness pass 4: image audit, rate-limit headers, observability

Scope: independently audit `/uploads` and the upload pipeline, correct the
rate-limit header design, review the whole server again, and add structured
logging, metrics, health/readiness and an operator runbook. Committed after this
review (not pushed, not deployed). Every result below was produced in this run;
commands that were not executed are labelled NOT TESTED.

### 7.1 Findings and fixes

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | `RateLimit-*` headers were written by each `enforce()` call in turn, so they always described the **last** rule checked. A login inside a 2-per-window account rule could report the 1000-per-window IP allowance, and `Retry-After` could come from a different rule than the one that refused. | **Fixed.** One `enforceMany()` consumes every applicable rule, then the headers describe the single most restrictive rule. `Retry-After`/`RateLimit-Reset` come from the blocking rule with the nearest reset; `RateLimit-Policy` is the IETF `limit;w=seconds` form with no internal name. Proven across two instances by `npm run test:headers`. |
| H2 | High | Upload access had no visibility or ownership policy. Every valid session could fetch any stored file by name, while anonymous visitors could fetch none — including avatars and post images that are meant to be shared. Private responses carried `Cache-Control: private, max-age=3600`, so a browser could keep showing them after logout. | **Fixed.** Migration 008 adds `upload.visibility` (`public`/`private`) with a backfill from avatars and post images. Public files (avatars, post images) are anonymous-readable with a `public` cache policy; private files are owner-only, `private, no-store`, owner id checked against the session; every denial is a uniform 404 `no-store`. A file without a database row is never served. Proven by `npm run test:images` (53 assertions). |
| M1 | Medium | The declared data-URL media type was not compared with the real signature, so JPEG bytes announced as `image/png` were accepted and stored. | **Fixed.** `decodeImage()` requires the declared type to match the detected signature. Tested for PNG/JPEG swaps, SVG and text. |
| M2 | Medium | Deleting a community post left its image file and `upload_usage` reservation behind, so quota leaked permanently. | **Fixed.** `deletePost()` removes the image with the author's ownership check, refunding files and bytes. Tested. |
| M3 | Medium | Two concurrent avatar uploads could each read the same previous path and both write a new row, orphaning one file and its reservation; a failure after the upload but before the `users` update also left an orphan. | **Fixed.** The avatar update runs in a transaction with `SELECT … FOR UPDATE`, and any failure removes the new file with owner scoping. A test uploads a replacement and asserts a stable file count and a deleted old file. |
| M4 | Medium | A post image was written before the post row; a rejected post (validation or database error) left the file and quota behind. | **Fixed.** The API removes the uploaded image when post creation fails. |
| M5 | Medium | An upload during a database outage surfaced as an unhandled 500. | **Fixed.** Reservation failures that are not quota refusals now return `503` and release nothing (nothing was written). Tested by `test:recovery`. |
| M6 | Medium | Shutdown had no upper bound: a stuck socket or pool could keep the process alive indefinitely under an orchestrator that waits for exit. | **Fixed.** `SHUTDOWN_GRACE_MS` (default 10 s) forces exit after logging `server_shutdown_forced`; SIGKILL recovery is tested. |
| L1 | Low | Private image responses had no `Vary: Cookie` and no restrictive `Content-Security-Policy`, so a shared cache could mix responses and an image polyglot had more freedom than necessary. | **Fixed** with `Vary: Cookie`, `default-src 'none'; sandbox`, `nosniff`, `inline` disposition and `same-origin` resource policy. |
| L2 | Low | There were no structured logs, no request ids and no metrics; an operator could not follow one request or see pool/listener state. | **Implemented** (section 7.2). |

No Critical finding. No High finding remains open.

### 7.2 What changed

- **Uploads** (`server/uploads.js`, migration 008): explicit visibility, owner checks,
  strict MIME/signature agreement, owner-scoped deletion, uniform 404s, cache policy
  split, 503 on storage/database unavailability, `uploads_total` and quota metrics.
- **API** (`server/api.js`): all multi-rule endpoints use `enforceMany`; avatar replace/
  delete are transactional; post-image cleanup; `/api/health` is liveness without a
  database query, `/api/ready` is readiness with a bounded probe; protected
  `/api/internal/metrics`; structured error logging with the request id.
- **Rate limiter** (`server/ratelimit.js`): documented IETF header semantics, one
  governing rule, nearest-reset `Retry-After`, policy field, rejection metric.
- **Observability** (`server/log.js`, `server/metrics.js`, `server.js`): JSON logs with
  time/level/service/instance/requestId/endpoint/status/duration/error category;
  request-id echo; bounded Prometheus metrics for HTTP, WebSocket, notifications,
  resync, pool, queries, bids, tick drift, rate limits, uploads and process health;
  graceful shutdown with a deadline and uncaught-exception handling.
- **Database** (`server/db.js`): pool/client query instrumentation, scrape-time pool
  gauges, time-bounded `checkDatabase()`, singleton error counter.
- **Realtime/bus** (`server/realtime.js`, `server/bus.js`): connection/failure/reconnect/
  push metrics, listener gauge and reconnect counter, structured loss/recovery logs.
- **Docs/config**: [observability.md](observability.md), Prometheus rules and a Grafana
  dashboard under `docs/monitoring/`, header semantics in [deployment.md](deployment.md),
  updated tests, limitations, roadmap and recovery documents.

### 7.3 Evidence

| Command | Result |
| --- | --- |
| `npm run lint` | 44 JS files + 7 migrations, passed |
| `npm test` | 89 passed · 0 failed |
| `npm run test:multiplayer` | 34 passed · 0 failed |
| `npm run test:features` | 97 passed · 0 failed |
| `npm run test:rls` | 10 passed · 0 failed |
| `npm run test:guards` | 79 passed · 0 failed |
| `npm run test:providers` | 73 passed · 0 failed |
| `npm run test:frontend` | 157 passed · 0 failed |
| `npm run test:cluster` | 76 passed · 0 failed |
| `npm run test:distributed` | 46 passed · 0 failed |
| `npm run test:images` | 53 passed · 0 failed |
| `npm run test:headers` | 34 passed · 0 failed |
| `npm run test:observability` | 59 passed · 0 failed |
| `npm run test:recovery` | 27 passed · 0 failed |
| `npm run build` | built `public/` |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |

Total: **834 assertions** (677 server-side + 157 frontend). The backup/restore drill
was **not re-run** in this pass; its last recorded result (26/26) is in
[database-recovery.md](database-recovery.md).

### 7.4 What is still not proven

- **No browser session after logout.** The image policy is proven over HTTP (expired,
  revoked and logged-out cookies get 404 for private files, and the private response is
  `no-store`), not by clicking through a real browser with a warm cache.
- **Public images are public by design.** An avatar or post image can be hot-linked by
  anyone who has the URL; the URL is random and not enumerable, but there is no signed
  URL, referrer check or revocation of a public file while it stays attached to content.
- **No deployed monitoring stack.** Prometheus rules and the Grafana dashboard are
  configuration files; no Prometheus, Grafana, Alertmanager or paging provider was
  installed, so **alert delivery is NOT TESTED**.
- **No real PostgreSQL restart** was performed. `test:recovery` terminates pool and
  LISTEN backends, which is the same client-visible failure, and restarts the app.
- **No soak test.** Memory, series growth and tick drift over hours are not measured.
- **Structured logs are single-line only.** There is no sampling, rotation or shipping
  configuration; platforms collect stdout/stderr themselves.
- **Metrics are per process.** There is no aggregation layer; a scrape config per
  instance is required (the dashboard uses `sum`/`max` by design).
- **The metrics endpoint protection has not been tested with a real admin session.**
  The token path is tested; the admin-session fallback is read-only code.

---

## 8. Production-readiness pass 5: release gate

Scope: re-run the backup/restore drill on the current schema, perform a real-browser
logout and image-cache audit, review the complete repository again (including the
changes from `01e1391`, `a0429f6` and `a614640`), run the full regression suite, and
prepare the deployment checklist. Not pushed, not deployed. Every result below was
produced in this run unless it says NOT TESTED.

### 8.1 Findings and fixes

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | The WebSocket server had no `maxPayload`: a client could announce a very large frame and the server buffered it before authentication, and compression opened a zip-bomb/CPU surface. | **Fixed.** `maxPayload: 64 KiB`, `perMessageDeflate: false`; `test:observability` asserts an oversized frame closes with code 1009. |
| H2 | High | Messages sent before the asynchronous session check settled were queued without a bound, so an unauthenticated flood could grow memory per socket. | **Fixed.** The pre-auth queue is capped at 16 frames; beyond that the socket closes 1009 and a `flood` failure metric is incremented. |
| M1 | Medium | The development email fallback printed the **full recipient address and the entire message**, including verification and password-reset links, to the server log; provider error bodies (which can echo recipients) were logged too. | **Fixed.** The fallback logs only a masked address and subject; provider bodies are drained, not logged. `test:providers` now sends a reset link in the body and asserts the address and token are absent from the log. |
| M2 | Medium | Logout deleted the cookie with `SameSite=Lax` even when the session cookie was created `SameSite=None; Secure` for split hosting, so the deletion did not mirror the cookie's attributes. | **Fixed.** `clearSessionCookie(res, secure)` uses the same attributes as session creation, based on the trusted-proxy/TLS check. |
| L1 | Low | A malformed percent-encoding in the session cookie reached `decodeURIComponent` and produced a 500 instead of an authentication failure. | **Fixed.** `parseCookies()` ignores an undecodable value; `test:images` asserts `/api/me` 401 and private image 404 with `bv_session=%E0%A4%A`. |
| L2 | Low | Session revalidation in the WebSocket heartbeat had no overlap guard: a slow database could let passes stack and consume pool connections. | **Fixed.** A `revalidating` flag with `try/finally` skips an overlapping pass. |
| L3 | Low | `npm run test:browser` did not exist, so the browser cache findings had no regression test. | **Added.** `scripts/test-browser-cache.mjs` (14 checks) repeats the logout/cache flow and skips explicitly when Playwright is absent. |

No Critical finding. No High finding remains open.

### 8.2 Browser logout and cache evidence

The tests ran in a real Chromium through the preview host, with separate browser
contexts for User A, User B and an anonymous visitor. The private image was
`/uploads/mxjzy4r5-37060fe58047130c8361e769423fa40f.png`; the public image was an
avatar.

| Check | Result |
| --- | --- |
| A signed in and loaded the private image | **200**, `Cache-Control: private, no-store, max-age=0`, `Vary: Cookie` |
| A signed out through Account settings → Sign out | `/api/me` 401, `bv_session` cookie absent |
| Same URL with `fetch(..., {cache:'force-cache'})` after logout | **404**, `no-store` (memory/disk cache was not reused) |
| New `<img>` after logout | `error`, `naturalWidth: 0` |
| Reload after logout | `/api/me` 401, no `/uploads/` image in the DOM |
| Browser Back after reload | 401, no `/uploads/` image in the DOM |
| Direct navigation to the private URL after logout | **404 Not found** |
| Direct navigation to the public avatar after logout | **200** |
| User B signed in, requested A's private image | **404**, `no-store` (also fails as an `<img>`) |
| User B requested A's public avatar | **200** |
| Anonymous visitor requested the private image | **404**, `no-store` |
| Anonymous visitor requested the public avatar | **200**, `public, max-age=86400`, `<img>` painted |
| Service workers / Cache Storage | 0 registrations, 0 caches |
| Image already painted before logout | Remains visible in the current DOM until navigation; any new request, reload, back or direct open is refused. No production screen keeps a private upload in the DOM after logout. |

### 8.3 Backup/restore drill evidence

Re-run against the current schema: **47 checks passed, 0 failed**. Backup 1,455 rows /
52,107 bytes in 166 ms, checksum verified, restore 620 ms into
`bidverse_restore_20261212T06032`, which was dropped afterwards. Migration 008 column
and constraint were present; 44 uploads / 3,080 bytes matched quota exactly (private 5,
public 39); 0 orphans; health 200, readiness 200, auth 200, room create/snapshot 200,
public image 200, private image 404 `no-store`. Full table:
[database-recovery.md](database-recovery.md).

### 8.4 Regression totals

| Command | Result |
| --- | --- |
| `npm run lint` | 45 JS files + 7 migrations, passed |
| `npm test` | 89 passed · 0 failed |
| `npm run test:multiplayer` | 34 passed · 0 failed |
| `npm run test:features` | 97 passed · 0 failed |
| `npm run test:rls` | 10 passed · 0 failed |
| `npm run test:guards` | 79 passed · 0 failed |
| `npm run test:providers` | 73 passed · 0 failed |
| `npm run test:frontend` | 158 passed · 0 failed |
| `npm run test:cluster` | 76 passed · 0 failed |
| `npm run test:distributed` | 46 passed · 0 failed |
| `npm run test:images` | 55 passed · 0 failed |
| `npm run test:headers` | 34 passed · 0 failed |
| `npm run test:observability` | 60 passed · 0 failed |
| `npm run test:recovery` | 27 passed · 0 failed |
| `npm run build` | built `public/` |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |
| `npm run db:drill` | 47 checks passed · 0 failed |
| `npm run test:browser` | **NOT TESTED** (Playwright unavailable); equivalent checks run manually above |

Total: **838 assertions** (680 server-side + 158 frontend).

### 8.5 Requirement status

| Requirement | Status |
| --- | --- |
| Fresh backup/restore drill against migration 008 | **PASS** |
| Browser logout, cache, reload, back, direct URL, B, anonymous | **PASS** (manual real browser); automated script **NOT TESTED** |
| Independent security review of `01e1391`, `a0429f6`, `a614640` and current code | **PASS** |
| All regression commands + build + audit | **PASS** |
| Deployment checklist and production-configuration check | **PASS** (documented; nothing deployed) |
| Seven docs updated | **PASS** |

### 8.6 What is still not proven

- **Production disaster recovery**: the drill is local, same-host, 1.5k rows. No managed
  snapshot, PITR, offsite copy, encryption or scheduler was tested.
- **The automated browser test has not run** in this environment. The manual browser
  evidence covers the same cases in Chromium, but it is not reproducible in CI yet.
- **No hosted monitoring**: Prometheus rules and the Grafana dashboard remain untested
  configuration; no alert has been delivered.
- **No deployment**: HTTPS, managed PostgreSQL, shared upload volume, DNS, secure
  cookies on the real origin and rollback are checklist items, not executed steps.
- **No soak/load test in this pass**; the earlier short two-instance load test still
  stands and is not a capacity ceiling.
- **No production-sized restore**, so RTO/RPO numbers here are illustrative only.

---

## 9. AI intelligence pass 6: RAG, citations and a bounded agent

Scope: add a provenance-aware knowledge store, a read-only iterative agent and ten
analyst modes without changing the auction engine. Full design in
[ai-architecture.md](ai-architecture.md).

### 9.1 What was added

- Migration 009: `knowledge_documents`, `knowledge_chunks` (generated full-text
  vector, jsonb embeddings), `ai_runs`, `ai_usage`.
- `server/ai/knowledge.js`: validation, provenance, chunking, local hashed vectors,
  optional neural embeddings, access-filtered hybrid retrieval, freshness and room
  history generation.
- `server/ai/agent.js`: ten modes, retrieval, evidence wrappers, strict JSON
  validation, bounded refinement, daily budgets and audit.
- `server/ai/provider.js`: OpenAI-compatible call with timeout and cost estimate.
- API: `/api/ai/status`, `/search`, `/sources`, `/analyze`; admin ingest/delete.
- UI: AI Analyst page with citations, freshness, evidence labels, gaps, demo badge
  and a read-only notice.

### 9.2 Security review

| Area | Result |
| --- | --- |
| Room/private retrieval | Enforced in SQL after a membership check; 403 for a non-member room; private owner-only |
| Prompt injection | Instruction-like evidence is flagged; the model is told it is untrusted; the answer cannot repeat the instruction or leak the test canary/key |
| Secret exposure | No key, cookie, email, chat or password hash is sent or logged; output validator rejects secret-like strings |
| Output validation | Unknown citations, unknown claim kinds, missing markers and malformed JSON are rejected; fallback is labelled `partial` |
| Mutation | No AI mutation tool; proposed actions are non-executable; AI cannot bypass auction validation |
| Cost/abuse | Iteration, time, token, daily call/token/cost and shared rate limits; atomic daily reservation |
| Audit | Every run recorded in `ai_runs`; admin changes in `audit_logs` |

No Critical or High finding remains open.

### 9.3 Evidence

| Command | Result |
| --- | --- |
| `npm run lint` | 49 JS files + 8 migrations, passed |
| `npm run test:ai` | 66 passed · 0 failed |
| `npm run test:frontend` | 166 passed · 0 failed (8 new AI page checks) |
| Other 12 suites | 680 passed · 0 failed (total 912) |
| `npm run db:drill` | 47 checks passed · 0 failed, including the new AI tables |
| `npm run build` | built `public/` |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |
| Chromium AI page | Ten modes, 53 players, demo banner, cited answer, evidence labels, 6 sources, read-only notice, no overflow at 432 px |

### 9.4 What is still not proven

- **No real provider call.** Demo mode and a local mock only; real quality, latency
  and cost are unmeasured.
- **No neural embedding test.** The local hashed vector is the tested default; the
  optional OpenAI embedding path is wired but not exercised with a real endpoint.
- **The player statistics are demo data.** They are labelled, not official records.
- **No pgvector.** Retrieval scans at most 400 accessible chunks in Node; suitable for
  this corpus, not a vector-database scale claim.
- **No multi-turn chat, user uploads or background re-index.**
- **No purchased service or deployment.**

One regression was exposed and fixed: the full-text generated column broke logical
restore. `db-restore` now excludes generated columns and the drill passes again.

### 9.5 Independent review of the AI layer (pass 6a)

A second review traced the implementation instead of the documentation. It found
and fixed these issues before the commit:

| Severity | Finding | Fix | Test |
| --- | --- | --- | --- |
| High | Daily tokens and cost were checked only at the end of a run. Concurrent runs could all pass admission and exceed both caps. | One atomic upsert now reserves calls, 5,000 prompt tokens plus maximum completion tokens, and estimated cost. Actual usage replaces the reservation at finish. | `test:ai`: two concurrent 40k reservations with a 60k cap, one succeeds |
| High | Demo fallback substituted the top citation when the exact player or room document was absent, so a claim could point at an unrelated source. | Exact-slug lookup only; a missing document produces no claim or a labelled gap. Room totals now cover every sold lot, not the top 60 list. | `test:ai`: player and room claims assert the exact cited slug |
| Medium | Secret and injection checks covered the answer but not claim text or gaps. | The validator scans claims and gaps for the same patterns and rejects the output. | `test:ai`: secret text in a claim fails validation |
| Medium | Research summaries used the research date as a publication date. One unsupported product claim and an unused source were present. | Undated vendor summaries now say `undated`, list their sources and give the research date; the unsupported claim and source were removed. The IPL URL was replaced with the verified article. | Source review; no code test |
| Low | Custom league slugs can collide, and catalogue changes are only re-indexed at boot. | Documented; boot re-index is checksum-based. A production corpus needs a background re-index worker. | Not tested |

The review also confirmed: API keys never reach the browser bundle or status JSON;
room evidence is only retrieved after a membership check; the SQL predicate scopes
public, authenticated, room and private documents; the agent has no mutation tool;
model output cannot contain unvalidated citation ids; provider failures return no
invented text; and logs contain no prompt, key or session data.
