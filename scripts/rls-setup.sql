-- Optional production hardening: create a restricted application role.
-- Run once as a database superuser (or the schema owner), replacing the password.
-- Never commit the real password; pass it to the app through DATABASE_URL.

create role bidverse_app login password 'REPLACE_WITH_A_STRONG_PASSWORD' nosuperuser nocreatedb nocreaterole;

grant usage on schema public to bidverse_app;
grant select, insert, update, delete on all tables in schema public to bidverse_app;
grant usage, select on all sequences in schema public to bidverse_app;

-- Keep the grants for tables created later by the same role that owns the schema.
-- alter default privileges for role bidverse in schema public
--   grant select, insert, update, delete on tables to bidverse_app;
-- alter default privileges for role bidverse in schema public
--   grant usage, select on sequences to bidverse_app;

-- Then point the application at this role:
--   DATABASE_URL=postgres://bidverse_app:<password>@<host>:5432/bidverse
-- The server only benefits from the policies when the connecting role is NOT the
-- table owner. API-level authorization remains the primary control.
