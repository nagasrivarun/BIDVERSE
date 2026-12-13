---
slug: bidverse-auction-rules
title: How a BIDVERSE auction works
source_type: bidverse_rules
publisher: BIDVERSE
published_at: 2026-12-12
licence: BIDVERSE application documentation
visibility: public
---

This is the application's own rule summary. The server enforces these rules; the AI layer only reads them.

## Room setup

A host creates a room with a sport, competition, auction mode, purse, squad limit, minimum increment and bid timer. Rooms are public or private. A private room can require a password. The host chooses managers or lets people join with the room code.

## Joining

A manager joins with a team. A spectator can join without a team and can watch before or after the auction starts. A manager cannot join after the auction starts. Spectators cannot bid, trade or change settings.

## Bidding

The auction presents one lot at a time. A bid must be at least the current bid plus the room's minimum increment. The server checks the bidder's membership, remaining purse and squad limit in a transaction. The highest valid bid when the timer ends wins the lot. If nobody bids, the lot is unsold.

## Purse and squad

Each manager has the room purse. The price of a won lot is deducted from that purse. A manager cannot buy more players than the squad limit. League rules can add a maximum overseas count and a minimum squad size.

## Trades and release

Managers can offer a sold player to another manager for a fee while the auction is not live. The receiver accepts or rejects. Acceptance is checked against purse, squad and league limits in a row-locked transaction. Releasing a player refunds the price when the auction is not live.

## AI boundary

The AI analyst can retrieve room aggregates and public rules and can explain them. It cannot bid, trade, release, create rooms or change any record. There is no AI action tool. Recommendations are labelled as opinions, and any action must be taken through the normal room controls, which apply server-side validation.
