# Competitive analysis: sports auction platforms

**Research date:** 12 December 2026. **Method:** public product help pages, official competition pages and reputable reporting. No proprietary source code was used, no private data was accessed and no authentication or technical protection was bypassed.

This document separates what a source states from BIDVERSE's own design opinion. It does not claim that any platform works in a particular way beyond the cited page.

## Sources

| # | Source | Date | What it supports |
| --- | --- | --- | --- |
| S1 | [IPL Governing Council — player regulations 2025–27](https://www.iplt20.com/news/4109/ipl-governing-council-announces-tata-ipl-player-regulations-2025-27) | 28 Sep 2024 | ₹120 crore purse, six retentions/RTM, match fee |
| S2 | [IPL — 2025 auction list](https://www.iplt20.com/news/4112/tata-ipl-2025-player-auction-list-announced) | 15 Nov 2024 | 574 players, 204 slots, 70 overseas, reserve brackets |
| S3 | [IPL — 2025 auction results](https://www.iplt20.com/index.php/auction/2025) | 25 Nov 2024 | 182 bought, 8 RTMs, ₹639.15 crore spent |
| S4 | [ESPN — 2025 auction squad limits](https://www.espn.com/cricket/story/_/id/42263362/ipl-auction-2025-date-everything-need-know-espncricinfo) | 8 Nov 2024 | Squad 18–25, maximum eight overseas |
| S5 | [The Hindu — 2025 RTM rules](https://www.thehindu.com/sport/cricket/ipl-2025-mega-auction-what-are-the-rtm-rules-during-the-auction/article68905610.ece) | 24 Nov 2024 | RTM mechanics for that auction |
| S6 | [Sportstar — accelerated auction](https://sportstar.thehindu.com/cricket/ipl/ipl-news/ipl-2025-auction-rules-rtm-card-accelerated-bidding-explained-list-of-players-registered-retained-all-you-need-to-know/article68894500.ece) | 21 Nov 2024 | Accelerated phase after the first 116 players |
| S7 | [CricFlow — auction documentation](https://www.cricflow.in/docs/auctions) | Undated | Organiser setup, budgets, base prices, increments, squad limits |
| S8 | [CricFlow — live auction](https://www.cricflow.in/docs/auctions/live-auction) | Undated | Nomination, phone bids, maximum bid, sold/unsold, RTM |
| S9 | [CricBid — auction overview](https://cricbid.in/help/auction-overview) | Undated | Timer, increments, budget rejection, highest valid bid |
| S10 | [CricBattle — corporate auction format](https://www.cricbattle.com/Product-Offering/AuctionLeague) | Undated | ₹100 crore budget, roster shape, increment bands |
| S11 | [FanDraft — auction draft](https://documentation.fandraft.com/docs/the-draft/auction-draft) | Undated | Nomination, bid dollars, clock, wrap-up interval |
| S12 | [FanDraft — bid left vs max bid](https://help.fandraft.com/article/50-auction-what-is-bid-left-max-bid) | Undated | Maximum-bid calculation that reserves roster slots |
| S13 | [Sleeper — auction drafts](https://support.sleeper.com/en/articles/4056268-do-you-support-auction-drafts) | Undated | Timer, bid history, visible remaining budgets |
| S14 | [Drafty — draft room manual](https://draftysports.com/help/docs/draft-room-manual) | Undated | Minimum/automatic/flash bids, overbid shield |
The fantasy-football product pages are vendor documentation. They show stated features, not independent evaluations. Undated pages are marked as such.

## What the public sources show

### Auction workflow

1. An organiser creates a room, teams, a purse and a player pool (S7).
2. A player is nominated. Bidding starts at a base price and advances by an increment (S7, S11).
3. A timer ends the lot. The highest valid bid wins; otherwise the player is unsold (S9, S11, S13).
4. The price is deducted from the purse and the player joins the squad (S9, S12).
5. Some formats add a Right to Match or retention before the auction (S1, S5).

### Squad and purse

- IPL 2025 used a ₹120 crore purse and a 18–25 player squad with at most eight overseas players (S1, S4).
- CricBattle's public format uses ₹100 crore and a fixed role shape (S10).
- FanDraft and Drafty document a **maximum bid** that leaves enough money for unfilled roster slots (S12, S14). This is a stronger budget guard than a simple "remaining purse" display.

### Bid increments

CricBattle publishes one banded schedule: ₹10 lakh below ₹200 lakh, ₹20 lakh from ₹200–500 lakh and ₹50 lakh above ₹500 lakh (S10). CricFlow and CricBid document a configurable increment but not one universal table (S7, S9). No primary IPL increment table was found; the IPL auction-list page gives reserve prices, not live increments (S2).

### Analytics and UX

- Public documentation describes remaining budget, maximum bid, nomination order, bid history and projected/average values (S12, S13).
- No source verified a consistent, dedicated side-by-side player comparison inside a live auction room.

## BIDVERSE comparison

| Capability | Publicly documented alternatives | BIDVERSE today | Assessment |
| --- | --- | --- | --- |
| Room setup | Organiser sets budget, base prices, increments, squad limits (S7) | Host sets sport, competition, purse, squad limit, increment, timer, visibility/password | **Comparable** |
| Live bidding | Phone/auctioneer bids, server/client validation varies by product (S7, S8) | Server-authoritative transaction with purse/squad/membership checks; WebSocket push | **Stronger correctness guarantee**, stated by BIDVERSE tests |
| Timer | Configurable clock; some formats reset for late bids (S11) | 5–25 s room timer; pause freezes remaining time; no anti-snipe extension | **Partial** — no late-bid extension |
| Max bid | Maximum bid reserves roster slots (S12, S14) | Remaining purse and squad count shown; no computed max bid | **Gap** |
| Sold/unsold | Explicit result states and history (S8) | Explicit lot states and result history | **Comparable** |
| Retention/RTM | IPL retention and 2025 RTM mechanics (S1, S5) | Not implemented | **Gap** |
| Accelerated auction | IPL accelerated phase (S6) | Not implemented | **Gap** |
| Spectators | Some products offer public viewing (S8) | Spectator mode before and after start; no bid rights | **Comparable** |
| Trade | Not a standard public auction feature | Direct offers with row-locked validation | **Differentiator** |
| League rules | Varies by organiser | League squad/overseas/minimum rules enforced | **Comparable** |
| AI analysis | Projections and values are documented; a grounded cited assistant was not verified | Retrieval-grounded, cited, read-only analyst; demo mode without a provider | **Differentiator** |
| Data provenance | Mostly vendor data, unclear reuse rights (see [ai-architecture.md](ai-architecture.md)) | Demo catalogue labelled; public sources dated; no third-party feed ingested | **Honest but dataset gap** |

## Independently designed recommendations

These are BIDVERSE product recommendations, not features copied from another product.

1. **Compute a maximum bid per manager.** Reserve one minimum-price slot for every remaining squad place. Show it next to remaining purse. This directly addresses the gap in S12/S14 and prevents an accidental unfillable squad.
2. **Add a "needs" panel.** Show role counts against league rules and flag an incomplete XI or an overseas breach before the next bid.
3. **Add a post-auction squad grade.** Compare price paid with base price and role scarcity, and label it as an opinion. BIDVERSE already stores the required numbers.
4. **Add a public viewer route with a delay option.** CricFlow documents public viewing (S8). A host-controlled delay would fit private leagues.
5. **Add host-configurable bid bands.** Keep the current single increment as the default, with optional bands similar to S10 but defined by the host, not copied as a rule.
6. **Add auction exports.** CSV/JSON of lots, prices and squads. This is an operational need, not a competitive copy.
7. **Keep the AI read-only.** Grounded explanations and comparisons are useful; letting a model bid or trade would create correctness and abuse risk. Any future action must go through the existing validated endpoints and explicit confirmation.
8. **Do not import unlicensed stats.** If real data is added, use a written licence, record attribution and publication dates, and keep it separate from the demo catalogue.

## Legal and ethical boundaries

- No source code, private endpoint or non-public dataset was accessed.
- No authentication or technical protection was bypassed.
- Facts are summarised in original wording. Long passages are not copied.
- BIDVERSE's player statistics remain illustrative demo data, labelled as such. Public IPL pages are references, not an open-data licence. See `knowledge/cricket-data-licensing.md`.
