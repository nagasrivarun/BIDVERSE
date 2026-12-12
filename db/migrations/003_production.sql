-- BIDVERSE migration 003: production features
-- account verification, OAuth, uploads, room passwords, pause/resume,
-- spectators, trading, league rules and community images.

alter table users add column if not exists email_verified boolean not null default false;
alter table users add column if not exists google_id text;
alter table users add column if not exists avatar_path text;
create unique index if not exists users_google_idx on users (google_id) where google_id is not null;

create table if not exists auth_tokens (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  kind text not null check (kind in ('verify','reset')),
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists auth_tokens_user_idx on auth_tokens (user_id, kind, expires_at desc);

-- League rules are stored per league so rooms inherit and trades can be validated.
alter table leagues add column if not exists owner_id bigint references users(id) on delete set null;
alter table leagues add column if not exists is_custom boolean not null default false;
alter table leagues add column if not exists max_squad int;
alter table leagues add column if not exists max_overseas int;
alter table leagues add column if not exists min_squad int;

alter table rooms add column if not exists password_hash text;
alter table rooms add column if not exists league_id bigint references leagues(id) on delete set null;
alter table rooms add column if not exists paused_at timestamptz;
alter table rooms add column if not exists lot_remaining_ms int;

update rooms r set league_id = l.id from leagues l where l.name = r.competition and r.league_id is null;

alter table rooms drop constraint if exists rooms_status_check;
alter table rooms add constraint rooms_status_check check (status in ('waiting','live','paused','complete'));

-- Spectators join a room without a team and can watch but never bid.
alter table room_members alter column team_id drop not null;
alter table room_members add column if not exists member_role text not null default 'manager';
alter table room_members drop constraint if exists room_members_member_role_check;
alter table room_members add constraint room_members_member_role_check check (member_role in ('manager','spectator'));

create table if not exists trades (
  id bigserial primary key,
  room_id bigint not null references rooms(id) on delete cascade,
  lot_id bigint not null references room_lots(id) on delete cascade,
  from_user_id bigint not null references users(id) on delete cascade,
  to_user_id bigint not null references users(id) on delete cascade,
  price numeric(10,2) not null check (price >= 0),
  status text not null default 'pending' check (status in ('pending','accepted','rejected','cancelled')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists trades_room_idx on trades (room_id, status, created_at desc);
-- Only one open offer per lot at a time.
create unique index if not exists trades_open_lot_idx on trades (lot_id) where status = 'pending';

alter table community_posts add column if not exists image_path text;

-- Indexes for the lookups the API performs on every request.
create index if not exists room_members_user_idx on room_members (user_id);
create index if not exists users_email_idx on users (lower(email));
create index if not exists community_posts_user_idx on community_posts (user_id);
