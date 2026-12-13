# Database backup, restore and recovery

This document covers the **application-level** backup procedure, the drill that
proves it works, and the operational expectations (frequency, retention, RPO/RTO).
It is deliberately explicit about what has and has not been demonstrated.

## What has been demonstrated

Last executed **12 December 2026** against the current schema (eight migrations,
including `008_upload_visibility.sql`). Command:

```bash
DATABASE_URL=postgres://bidverse:bidverse@127.0.0.1:54329/bidverse \
  DRILL_REPORT=/tmp/drill-report.json npm run db:drill
```

| Item | Status | Evidence |
| --- | --- | --- |
| Backup taken from the live database | **PASS** | 2,394 rows across 34 tables, 121,858 bytes gzip (119.0 KiB), backup 509 ms |
| Integrity / checksum | **PASS** | SHA-256 `63f7bba5f835f871876d4cd91446efbd077051258af9d20a883727751665e1fe` verified by the restore before any write |
| Restore into a **separate** database | **PASS** | `bidverse_restore_20261212T06502`, created for the drill and dropped at the end; the active database was not written |
| Schema/migrations applied by the restore | **PASS** | `db/schema.sql` + all 7 prior migrations; migration 008 column and visibility check constraint present after restore |
| Upload metadata, ownership, visibility, quota | **PASS** | 60 files / 4,200 bytes in rows and on disk; visibility private 6 / public 54; 0 missing owners, 0 bad sizes/names; per-account and global quota match exactly |
| Users, teams, leagues, players, rooms, bids, community | **PASS** | Row counts equal for every table; users 233, teams 30, leagues 9, players 53, rooms 74, bids 56, posts 25 |
| AI knowledge tables | **PASS** | `knowledge_documents`, `knowledge_chunks`, `ai_runs` and `ai_usage` restored with matching row counts; the generated chunk `search` column is skipped on insert and rebuilt by PostgreSQL |
| Referential integrity | **PASS** | 0 orphans across uploads, posts/comments/likes, trades, members, lots and bids; no upload without a live owner |
| Application starts against the restored database | **PASS** | health 200, readiness 200 (database, listener, uploads writable), register 201, login 200 |
| Authorized and denied image access after restore | **PASS** | restored public image 200 `public, max-age=86400` anonymously; restored private image 404 `no-store` anonymously; new avatar 200 |
| Room creation and snapshot on the restored database | **PASS** | create 201, snapshot 200, `/api/me` without a cookie 401 |
| Timing (local, same host) | **PASS** | backup 509 ms, restore 2,193 ms, whole drill 3,018 ms plus verification/boot |
| Managed production backup service | **NOT TESTED** | No provider account; see "Local drill vs production service" |

47 checks passed, 0 failed. The drill is not a production-sized test and both source
and target live on the same host; treat it as proof of the procedure, not of disaster
recovery.

Reproduce it:

```bash
DATABASE_URL=postgres://bidverse:bidverse@127.0.0.1:54329/bidverse npm run db:drill
```

The drill creates, uses and drops its own database. It refuses to run if the
server cannot create databases; it never writes to the active database.

## Why not `pg_dump`

`pg_dump`/`pg_restore`/`psql` are not installed in every environment this project
runs in (the embedded PostgreSQL bundle ships only `initdb`, `pg_ctl` and
`postgres`). The scripts therefore use the driver the application already has:

- **Backup** (`scripts/db-backup.mjs`): `select to_jsonb(t)::text from <table>` for
  every table in `public`. PostgreSQL does the type conversion, so timestamps,
  numerics, arrays and `bytea` round-trip without a CSV dialect to get wrong.
- **Restore** (`scripts/db-restore.mjs`): runs `scripts/migrate.mjs` against the
  target (schema + migrations), then loads every row with
  `jsonb_populate_record` in foreign-key order inside one transaction, and
  advances every sequence past its column's maximum. Generated columns (such as
  the knowledge chunk full-text `search` vector) are excluded from the insert and
  rebuilt by PostgreSQL; a dump stays restorable after a generated column is added.

If `pg_dump` is available, prefer it for production and keep this path as the
fallback: it captures the schema too. This repository's schema is fully described
by `db/schema.sql` and `db/migrations/*.sql`, which is why the logical dump stores
data only — the restore always applies the code's own schema version.

## Commands

```bash
# 1. Backup the active database (default: backups/bidverse-<timestamp>.json.gz)
DATABASE_URL=postgres://user:pass@host:5432/bidverse npm run db:backup
DATABASE_URL=... npm run db:backup -- --out /secure/path/bidverse.json.gz

# 2. Create an empty target database (any client), for example:
#    createdb bidverse_restore            (or: psql -c 'create database bidverse_restore')
# 3. Restore into it (refuses the source database and non-empty targets)
TARGET_DATABASE_URL=postgres://user:pass@host:5432/bidverse_restore \
  npm run db:restore -- --file backups/bidverse-....json.gz

# 4. Full drill: create a separate database, back up, restore, verify, boot the app, drop it
DATABASE_URL=... npm run db:drill
```

`db:restore` options:

- `--force` — replace the rows of a non-empty target (truncate, then load). The
  drill uses this because a freshly migrated database already contains schema
  seed rows.
- `--no-migrate` — skip applying the schema (target already migrated).

Safety rules enforced by the scripts:

- the backup's SHA-256 is verified before any write; a corrupted or edited file
  is refused;
- a restore into the database named in the backup is refused outright;
- a non-empty target is refused unless `--force`;
- all data loads inside one transaction, so a failure leaves the target empty.

## Permissions

| Task | Needs |
| --- | --- |
| Backup | `CONNECT` on the database, `SELECT` on every table it contains |
| Migrate | `CREATE`/`ALTER` on schema `public` (normally the owner) |
| Restore into a new database | `CREATEDB` for the role, or a database pre-created by an operator |
| Restore into an existing database | `INSERT`/`TRUNCATE` on its tables |
| Drill | `CREATEDB` plus everything above |

No superuser is required. `pg_terminate_backend` (used by the drill to drop its
own database) needs the same privileges as the owning role, or superuser.

## What the dump contains

The file holds **account data**: password hashes, session records, private
messages, community posts and moderation records, plus the rate-limit and upload
accounting tables. Treat a backup as a secret:

- the file is written with mode `0600` under `backups/` (`backups/` is git-ignored);
- it is **not** encrypted by these scripts — encrypt at rest (age/gpg, encrypted
  volume, or a provider that encrypts snapshots) before storing it off-host;
- never commit it, and never paste its contents into an issue.

## Frequency, retention, RPO and RTO

Recommended baseline for this application:

| Topic | Recommendation |
| --- | --- |
| Frequency | Daily full logical backup **plus** the provider's continuous backup / point-in-time recovery if available |
| Retention | 7 daily, 4 weekly, 12 monthly; keep at least one restore-tested copy |
| Where | Off the database host, encrypted, with access control and an audit trail |
| RPO (data loss window) | With daily backups only: up to 24 h. With provider PITR: minutes. **Not zero** — there is no WAL archiving in this repository |
| RTO (time to recover) | Measured locally: **~0.9 s** for 1.5k rows (backup + migrate + load + verify), plus application boot. Production depends on data size, network and how fast the provider can provision a database; measure it in your environment |
| Restore verification | Run `npm run db:drill` against a copy on a schedule (weekly is a reasonable start) and after every schema migration |

Recovery procedure for an incident:

1. Stop writers (drain the instances / put the app in maintenance).
2. Restore the chosen backup into a **new** database (never in place).
3. Verify counts and integrity (`db:drill` logic, or at least the counts printed by `db:restore`).
4. Start one instance against it, run the smoke checks (`/api/health`, `/api/ready`,
   sign-in, one room snapshot, one avatar load).
5. Scrape `/api/internal/metrics` (with `METRICS_TOKEN`) and confirm
   `bidverse_db_query_failures_total` stays flat and
   `bidverse_bus_listener_connected` is 1.
6. Point `DATABASE_URL` at the restored database and start the remaining instances.
7. Keep the damaged database untouched until the incident is reviewed.

### Observability during a recovery

- `/api/ready` returns 503 while the new database is unreachable or still restoring,
  then 200 once the probe succeeds. `/api/health` stays 200 the whole time; do not use
  it to decide whether the restore is finished.
- Uploads fail with 503 during the outage and the rate limiter falls back to a
  per-process counter (still enforcing). Neither weakens authentication. See
  [observability.md](observability.md) for the metric names and the investigation
  procedure.
- The upload volume is separate from the database. Restore it from its own backup and
  check that the restored `uploads.visibility` rows point at files that exist; the
  server returns 404 (never an error page) for a row whose file is missing.

## Local drill vs production backup service

The drill proves the **procedure** and the **scripts** against a real PostgreSQL
server. It does not make this a disaster-recovery solution:

- there is no scheduler, retention policy, offsite copy, encryption or alerting
  in this repository;
- the backup and the database live on the same host in the drill, so it does not
  cover losing that host;
- a managed provider (Neon, RDS, Supabase, Render) can supply PITR, cross-region
  copies and automated retention that this project does not reimplement.

Do not claim disaster-recovery readiness for a production deployment until a
restore has been executed against a copy of the **production** database, in the
provider's environment, with the provider's own backup mechanism included.
