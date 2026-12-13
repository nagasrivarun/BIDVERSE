---
slug: public-auction-workflows
title: Publicly documented auction room workflows
source_type: public_reference
publisher: BIDVERSE summary of public product documentation
source_url: https://www.cricflow.in/docs/auctions
published_at:
licence: Public product help pages; observed patterns described, no content copied
visibility: public
---

This note records workflow patterns that public auction-product documentation describes. It is a design reference, not a claim about how every platform works. It was researched on 12 December 2026. The vendor pages are undated, so this summary has no publication date.

Sources consulted: CricFlow auction docs (https://www.cricflow.in/docs/auctions and /live-auction), CricBid help (https://cricbid.in/help/auction-overview), CricBattle corporate auction page (https://www.cricbattle.com/Product-Offering/AuctionLeague), FanDraft auction draft docs (https://documentation.fandraft.com/docs/the-draft/auction-draft and https://help.fandraft.com/article/50-auction-what-is-bid-left-max-bid), Drafty draft-room manual (https://draftysports.com/help/docs/draft-room-manual) and Sleeper auction-draft help (https://support.sleeper.com/en/articles/4056268-do-you-support-auction-drafts).

## Organiser setup

CricFlow's public auction documentation describes an organiser setting team budgets, base prices, bid increments and squad limits, then adding teams and a player pool before a live auction. CricBid's help page describes a live player draft with a countdown timer and configured increments.

## Live lot

CricFlow's live-auction page describes an organiser putting a player up while franchises bid from phones or an auctioneer enters bids from the room. A bid must reach the configured next increment. The team display shows the remaining purse and a maximum bid that leaves enough money to fill the remaining roster places. The operator closes the lot as Sold to the highest bidder or Unsold.

CricBid's overview says the highest valid bid when the timer ends wins, and that a bid above the team budget is rejected.

## Budget and roster constraints

FanDraft's public help pages describe the difference between remaining bid dollars and maximum bid, where maximum bid reserves the minimum cost of unfilled roster slots. Drafty's public FAQ describes a similar max-bid rule. Sleeper's help page says managers can see average and projected bid amounts and how much money other managers have left.

## Increment example

CricBattle's public corporate auction page describes a ₹100 crore team budget and bid raises of ₹10 lakh below ₹200 lakh, ₹20 lakh from ₹200 to ₹500 lakh, and ₹50 lakh above ₹500 lakh. This is one product's published format, not a universal standard.

## UX patterns worth noting

- A live timer and a clear high bidder.
- Remaining purse next to a computed maximum bid.
- Roster-slot reservation in the maximum-bid calculation.
- Sold/unsold states and a result history.
- A public viewer mode for people who are not bidding.
- Searchable player lists with role and price filters.

## Gaps this research did not verify

The sources are vendor documentation, not usability studies. No consistent head-to-head player comparison inside a live auction room was verified. No source established that these patterns are common to every sport or every auction product.
