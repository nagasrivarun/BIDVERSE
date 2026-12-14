# BIDVERSE LIVE — future cricket portal plan

**Status: planned only. Not approved for implementation. No code, schema, route,
navigation entry or provider integration exists.**

**Portal name:** BIDVERSE LIVE  
**Tagline:** Every Match. Every Ball. Everywhere.

BIDVERSE LIVE is a separate cricket live-score destination in the BIDVERSE
ecosystem. It is not a new auction screen and it does not change the auction
workflow.

## 1. Start gate

Implementation starts only after all of these are complete and approved:

1. The agreed P0 fixes are finished.
2. Browser verification is accepted.
3. The Git review is complete.
4. A remote CI run is green.
5. Staging is deployed and signed off.

Until then this document is the only deliverable. Do not add placeholder pages,
tables, environment variables, providers, navigation entries or sample live
scores.

## 2. Product vision

Create a premium, original cricket experience with:

- its own homepage and live dashboard;
- match detail and full scorecard pages;
- fixtures, results and series pages;
- search and filters for country, team, competition and format;
- a desktop and mobile layout designed as a cricket destination.

The category may be compared with existing live-score sites, but the layout,
branding, components and user experience must be original BIDVERSE work. Do not
copy another platform's interface, wording, icons or branding.

The portal stays separate from auctions:

- Auction routes, data and realtime channels keep working unchanged.
- BIDVERSE LIVE is read-only for visitors.
- No live cricket result can change a squad, purse, bid, trade or auction mode.
- A future link between the products, such as "auction this series", needs a
  separate approved design. It is not part of this milestone.

## 3. Coverage plan

Coverage is limited to competitions that a licensed provider actually supplies,
with acceptable accuracy and update frequency. Do not advertise "worldwide" or
"complete" coverage.

### International

- Test, ODI and T20I.
- ICC tournaments.
- Bilateral series.

### Domestic and franchise

- IPL and WPL.
- Ranji Trophy, Duleep Trophy, Vijay Hazare Trophy and Syed Mushtaq Ali Trophy.
- County Championship and The Hundred.
- Big Bash League.
- Pakistan domestic competitions and PSL.
- Bangladesh domestic competitions and BPL.
- Sri Lankan domestic competitions and LPL.
- South African domestic competitions and SA20.
- Caribbean domestic and franchise competitions, including CPL.
- New Zealand domestic competitions.
- Other recognised competitions where reliable, licensed data exists.

This list is a target, not a promise. Each competition needs a coverage check
before it appears:

| Check | Required evidence |
| --- | --- |
| Provider catalogue | Competition and season are listed by the provider |
| Match coverage | Fixtures, scores and scorecards are present for a sample of matches |
| Update frequency | Live latency is measured during at least three matches |
| Completeness | Innings, dismissals and result data are present, not only a headline score |
| Licence | Written right to display the data on BIDVERSE LIVE |
| Attribution | Required credit and source link are recorded |
| Corrections | Provider correction and abandoned-match behaviour is understood |

### Smaller competitions

Discover smaller competitions from the provider's competition catalogue, not
from guesses or scraping. Publish a competition only after the checks above.
Show a clear "coverage limited" state when the provider has fixtures but no ball
data, or scores but no scorecard.

### Demo data

The live portal must never show sample data as a real match. If a design preview
is needed before licensing, it must be a separate, clearly labelled mock that
cannot be reached from the public live routes. The preferred approach is no
public demo at all.

## 4. Match experience

Show these only when the provider supplies them:

- live score and innings;
- runs, wickets and overs;
- current run rate and required run rate;
- target and match status;
- batting scorecard;
- bowling figures;
- partnerships;
- fall of wickets;
- extras and innings totals;
- ball-by-ball commentary;
- recent overs;
- result and player of the match.

Every screen shows:

- the data source;
- the provider's last update time;
- when BIDVERSE last fetched it;
- `LIVE`, `UPCOMING`, `COMPLETED`, `DELAYED` or `UNAVAILABLE`;
- a note when coverage is partial.

Never infer a score, wicket, commentary line, statistic or result. A missing
field stays missing. A stale match is marked stale.

## 5. User interface

- Dark sports dashboard using BIDVERSE branding.
- Large live match cards with status, teams, score and match situation.
- Separate LIVE, UPCOMING and COMPLETED views.
- Country, competition and format filters.
- Readable batting and bowling tables on desktop and mobile.
- Fast tab switches between summary, scorecard and commentary.
- Smooth but restrained transitions; respect reduced motion.
- Mobile-first layout with no horizontal page overflow.
- Keyboard and screen-reader support from the first release.

Original visual direction:

- BIDVERSE typography, colour and spacing, not a clone of another site.
- A distinct match-card shape and live marker.
- A scorecard style built for small screens.
- No copied logos, icons, graphics, labels or page structure.

The portal has its own shell and navigation. It is not squeezed into the auction
sidebar or dashboard.

## 6. Data providers and licensing

No provider is selected. No account, trial or paid plan may be created without
owner approval.

Provider research already recorded in
[knowledge/cricket-data-licensing.md](../knowledge/cricket-data-licensing.md)
gives these starting options:

| Option | Possible role | Main limitation |
| --- | --- | --- |
| Cricsheet | Historical ball-by-ball archive and scorecards | ODC-By attribution; not a live-score feed |
| CricketData / CricAPI | Possible live and fixture feed | Proprietary data; a free tier is not permission to republish |
| Sportmonks | Possible live feed | Cricket offer was a trial; redistribution needs written approval |
| Cricbuzz listing on RapidAPI | Not approved | Third-party listing; reuse rights were not verified |
| Official ICC and competition pages | Reference only | No open-data licence or public API was verified |

Before selection, request written answers to:

1. Which competitions and seasons are covered?
2. Is live scoring included, and at what delay?
3. May BIDVERSE display the data on a commercial public website?
4. May BIDVERSE cache and store the data? For how long?
5. May BIDVERSE show ball-by-ball text and full scorecards?
6. Are logos, team names and player images licensed?
7. What attribution is required?
8. What are the request limits, uptime target and correction policy?
9. What is the price at the expected traffic, and what notice is needed to cancel?
10. Is derived data, such as standings or charts, allowed?

Licensing rules:

- No scraping.
- No feed redistribution.
- No provider key in the browser or repository.
- No user data sent to the provider.
- Record the licence, territory, term and attribution in the repository.
- Stop publishing a competition if its licence ends.
- Keep the current auction demo data separate from live cricket data.

## 7. Architecture boundaries

Keep the current stack: vanilla SPA, Node.js HTTP/WebSocket server and
PostgreSQL. Do not add a paid service or a new provider without approval.

Plan a logically independent module with these boundaries:

### Provider adapters

A small adapter per approved provider. Each adapter turns the provider payload
into one internal shape for match, innings, scorecard, commentary, series and
competition. Provider-specific fields do not leak into the UI.

### Cricket catalogue and match data

Competition, season, series, team, venue, fixture and match records live in
their own tables with a `live_` prefix or a separate PostgreSQL schema. They do
not reference auction rooms, lots, bids or squads.

### Ingestion

A scheduled fetcher separate from the auction tick:

- one leader at a time, using the existing advisory-lock pattern;
- provider request budgets and backoff;
- idempotent upserts keyed by provider and provider match id;
- raw payload retention only if the licence allows it;
- per-competition enablement after coverage approval;
- corrections and abandoned matches handled explicitly.

### Read API

Public read-only routes under a versioned namespace such as
`/api/live/v1/...`. They read stored snapshots, not the provider directly, so a
provider outage does not take the portal down.

### Realtime

- Separate WebSocket channel or topic from auction rooms.
- Versioned match snapshots; the client fetches one snapshot after a gap.
- Short server-side cache and conditional responses.
- Client polling fallback with a slower interval.
- No reuse of auction room subscriptions or auction state.

### Presentation

A separate frontend entry and stylesheet, served by the same Node host. It has
its own navigation and does not import auction views. Shared design tokens may
be copied or extracted later; no refactor of the auction SPA is part of this
milestone.

### Search and discovery

Normalised, indexed names for competitions, teams and venues. Filters combine
country, format, competition and status. Add a trigram or full-text index only
after checking the managed PostgreSQL extension policy.

### Caching and limits

- Cache hot match cards and scorecards for a few seconds.
- Cache series and fixture lists for longer.
- Rate-limit the public read API by address.
- Keep provider calls inside the licensed request budget.
- Never let a cache serve a completed match as live.

## 8. Delivery sequence

### Phase 0 — approval gate

Finish and approve P0, browser verification, Git review, remote CI and staging.

### Phase 1 — provider and licence decision

Run a short evaluation with at least two candidate providers. Test the same set
of international, franchise and domestic matches. Compare coverage, latency,
accuracy, correction handling, price and licence terms. Produce a written
decision. No purchase without approval.

### Phase 2 — read-only foundation

Add the isolated schema, provider adapter interface and historical import. Prove
fixtures, results, series and scorecards on stored data. No live claim yet.

### Phase 3 — discovery

Build the separate portal shell, homepage, fixtures, results, series, search and
filters. Every page shows source and coverage state.

### Phase 4 — match centre

Add the match detail page, innings summary, batting and bowling tables,
partnerships, fall of wickets and commentary. Add mobile and accessibility
checks.

### Phase 5 — live updates

Connect the approved live feed through a leader-only fetcher. Add versioned
WebSocket updates, polling fallback, staleness markers, delayed-feed notices and
provider-outage states.

### Phase 6 — pilot and expansion

Pilot a small, licensed competition set. Measure latency, error rate, provider
quota use and correction behaviour. Expand competition by competition only after
each coverage check passes.

## 9. Acceptance criteria

- A visitor can open BIDVERSE LIVE without an auction account.
- The portal has its own homepage, dashboard, match, scorecard, fixtures,
  results, series and search views.
- Auction routes and realtime behaviour are unchanged.
- Every visible match has a source and last-updated time.
- A stale, delayed, partial or unavailable match is labelled correctly.
- No score, commentary, statistic or result is invented.
- No sample match appears as a real live match.
- Only competitions with recorded coverage and licence approval are published.
- Live updates arrive over WebSocket, with a working polling fallback.
- Provider outages degrade to stored data and a clear notice.
- Search and filters work on desktop and mobile.
- Batting and bowling tables are readable at 360 px without page overflow.
- Keyboard and screen-reader checks pass.
- Provider request budgets, cache behaviour and public rate limits are tested.
- A licence and attribution record exists for every published competition.

## 10. Not in this milestone

- Betting, payments or prizes.
- Video streaming.
- Fantasy teams.
- User-submitted scores or commentary.
- Scraping any website.
- Native mobile apps.
- Changes to the auction engine or its data.
- Automatic publication of every competition a provider lists.
- A new paid service, broker, cache or provider without approval.
