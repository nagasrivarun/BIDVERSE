# Row Level Security

`db/migrations/004_rls.sql` enables RLS and defines policies for the user-owned and room-scoped tables. The policies are verified by `npm run test:rls` against a **non-owner** database role.

## How the policies work

The current user is read from a session setting:

```sql
select set_config('bidverse.user_id', '42', true);  -- true = transaction-local
```

Policies:

| Table | Who can see / change |
| --- | --- |
| `users` | Only the row whose `id` matches the setting |
| `sessions` | Only rows for that user |
| `rooms` | Host, or a room member (`room_members` row for that user) |
| `room_members` | Only the caller's own membership row |
| `room_lots` | Any member of the lot's room |
| `bids` | Members of the room; inserts must be by the caller, in their own room |
| `messages` | Members of the room; inserts must be by the caller, in their own room |

Community, league, player and audit tables are intentionally left without policies; they are not per-user private data, and the API already restricts writes.

## Why the app still enforces authorization in code

PostgreSQL does not apply RLS to the table **owner** (and superusers bypass it) unless `FORCE ROW LEVEL SECURITY` is set. The application connects with its own schema owner by default, so:

- the API layer (`server/api.js`, `auction.js`, `trade.js`, `community.js`) is the authoritative authorization control;
- the policies protect any access through a restricted role, and are ready for a deployment that adopts one.

Setting `FORCE ROW LEVEL SECURITY` on the app's own connection would require wrapping every request in a transaction that calls `set_config` — a larger refactor that is not part of this build.

## Adopting the restricted role

1. As a superuser, edit and run `scripts/rls-setup.sql` (replace the password).
2. Grant the role access to tables created later, or set default privileges as shown in that file.
3. Point the app at the new role:
   ```bash
   DATABASE_URL='postgres://bidverse_app:<password>@host:5432/bidverse'
   ```
4. Because the server does not set `bidverse.user_id` per transaction, a restricted role will see **no rows** until that is added. The practical path is to use the restricted role for read-only analytics or a separate service that sets the setting, while the main API keeps its owner connection.

If you want the API itself to run under RLS, the required change is: acquire a connection per request, `BEGIN`, `select set_config('bidverse.user_id',$1,true)`, run the handler's queries on that connection, then `COMMIT`. That is a deliberate architectural change, not a configuration flag, and it is listed as a remaining limitation.

## Verifying

```bash
DATABASE_URL='postgres://...' npm run test:rls
```

The suite creates a temporary role, grants access, connects as it, and confirms:

- a participant sees only their own user and membership rows;
- both participants see their shared room;
- a stranger sees neither the room nor other accounts;
- a stranger cannot insert a bid into the room;
- a participant cannot insert a bid attributed to another user.

It then drops the role. If the database user cannot create roles, the script reports that rather than claiming a pass.
