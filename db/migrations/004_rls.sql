-- BIDVERSE migration 004: Row Level Security policies (defence in depth)
--
-- These policies are evaluated for any database role that is NOT the table owner.
-- The application keeps using its own connection (usually the owner), so the API
-- layer stays authoritative; see docs/rls.md for adopting the restricted role.
-- The current user is taken from the `bidverse.user_id` setting, which a client
-- sets per transaction with: select set_config('bidverse.user_id', '<id>', true);

alter table users enable row level security;
alter table sessions enable row level security;
alter table rooms enable row level security;
alter table room_members enable row level security;
alter table room_lots enable row level security;
alter table bids enable row level security;
alter table messages enable row level security;

drop policy if exists users_self on users;
create policy users_self on users
  using (id = nullif(current_setting('bidverse.user_id', true), '')::bigint)
  with check (id = nullif(current_setting('bidverse.user_id', true), '')::bigint);

drop policy if exists sessions_self on sessions;
create policy sessions_self on sessions
  using (user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint)
  with check (user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint);

drop policy if exists rooms_participant on rooms;
create policy rooms_participant on rooms
  using (
    host_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    or exists (
      select 1 from room_members m
       where m.room_id = rooms.id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  )
  with check (host_id = nullif(current_setting('bidverse.user_id', true), '')::bigint);

drop policy if exists room_members_self on room_members;
create policy room_members_self on room_members
  using (user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint)
  with check (user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint);

drop policy if exists room_lots_participant on room_lots;
create policy room_lots_participant on room_lots
  using (
    exists (
      select 1 from room_members m
       where m.room_id = room_lots.room_id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  );

drop policy if exists bids_participant on bids;
create policy bids_participant on bids
  using (
    exists (
      select 1 from room_members m
       where m.room_id = bids.room_id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  )
  with check (
    user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    and exists (
      select 1 from room_members m
       where m.room_id = bids.room_id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  );

drop policy if exists messages_participant on messages;
create policy messages_participant on messages
  using (
    exists (
      select 1 from room_members m
       where m.room_id = messages.room_id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  )
  with check (
    user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    and exists (
      select 1 from room_members m
       where m.room_id = messages.room_id
         and m.user_id = nullif(current_setting('bidverse.user_id', true), '')::bigint
    )
  );
