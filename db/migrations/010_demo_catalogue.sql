-- BIDVERSE migration 010: truthful demo catalogue labels.
-- WPL 2027 is hidden from the catalogue: it currently has men's IPL
-- franchises and a men's player pool, so it cannot represent a women's league.
-- The football competitions use fictional clubs and are marked as demos.
-- is_listed controls catalogue visibility; is_demo controls the DEMO label.

alter table leagues add column if not exists is_demo boolean not null default false;
alter table leagues add column if not exists is_listed boolean not null default true;

update leagues
   set is_demo = true,
       is_listed = false,
       description = 'Hidden demo league. It holds men''s IPL teams and men''s player data, not a women''s competition.'
 where is_custom = false and name = 'WPL 2027';

update leagues
   set is_demo = true,
       description = 'Demo football auction with fictional clubs. Not the real Premier League.'
 where is_custom = false and name = 'Premier League 2027';

update leagues
   set is_demo = true,
       description = 'Demo football auction with fictional clubs. Not the real La Liga.'
 where is_custom = false and name = 'La Liga Draft 2027';

update leagues
   set is_demo = true,
       description = 'Demo football auction with fictional clubs. Not the real UEFA Champions League.'
 where is_custom = false and name = 'Champions League Draft';
