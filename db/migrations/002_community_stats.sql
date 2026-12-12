-- BIDVERSE migration 002: profiles, configurable room rules, player stats, community, audit
alter table users add column if not exists email text;
alter table users add column if not exists role text not null default 'user';
alter table users drop constraint if exists users_role_check;
alter table users add constraint users_role_check check (role in ('user','host','moderator','admin'));
create unique index if not exists users_email_idx on users (lower(email)) where email is not null;

alter table rooms add column if not exists squad_limit int not null default 25;
alter table rooms add column if not exists min_increment numeric(10,2) not null default 0.25;
alter table rooms drop constraint if exists rooms_squad_limit_check;
alter table rooms add constraint rooms_squad_limit_check check (squad_limit between 5 and 25);
alter table rooms drop constraint if exists rooms_min_increment_check;
alter table rooms add constraint rooms_min_increment_check check (min_increment >= 0.05 and min_increment <= 10);

create table if not exists player_stats (
  player_id bigint primary key references players(id) on delete cascade,
  sport text not null,
  stats jsonb not null default '{}'::jsonb,
  source text not null default 'demo',
  updated_at timestamptz not null default now()
);

create table if not exists community_posts (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  category text not null check (category in ('Discussions','Auction Strategies','Team Reviews','Polls','Events','Cricket','Kabaddi','Football')),
  title text not null check (char_length(title) between 3 and 100),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists community_posts_created_idx on community_posts (created_at desc);

create table if not exists community_comments (
  id bigserial primary key,
  post_id bigint not null references community_posts(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);
create index if not exists community_comments_post_idx on community_comments (post_id, id);

create table if not exists community_likes (
  post_id bigint not null references community_posts(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  primary key (post_id, user_id)
);

create table if not exists community_reports (
  id bigserial primary key,
  post_id bigint not null references community_posts(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  reason text not null check (char_length(reason) between 3 and 300),
  created_at timestamptz not null default now(),
  unique (post_id, user_id)
);

create table if not exists community_groups (
  id bigserial primary key,
  owner_id bigint not null references users(id) on delete cascade,
  name text not null check (char_length(name) between 3 and 40),
  sport text not null check (sport in ('cricket','kabaddi','football')),
  description text not null default '',
  created_at timestamptz not null default now(),
  unique (name)
);

create table if not exists community_group_members (
  group_id bigint not null references community_groups(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

create table if not exists community_polls (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  question text not null check (char_length(question) between 5 and 140),
  closed boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists community_poll_options (
  id bigserial primary key,
  poll_id bigint not null references community_polls(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 60)
);

create table if not exists community_poll_votes (
  poll_id bigint not null references community_polls(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  option_id bigint not null references community_poll_options(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (poll_id, user_id)
);

create table if not exists community_events (
  id bigserial primary key,
  title text not null,
  sport text not null check (sport in ('cricket','kabaddi','football')),
  description text not null default '',
  starts_at timestamptz not null,
  capacity int not null default 64 check (capacity > 0),
  created_at timestamptz not null default now()
);

create table if not exists community_event_registrations (
  event_id bigint not null references community_events(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (event_id, user_id)
);

create table if not exists achievements (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  code text not null,
  label text not null,
  earned_at timestamptz not null default now(),
  unique (user_id, code)
);

create table if not exists audit_logs (
  id bigserial primary key,
  user_id bigint references users(id) on delete set null,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

insert into community_events (title, sport, description, starts_at, capacity)
select 'Friday Night Cricket Auction', 'cricket', 'Community mega auction with a 12-player pool.', now() + interval '2 days', 64
where not exists (select 1 from community_events);
insert into community_events (title, sport, description, starts_at, capacity)
select 'Kabaddi Draft Night', 'kabaddi', 'Practice draft with six-player squads.', now() + interval '5 days', 32
where not exists (select 1 from community_events where title='Kabaddi Draft Night');
insert into community_events (title, sport, description, starts_at, capacity)
select 'Football Deadline Day', 'football', 'Community football auction with a full purse.', now() + interval '8 days', 64
where not exists (select 1 from community_events where title='Football Deadline Day');

insert into player_stats (player_id, sport, stats, source)
select p.id, p.sport,
  case p.sport
    when 'cricket' then jsonb_build_object('matches', 120, 'runs', 2400, 'wickets', 12, 'strikeRate', 132.4)
    when 'kabaddi' then jsonb_build_object('matches', 90, 'raidPoints', 480, 'tacklePoints', 120, 'superRaids', 18)
    else jsonb_build_object('appearances', 85, 'goals', 14, 'assists', 11, 'cleanSheets', 6)
  end,
  'demo'
from players p
where not exists (select 1 from player_stats s where s.player_id = p.id);
