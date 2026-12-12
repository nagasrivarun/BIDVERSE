-- Spectators watch without a team or a purse; managers always hold a team.
-- These invariants are enforced in PostgreSQL so a future API mistake cannot
-- create a spectator that owns a purse, or a manager with no team to bid for.
alter table room_members drop constraint if exists room_members_role_team_check;
alter table room_members add constraint room_members_role_team_check check (
  (member_role = 'spectator' and team_id is null)
  or (member_role = 'manager' and team_id is not null)
);
