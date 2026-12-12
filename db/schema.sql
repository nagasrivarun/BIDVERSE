create table if not exists users(
  id bigserial primary key,
  username text not null unique,
  display_name text not null,
  password_hash text not null,
  created_at timestamptz not null default now(),
  constraint users_username_format check (username ~ '^[a-z0-9_]{3,20}$')
);

create table if not exists sessions(
  token text primary key,
  user_id bigint not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions(user_id);

create table if not exists teams(
  id bigserial primary key,
  sport text not null check (sport in ('cricket','kabaddi','football')),
  name text not null,
  short text not null,
  color text not null,
  key text not null unique,
  unique (sport, name)
);

create table if not exists leagues(
  id bigserial primary key,
  name text not null unique,
  sport text not null check (sport in ('cricket','kabaddi','football')),
  category text not null,
  mark text not null,
  c1 text not null,
  c2 text not null,
  description text not null
);

create table if not exists league_teams(
  league_id bigint not null references leagues(id) on delete cascade,
  team_id bigint not null references teams(id) on delete cascade,
  primary key (league_id, team_id)
);

create table if not exists players(
  id bigserial primary key,
  sport text not null check (sport in ('cricket','kabaddi','football')),
  name text not null,
  role text not null,
  nation text not null check (nation in ('Indian','Overseas')),
  country text not null,
  base_price numeric(10,2) not null check (base_price > 0),
  unique (sport, name)
);

create table if not exists rooms(
  id bigserial primary key,
  code text not null unique,
  host_id bigint not null references users(id) on delete cascade,
  sport text not null check (sport in ('cricket','kabaddi','football')),
  competition text not null,
  auction_mode text not null,
  visibility text not null default 'Public' check (visibility in ('Public','Private')),
  purse numeric(10,2) not null check (purse > 0 and purse <= 1000),
  bid_timer int not null check (bid_timer in (5,10,15,20,25)),
  status text not null default 'waiting' check (status in ('waiting','live','complete')),
  current_position int,
  current_bid numeric(10,2),
  current_bidder_id bigint references users(id) on delete set null,
  lot_ends_at timestamptz,
  lot_phase text not null default 'bidding' check (lot_phase in ('bidding','sold','unsold','complete')),
  phase_ends_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists rooms_status_idx on rooms(status, sport);

create table if not exists room_members(
  room_id bigint not null references rooms(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  team_id bigint not null references teams(id),
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id),
  unique (room_id, team_id)
);

create table if not exists room_lots(
  id bigserial primary key,
  room_id bigint not null references rooms(id) on delete cascade,
  player_id bigint not null references players(id),
  position int not null,
  status text not null default 'pending' check (status in ('pending','sold','unsold')),
  price numeric(10,2),
  buyer_id bigint references users(id) on delete set null,
  decided_at timestamptz not null default now(),
  unique (room_id, position)
);
create index if not exists room_lots_room_idx on room_lots(room_id);

create table if not exists bids(
  id bigserial primary key,
  room_id bigint not null references rooms(id) on delete cascade,
  player_id bigint not null references players(id),
  user_id bigint not null references users(id) on delete cascade,
  amount numeric(10,2) not null,
  created_at timestamptz not null default now()
);
create index if not exists bids_room_idx on bids(room_id, created_at desc);

create table if not exists messages(
  id bigserial primary key,
  room_id bigint not null references rooms(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 200),
  created_at timestamptz not null default now()
);
create index if not exists messages_room_idx on messages(room_id, id);

-- upgrades for databases created before pending lots existed
alter table room_lots alter column status set default 'pending';
alter table room_lots drop constraint if exists room_lots_status_check;
alter table room_lots add constraint room_lots_status_check check (status in ('pending','sold','unsold'));

