# Minecraft Stats JS

A lightweight web app for Minecraft server statistics and advancement
leaderboards. It reads the same `players`, `player_stats` and advancement data
as the original Python tools, and adds a themable web UI, per-player pages and
custom leaderboards.

Supports Minecraft **1.8.9 – 1.12.2** (legacy stats format) and **1.13+**
(modern stats format). The parser detects the format automatically; `MC_VERSION`
is only an optional hint.

- Docker image: `aggthelegoman/minecraft-stats-js`
- Source and full docs: <https://github.com/aggthelegoman/minecraft-stats-js>
- Admin UI: `http://localhost:3000/admin`

## Quick start (Docker Compose)

The stack runs two containers: the web app and a bundled MariaDB database. The
app creates its tables on first start, so no SQL import is needed.

### 1. Download the pull-only Compose file

```bash
mkdir minecraft-stats && cd minecraft-stats
curl -fsSLO https://raw.githubusercontent.com/aggthelegoman/minecraft-stats-js/main/docker-compose.hub.yml
mv docker-compose.hub.yml docker-compose.yml
```

### 2. Create `.env`

```bash
cat > .env <<'EOF'
# Required - change these
DB_PASSWORD=change_me
DB_ROOT_PASSWORD=change_root_me
ADMIN_PASSWORD=change_me_admin

# Recommended
SESSION_SECRET=replace-with-a-long-random-string
SITE_TITLE=My Minecraft Server

# Optional
# PORT=3000
# DB_NAME=minecraft_stats
# DB_USER=minecraft_user
# SERVER_DIR=./server
# WORLD_PATH=/server/world
# USER_CACHE_PATH=/server/usercache.json
# SYNC_INTERVAL_MINUTES=0
# SYNC_ADVANCEMENTS=0
EOF
```

### 3. Start the stack

```bash
docker compose up -d
```

Open <http://localhost:3000>. The admin page is at
<http://localhost:3000/admin> using `ADMIN_USER` / `ADMIN_PASSWORD`.

If port `3000` is already in use, set `PORT=3001` in `.env`. The app still talks
to the database internally on port `3306`.

## Compose template

This is the same file as `docker-compose.hub.yml` in the repository.

```yaml
services:
  db:
    image: mariadb:11.8
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: ${DB_NAME:-minecraft_stats}
      MARIADB_USER: ${DB_USER:-minecraft_user}
      MARIADB_PASSWORD: ${DB_PASSWORD:?Set DB_PASSWORD in .env}
      MARIADB_ROOT_PASSWORD: ${DB_ROOT_PASSWORD:?Set DB_ROOT_PASSWORD in .env}
    volumes:
      - db_data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 30s

  app:
    image: aggthelegoman/minecraft-stats-js:${IMAGE_TAG:-latest}
    restart: unless-stopped
    init: true
    depends_on:
      db:
        condition: service_healthy
    env_file:
      - .env
    environment:
      NODE_ENV: production
      PORT: "3000"
      DB_HOST: db
      DB_PORT: "3306"
      DB_NAME: ${DB_NAME:-minecraft_stats}
      DB_USER: ${DB_USER:-minecraft_user}
      DB_PASSWORD: ${DB_PASSWORD:?Set DB_PASSWORD in .env}
      ADMIN_USER: ${ADMIN_USER:-admin}
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:?Set ADMIN_PASSWORD in .env}
      WORLD_PATH: ${WORLD_PATH:-/server/world}
    ports:
      - "${PORT:-3000}:3000"
    volumes:
      - player_skins:/app/player_skins
      # Minecraft server root (must contain world/ and usercache.json).
      # Mounted read-only; set SERVER_DIR to your actual server path.
      - ${SERVER_DIR:-./server}:/server:ro
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
      interval: 30s
      timeout: 5s
      start_period: 20s
      retries: 3

volumes:
  db_data:
  player_skins:
```

## Environment variables

Values in `.env` are read by Docker Compose for both containers. `DB_PASSWORD`,
`DB_ROOT_PASSWORD` and `ADMIN_PASSWORD` have no safe default and must be set.

| Key | Example value | Required | What it does |
| --- | --- | --- | --- |
| `IMAGE_TAG` | `latest` | No | Image tag to pull. Use a version such as `0.1.1` to pin upgrades. |
| `PORT` | `3000` | No | Host port the web UI is published on. The container always listens on `3000`. |
| `DB_NAME` | `minecraft_stats` | No | Database name. Must match for the app and the bundled MariaDB. |
| `DB_USER` | `minecraft_user` | No | Database user created for the app. |
| `DB_PASSWORD` | `change_me` | **Yes** | Password for `DB_USER`. Must match for the app and the bundled MariaDB. |
| `DB_ROOT_PASSWORD` | `change_root_me` | **Yes** | MariaDB root password. Used only by the bundled database container. |
| `DB_HOST` | `db` | No | Database hostname. Fixed to the bundled `db` service in this template; change it only if you replace that service with an external database. |
| `DB_PORT` | `3306` | No | Internal database port. Keep `3306` for the bundled service. |
| `ADMIN_USER` | `admin` | No | Username for the `/admin` page. |
| `ADMIN_PASSWORD` | `change_me_admin` | **Yes** | Password for the `/admin` page. |
| `SESSION_SECRET` | `long-random-string` | No | Signing key for admin session cookies. If unset, it is derived from the admin credentials. |
| `SESSION_TTL_HOURS` | `12` | No | How long an admin login stays valid. |
| `COOKIE_SECURE` | `0` | No | Set to `1` when the site is served over HTTPS. |
| `SITE_TITLE` | `My Minecraft Server` | No | Title shown in the browser and page header. |
| `SITE_LOGO_URL` | *(blank)* | No | Optional logo URL. Leave blank for the default. |
| `WORLD_PATH` | `/server/world` | No | Container path to the world folder (the one containing `stats/`). Must match the mount below. |
| `USER_CACHE_PATH` | `/server/usercache.json` | No | Path to `usercache.json`, which maps UUIDs to player names. Defaults to the folder above the world. |
| `STATS_PATH` | `/server/world/stats` | No | Optional override when stats JSON files are not in `<world>/stats` (e.g. `/server/world/players/stats`). |
| `ADVANCEMENTS_PATH` | `/server/world/advancements` | No | Optional override when advancement JSON files are not in `<world>/advancements`. |
| `SYNC_INTERVAL_MINUTES` | `0` | No | Automatic sync interval in minutes (`0` = off, max `10080`). The admin UI overrides this. |
| `SYNC_ADVANCEMENTS` | `0` | No | Set to `1` to also import `world/advancements/` after the stats sync. |
| `SYNC_TIMEOUT_MS` | `1800000` | No | Stop a sync after this many milliseconds (default 30 minutes). |
| `MC_STATS_FORMAT` | `auto` | No | Stats format: `auto` (detect each file), `legacy` (1.8–1.12) or `modern` (1.13+). |
| `MC_VERSION` | *(blank)* | No | Optional version hint such as `1.8.9`. Used for mismatch warnings, not to choose the parser. |
| `FETCH_HEADS_ON_DEMAND` | `1` | No | Fetch a missing player head on first request and cache it. Set to `0` to disable outbound requests. |
| `BEDROCK_ALLOW_DEFAULT_SKINS` | `0` | No | Set to `1` to use a default Steve/Alex head when a Bedrock player has no real skin. |
| `PLAYER_SKINS_DIR` | `/app/player_skins` | No | Where cached head images are stored. Keep this on the `player_skins` volume. |

`DB_HOST` and `DB_PORT` are fixed to `db` and `3306` in this Compose file
because they point at the bundled database. The `/admin` page can also set the
world path, sync interval, advancements and format; values saved there take
precedence over the environment defaults above. Advanced ingestion and SFTP
settings are documented in the GitHub README.

## Player names and custom layouts

Minecraft stores stats as `world/stats/<uuid>.json`. The UUID-to-username map
usually lives in `usercache.json` in the **server root**, next to `world/`, not
inside the world folder.

If your server uses a non-standard layout (for example
`world/players/stats` and `world/players/advancements`), set `STATS_PATH` and
`ADVANCEMENTS_PATH` in `.env` or in **/admin → Sync → Stats source**.

Mount the whole server root so both files are visible:

```yaml
    volumes:
      - /path/to/minecraft/server:/server:ro
```

Then keep `WORLD_PATH=/server/world`. The sync will load
`/server/usercache.json` automatically. The sync also checks
`usernamecache.json`, `whitelist.json`, and `ops.json` when present. If you only
mount the world folder, also mount the cache file:

```yaml
    volumes:
      - /path/to/world:/server/world:ro
      - /path/to/minecraft/server/usercache.json:/server/usercache.json:ro
```

`usercache.json` is a cache: entries expire when a player has not joined for a
while. During sync, the importer also checks `usernamecache.json`,
`whitelist.json`, and `ops.json` (when present), and can fall back to Mojang's
profile lookup for unresolved Java UUIDs. Players that still cannot be resolved
are shown as a hyphen-less UUID until a later sync.

## Troubleshooting

- **Missing usernames (UUIDs shown):** make sure the server root is mounted so
  `usercache.json` is visible. Sync also checks `usernamecache.json`,
  `whitelist.json`, and `ops.json` and can fall back to Mojang for unresolved
  Java UUIDs.
- **Player heads not syncing (`EACCES`/permission denied):** the `player_skins`
  volume/folder must be writable by the app container (uid/gid `1000`). Fix the
  mount ownership and retry.
- **No advancements shown:** confirm the advancements path is correct (custom
  layouts can use `world/players/advancements`), enable **Also sync
  advancements** in `/admin`, and run a sync.

## Tags

`latest` follows the newest build from `main`. Published version tags such as
`0.1.1` are cut at release time and stay fixed, so pin one if you want
predictable upgrades:

```yaml
    image: aggthelegoman/minecraft-stats-js:0.1.1
```

If you need the newest fixes before the next release, use `latest` or `main`.
The same tags are published to `ghcr.io/aggthelegoman/minecraft-stats-js`.

## Links

- GitHub repository and full documentation:
  <https://github.com/aggthelegoman/minecraft-stats-js>
- Pull-only Compose template:
  <https://github.com/aggthelegoman/minecraft-stats-js/blob/main/docker-compose.hub.yml>
- Unraid Community Apps: search for **Minecraft-Stats**
- CasaOS / ZimaOS store:
  <https://cdn.jsdelivr.net/gh/aggthelegoman/minecraft-stats-casaos-store@gh-pages/store.json>
