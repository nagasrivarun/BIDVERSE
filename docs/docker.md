# Running BIDVERSE with Docker Compose

`docker-compose.yml` starts three containers on one private network:

| Service | Image | Purpose |
| --- | --- | --- |
| `db` | `postgres:16-alpine` | PostgreSQL 16, data in the `bidverse_pg` volume |
| `migrate` | built from the project `Dockerfile` | one-shot `scripts/migrate.mjs --seed`, exits 0 |
| `app` | built from the project `Dockerfile` | Node API + WebSocket + SPA on port 3000, uploads in `bidverse_uploads` |

`app` waits for PostgreSQL and for the migration job to finish successfully before it starts.

> **Not executed in this environment.** Docker is not installed in the build sandbox
> that produced this repository, so this stack has been written and reviewed but
> never started here. Run the smoke test below before relying on it.

## Requirements

- Docker Engine 24+ with the Compose v2 plugin (`docker compose version`)
- About 1 GB of free disk for the Node image, the PostgreSQL image and the volumes

## Start

```bash
cp .env.docker.example .env
# edit .env: set SESSION_SECRET (openssl rand -hex 32) and POSTGRES_PASSWORD
docker compose up -d --build
```

The app is published on `http://localhost:${APP_PORT}` (default 3000).
`APP_ORIGIN` and `PUBLIC_BASE_URL` must match the URL you open, or mutations will
be refused with 403 and verification links will point at the wrong host.

First start builds the image (only production dependencies are installed), starts
PostgreSQL, applies the schema and migrations, seeds the demo catalogue when the
`teams` table is empty, then starts the app.

## Check the stack

```bash
docker compose ps                 # app should be "healthy"
curl -fsS http://localhost:3000/api/health
docker compose logs --tail=50 app
docker compose exec db pg_isready -U bidverse -d bidverse
```

`/api/health` returns `{"ok":true,"database":"postgresql","features":{...}}`.
`features.email`, `features.google` and `features.ai` are `false` unless the
corresponding keys are set in `.env`.

## Logs and shell

```bash
docker compose logs -f app        # follow application logs
docker compose logs migrate       # migration output
docker compose exec app sh        # shell inside the app container
docker compose exec db psql -U bidverse -d bidverse
```

## Stop and start

```bash
docker compose stop               # stop containers, keep volumes
docker compose start              # start again
docker compose down               # remove containers and network, keep volumes
```

`docker compose down -v` deletes the PostgreSQL and upload volumes with all data.
Use it only when you intend to start from an empty database.

## Persistence

- `bidverse_pg` holds the PostgreSQL data directory. `docker compose down` keeps it;
  `docker compose down -v` destroys it.
- `bidverse_uploads` is mounted at `/data/uploads` (`UPLOAD_DIR`) and holds profile
  photos and community post images.
- The Compose volumes are separate from the `.pgdata/` and `.uploads/` directories
  used by `npm start`, so the two setups never overwrite each other.

Redeploying (`docker compose up -d --build`) keeps both volumes; the migration job
runs again and is idempotent.

## Back up and restore

```bash
# database
docker compose exec -T db pg_dump -U bidverse -d bidverse > backup.sql
# uploads
docker run --rm -v bidverse_bidverse_uploads:/data -v "$PWD":/out alpine \
  tar czf /out/uploads.tgz -C /data .

# restore (empty stack)
cat backup.sql | docker compose exec -T db psql -U bidverse -d bidverse
docker run --rm -v bidverse_bidverse_uploads:/data -v "$PWD":/out alpine \
  tar xzf /out/uploads.tgz -C /data
```

The volume names are prefixed with the Compose project name (`bidverse_`), which is
set explicitly at the top of `docker-compose.yml`.

## Reset procedures

```bash
# re-run migrations on the existing database
docker compose run --rm migrate

# wipe everything and start fresh (DESTROYS all data and uploads)
docker compose down -v
docker compose up -d --build
```

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Set SESSION_SECRET in .env` on `docker compose up` | Create `.env` from `.env.docker.example` and set `SESSION_SECRET`. |
| `migrate` exits non-zero, app never starts | Read `docker compose logs migrate`. Usually a wrong `POSTGRES_PASSWORD` or an unreachable `db`. |
| App is `unhealthy` but responds to curl | The healthcheck uses `node fetch` inside the container; check `docker compose logs app`. |
| 403 on login/registration | `APP_ORIGIN` does not match the browser origin. Fix `.env` and `docker compose up -d`. |
| WebSocket does not connect | A reverse proxy in front of the stack must forward the `Upgrade`/`Connection` headers on `/ws`. |
| Uploads disappear after redeploy | The `bidverse_uploads` volume was removed, or `UPLOAD_DIR` was overridden away from `/data/uploads`. |
| Port 3000 already in use | Set `APP_PORT=3001` in `.env`. |
| Verification email never arrives | No email provider configured: links are only in `docker compose logs app`. Set `RESEND_API_KEY`/`MAIL_FROM` or `EMAIL_API_URL`/`EMAIL_API_KEY`. |

## Smoke test procedure

Run this after any change to the Docker files, and report the result honestly.

```bash
set -e
cp .env.docker.example .env
sed -i 's/^SESSION_SECRET=.*/SESSION_SECRET=smoke-test-secret-only/' .env

docker compose config -q                 # 1. interpolation + schema validate
docker compose up -d --build             # 2. build and start
docker compose ps                        # 3. db/app healthy, migrate exited 0

# 4. health + SPA assets
curl -fsS http://localhost:3000/api/health
curl -fsS -o /dev/null -w '%{http_code}\n' http://localhost:3000/app.js

# 5. the static allowlist still blocks secrets inside the image
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/.env          # expect 404
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/server/api.js # expect 404

# 6. register, verify session, create a room
curl -fsS -c /tmp/bv.jar -H 'content-type: application/json' \
  -d '{"username":"smoke_user","displayName":"Smoke","password":"auction123"}' \
  http://localhost:3000/api/auth/register
curl -fsS -b /tmp/bv.jar http://localhost:3000/api/me
curl -fsS -b /tmp/bv.jar -H 'content-type: application/json' \
  -d '{"competition":"IPL 2027","auctionMode":"Practice Auction","team":"mumbai","visibility":"Public","bidTimer":5,"purse":80}' \
  http://localhost:3000/api/rooms

# 7. persistence across a restart
docker compose restart app
curl -fsS http://localhost:3000/api/health
docker compose exec -T db psql -U bidverse -d bidverse -c \
  "select count(*) from users where username='smoke_user';"   # expect 1

# 8. clean up (keeps volumes)
docker compose down
```

Expected: every curl returns 200 (except the two 404s in step 5), `docker compose ps`
shows `db` and `app` healthy and `migrate` exited with code 0, and the user row
survives the restart.

## Production notes

- Put a TLS-terminating reverse proxy in front of the stack, forward WebSocket
  upgrades on `/ws`, and set `TRUST_PROXY=1` only when that proxy overwrites
  `X-Forwarded-Proto`/`X-Forwarded-Host`.
- Set `APP_ORIGIN` and `PUBLIC_BASE_URL` to the public HTTPS origin.
- Use real provider keys, a strong `SESSION_SECRET`, and a strong database password.
- The stack runs a single app instance. Multiple instances need shared WebSocket
  pub/sub and distributed rate limiting first; see [limitations.md](limitations.md)
  and [roadmap.md](roadmap.md).
- Keep PostgreSQL off the public internet: this file does not publish the `db` port.
