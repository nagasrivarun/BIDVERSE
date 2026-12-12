-- BIDVERSE migration 007: shared rate limits, upload quotas and query indexes
--
-- 1. rate_limits holds one fixed-window counter per bucket, shared by every
--    instance. Bucket keys are a scope plus a SHA-256 of the subject, so no raw
--    IP address, username or session token is stored.
-- 2. upload_usage holds the atomic counters used to reserve an upload before it
--    is written (per account and one global row).
-- 3. uploads records who owns a stored file so it can be served only to signed-in
--    users and removed with its accounting.
-- 4. Indexes cover the predicates used by room snapshots, bidding, the player
--    catalogue, leaderboards, community reads and session lookups.

create table if not exists rate_limits(
  bucket text primary key,
  hits int not null check (hits >= 0),
  window_start timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists rate_limits_expires_idx on rate_limits (expires_at);

create table if not exists upload_usage(
  scope text primary key,
  window_start timestamptz not null default now(),
  window_count int not null default 0 check (window_count >= 0),
  files int not null default 0 check (files >= 0),
  bytes bigint not null default 0 check (bytes >= 0)
);

create table if not exists uploads(
  id bigserial primary key,
  name text not null unique,
  user_id bigint not null references users(id) on delete cascade,
  bytes int not null check (bytes > 0),
  created_at timestamptz not null default now()
);
create index if not exists uploads_user_idx on uploads (user_id, created_at desc);

create index if not exists room_lots_room_status_idx on room_lots (room_id, status);
create index if not exists room_lots_buyer_idx on room_lots (buyer_id, status);
create index if not exists room_members_role_idx on room_members (room_id, member_role);
create index if not exists sessions_expires_idx on sessions (expires_at);
create index if not exists players_sport_base_idx on players (sport, base_price desc);
create index if not exists players_sport_role_idx on players (sport, role);
create index if not exists rooms_public_idx on rooms (visibility, status, created_at desc);
create index if not exists bids_user_idx on bids (user_id);
create index if not exists trades_to_user_idx on trades (to_user_id, status);
