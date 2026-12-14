# Auction workflow architecture

This document describes the auction workflow that BIDVERSE actually implements, maps it to the public patterns in [competitive-analysis.md](competitive-analysis.md), and states where the AI layer is allowed to stand.

## 1. Lifecycle

```
host creates room (rules, purse, timer, visibility)
        |
        v
waiting  --manager joins with team--> waiting
        |                                  |
        | host starts                      | spectator joins (any status)
        v                                  v
live --pause--> paused --resume--> live   spectator view (no team, no bid)
        |                                  |
        | lot timer ends / host next        |
        v                                  v
sold or unsold  --> next lot --> live ... --> complete
```

### Invariants enforced by PostgreSQL and the server

- A room has one purse and one squad limit; league rules can add a minimum squad, a maximum squad and an overseas cap.
- A bid must be at least the current bid plus the room increment, and must fit the bidder's remaining purse and squad.
- Only a manager member can bid. A spectator can never bid, trade or change settings.
- A lot is sold at most once. Bidding and lot resolution run inside a transaction with a row lock on the room.
- A manager cannot join after the auction has started. A spectator can join before or after.
- Trades re-check ownership, purse, squad, league caps and room status inside a row-locked transaction.
- A release refunds the price only while the auction is not live.
- One instance holds a PostgreSQL advisory lock and drives the 500 ms tick; another takes over if it dies.
- Room changes are shared across instances through PostgreSQL `LISTEN/NOTIFY`; a missed notification is repaired by the room version, not by trusting the payload.

## 2. Steps in detail

### Create

Host chooses sport, competition, auction mode, purse, squad limit, minimum increment, bid timer, visibility and optional password. The server validates ranges and league constraints, creates the room and adds the host as a manager with a team.

### Join

- Manager: code or invite link, optional room password, team pick. The server locks the room row and re-reads status so a join cannot race the start.
- Spectator: code or invite link, no team. A late spectator gets a view with the current lot and events but no purse or squad.
- Only one manager per team per room; only one team per manager.

### Live lot

The room exposes the current lot, current bid, high bidder and `lot_ends_at`. A bid is a server call, not a client counter. The server validates membership, spectator role, bid amount, increment, purse and squad, then updates the bid and broadcasts the new state.

### End of lot

The tick leader settles the lot after `lot_ends_at`. A sale writes the price and buyer to the lot, deducts the purse and advances the position. No bid means unsold. The same resolution cannot run twice.

### Pause, resume, next

Pause freezes the remaining time; resume restores it. Next moves to the following lot. These are host-only and are re-validated on the server. The client sends one host action at a time: the control is disabled and shows "Moving…", "Pausing…" or "Resuming…" until the authoritative snapshot arrives, so a rapid second click cannot skip a lot.

### Complete

After the last lot the room status is `complete`. Analytics, squad pages and league views read the stored results. The AI layer may read aggregates from this point; it cannot change them.

### Trades and release

Trades are available while the room is not live. The receiver answers; acceptance re-checks the player is still the seller's, the buyer's purse and squad, the minimum squad and the overseas cap. Release removes the sold lot and refunds the price when allowed.

## 3. Public patterns and BIDVERSE mapping

| Public pattern | BIDVERSE implementation | Gap |
| --- | --- | --- |
| Organiser sets purse, base price, increment, squad (S7) | Room setup does this, with league caps | No banded increment table |
| Nomination and live timer (S7, S9, S11) | Server lot queue and 5–25 s timer | No anti-snipe extension |
| Maximum bid reserves roster slots (S12, S14) | Remaining purse and squad size shown | No computed max bid |
| Sold/unsold and history (S8) | Lot status and result history | No export UI |
| Public viewer (S8) | Spectator mode | No delayed viewer |
| Retention/RTM (S1, S5) | Not present | Real gap |
| Accelerated phase (S6) | Not present | Real gap |

## 4. Where the AI layer sits

The AI analyst is **downstream and read-only**:

- It receives aggregate room facts (purse, squad limit, sold count, total spend, the viewer's own squad) and public/authorised knowledge documents.
- It never receives emails, sessions, password hashes, chat, other users' private records or another room's history.
- It has three read-only tools: `knowledge_search`, `player_facts`, `room_facts`.
- It has no bid, trade, release, start, pause, settings or post tool. A model cannot call an auction endpoint and cannot bypass the checks above.
- Recommendations are labelled `ai_opinion`; arithmetic on stored numbers is `statistical_estimate`; a stored record is `historical_fact`.
- If retrieval is insufficient, the answer says so and returns no citations.
- If a future feature wants the AI to propose an action, it must return a proposal with `requiresConfirmation: true`, and execution must go through the existing validated endpoint after an explicit user action. Nothing executes today.

## 5. Failure model

- Database failure: bids fail; the limiter falls back to a per-process counter; uploads return 503. Readiness fails while liveness stays up.
- Instance failure: the advisory lock releases; another instance becomes leader; sockets reconnect and resubscribe.
- Missed notification: the version line repairs the client with one snapshot.
- Provider failure in AI: the run is marked `provider_failed`, the retrieved citations are returned, and no model text is used.
- Model output failure: a deterministic extractive answer is returned as `partial`; unvalidated model text is never shown.
