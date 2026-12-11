# Minecraft Stats on Unraid

This folder contains the instructions shown by Community Apps. The app template
itself is `templates/minecraft-stats-js.xml` at the repository root.

## Before installing

1. Install a MariaDB container from Community Apps (or use an existing
   MariaDB/MySQL server).
2. Create a database and user for the app. With the official MariaDB image,
   open its console and run:

   ```sql
   CREATE DATABASE IF NOT EXISTS minecraft_stats
     CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   CREATE USER IF NOT EXISTS 'minecraft_user'@'%'
     IDENTIFIED BY 'replace-with-a-real-password';
   GRANT ALL PRIVILEGES ON minecraft_stats.* TO 'minecraft_user'@'%';
   FLUSH PRIVILEGES;
   ```

   Replace `replace-with-a-real-password` with a strong password. The app uses
   that same password in its **Database password** setting.

3. Make sure the MariaDB container publishes port `3306` on the host.

## Install the app

Install **Minecraft Stats** from Community Apps and set at least:

- **Database host**: `172.17.0.1` (the Docker bridge gateway, which is the
  Unraid host). If you put both containers on the same custom Docker network,
  use the MariaDB container name instead.
- **Database password**: the password from step 2.
- **Admin password**: a strong password for `/admin`.

The app creates its tables automatically on first start. This requires the
database user to have `CREATE` on the `minecraft_stats` database, which the
grant above provides.

Open the WebUI, then populate the database. The image bundles the ingestion
scripts. Add a path mapping for your Minecraft server folder (for example
`/mnt/user/minecraft/server` to `/server`) in the Unraid template, then run the
sync from the container console:

```bash
docker exec -it Minecraft-Stats \
  env WORLD_PATH=/server/world \
  python3 ingest/stats_sync.py --dry-run
```

Drop `--dry-run` to write the stats. `usercache.json` is read from `/server`,
the parent of the world folder. The sync also checks `usernamecache.json`,
`whitelist.json`, and `ops.json` when present, and can fall back to Mojang for
unresolved Java UUIDs. Advancements use the same command with
`ingest/advancement_sync.py`. A fresh database shows an empty site, not an error.

With the same path mapping, you can also open **/admin → Sync → Stats source**,
enter `/server/world`, and press *Dry run* or *Sync now*. If your server uses a
non-standard layout, set **Stats folder** / **Advancements folder** too (for
example `/server/world/players/stats` and
`/server/world/players/advancements`). The page can save the path, run on an
interval, and show the parser log, so the console commands above are only needed
for one-off runs or debugging.

If player heads do not download from the admin page, check that the app's
`player_skins` folder is writable by the container (uid/gid `1000`). A
permission error (`EACCES`) means the mapped folder ownership needs to be fixed.

## Updating

The template pins an image tag. Change the **Repository** field to a newer
release tag, or ask for the template to be updated. Release notes and tags are
on GitHub:

<https://github.com/aggthelegoman/minecraft-stats-js/releases>

## Support

<https://github.com/aggthelegoman/minecraft-stats-js/issues>
