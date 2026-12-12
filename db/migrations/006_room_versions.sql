-- BIDVERSE migration 006: cross-instance room version
--
-- Every room mutation bumps rooms.rev inside the same transaction that changed
-- the auction (or immediately after it for the few single-statement writes).
-- The version is the gap detector for LISTEN/NOTIFY: PostgreSQL does not queue
-- notifications, so a client that sees a jump, or a client whose heartbeat
-- reports a different version, fetches one authoritative snapshot.

alter table rooms add column if not exists rev bigint not null default 0;
