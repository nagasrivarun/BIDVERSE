# Assets and logo policy

## Images in this build

All imagery lives in `images/` and is served from the site root. Files are JPEG (1568×672, 21:9) and are used as CSS page-hero backgrounds, so a missing file degrades to the panel colour and never breaks a page.

| File | Used on | Content |
| --- | --- | --- |
| `hero.jpg` | Home hero, account page | Stadium at night with floodlights |
| `cricket.jpg` | Home cricket card, cricket league detail | Cricket action under lights |
| `kabaddi.jpg` | Home kabaddi card, kabaddi league detail | Kabaddi action |
| `football.jpg` | Home football card, football league detail | Football action |
| `auctions.jpg` | Auctions page hero | Auction stage with data screens |
| `myteams.jpg` | My Teams page hero | Team locker room with kits and trophy |
| `players.jpg` | Players page hero | Three athletes under floodlights |
| `leagues.jpg` | Leagues page hero | Championship trophy in a stadium |
| `analytics.jpg` | Analytics page hero | Analytics command centre |
| `leaderboard.jpg` | Leaderboard page hero | Podium celebration lights |
| `community.jpg` | Community page hero | Crowd with flags and confetti |

**Provenance:** these are AI-generated concept images created for this project on 2026-12-06 (plus the four earlier sport images). They contain no identifiable real athletes, no official uniforms, no readable text and no club or league crests. They are placeholders to establish the visual direction, not licensed editorial photography. Replace them with licensed sports photography before a commercial launch and update this table with source URL, licence and retrieval date for every replacement.

## User-uploaded images

Profile photos and community post images are **not** part of `images/`. They are validated (PNG/JPEG/WebP, magic bytes, 1.5 MB) and stored at runtime under `UPLOAD_DIR` (default `.uploads/`, git-ignored), served from `/uploads/<random>.<ext>`. They are user content: no rights are claimed over them, and this document's logo policy still applies to anything uploaded. Back up the upload volume separately from the repository.

## Official logos and player photographs

No official league, franchise or club marks are bundled, and no real player photographs are used. This is deliberate:

- Availability on the web is not a licence to redistribute trademarks.
- The brief forbids inventing official-looking crests.
- The database and UI use neutral text initials (`team-initials`) and configurable colours instead.

A machine-readable research manifest of public logo source pages is kept in `logo-sources.json`. To add an authorised asset later:

1. Obtain written permission or a licence for each mark.
2. Place the file under `images/logos/` (create it) with a lowercase slug, e.g. `images/logos/ipl.svg`.
3. Record the source URL, licence, retrieval date and attribution requirement in this document.
4. Add the mapping to `logo-sources.json` and render it in `app.js`, keeping the initials fallback if the image fails (`onerror`).

The same rule applies to player photographs: only use images you are licensed to display, and keep the placeholder/initials path for players without one.

## Adding page or sport images

Keep the 21:9 hero ratio, export JPEG/WebP under ~200 KB where possible, and reuse the filename convention above. Page heroes are set in `pageHero(icon, title, subtitle, image)` in `app.js`; sport cards and league detail use `images/<sport>.jpg`. Optimise with your usual tool (e.g. `cwebp -q 80`) and update the table.
