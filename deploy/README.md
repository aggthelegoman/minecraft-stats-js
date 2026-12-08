# Publishing and app-store templates

This directory contains the image-publishing workflow and the manifests for the
self-hosted app catalogs. The runtime web app does not use any of these files.

## Published images

`.github/workflows/publish-image.yml` builds `linux/amd64` and `linux/arm64`
images, pushes them to GitHub Container Registry, then mirrors the same tags to
Docker Hub:

```text
ghcr.io/aggthelegoman/minecraft-stats-js:main
ghcr.io/aggthelegoman/minecraft-stats-js:latest
ghcr.io/aggthelegoman/minecraft-stats-js:0.1.1
ghcr.io/aggthelegoman/minecraft-stats-js:0.1
ghcr.io/aggthelegoman/minecraft-stats-js:sha-<commit>

aggthelegoman/minecraft-stats-js:main
aggthelegoman/minecraft-stats-js:latest
aggthelegoman/minecraft-stats-js:0.1.1
aggthelegoman/minecraft-stats-js:0.1
aggthelegoman/minecraft-stats-js:sha-<commit>
```

`main` publishes branch and `latest` tags. A `v*.*.*` tag publishes the semantic
version tags and moves `latest`.

### First publish

1. Commit and push this directory **and** `.github/workflows/publish-image.yml`
   to `main`.
2. In the GitHub repository, open **Settings → Actions → General** and set
   **Workflow permissions** to **Read and write permissions**. The workflow
   needs this to push packages with `GITHUB_TOKEN`.
3. Watch **Actions → Publish container image**.
4. Open the package at
   `https://github.com/users/aggthelegoman/packages/container/minecraft-stats-js/settings`
   and set its visibility to **Public**. Anonymous installs from Unraid, CasaOS
   and Runtipi fail while the package is private.
5. Create a release tag to produce versioned tags:

   ```bash
   git tag -a v0.1.1 -m "v0.1.1"
   git push origin v0.1.1
   ```

The manifests below pin `0.1.1`. Update them when you publish a new release.

### Docker Hub mirror

The workflow mirrors every tag it publishes to Docker Hub without rebuilding, so
both registries serve the same multi-arch manifests. It is enabled by the
repository secrets **`DOCKERHUB_USERNAME`** (the Docker ID, not the email) and
**`DOCKERHUB_TOKEN`** (an access token with read/write permission). The repository
`minecraft-stats-js` must exist under that namespace; keep it public so anonymous
pulls work. If either secret is absent, the mirror steps are skipped.

The mirrored image is
`docker.io/<DOCKERHUB_USERNAME>/minecraft-stats-js:<tag>`. Mirroring only copies
the tags produced by the current run, so re-run the workflow on a release tag if
the Docker Hub copy is missing version tags.

### Docker Hub overview

Docker Hub only hosts the image and a Markdown "Overview"; it does not serve a
Compose file. The repository therefore ships:

- `docker-compose.hub.yml` — a pull-only Compose stack (web app + MariaDB) that
  uses the published image instead of building from source.
- `deploy/dockerhub/overview.md` — the Docker Hub description: quick start, the
  full Compose template, and a table of the main web app and database
  environment variables.

The **Update Docker Hub overview** step in
`.github/workflows/publish-image.yml` PATCHes the repository description from
`deploy/dockerhub/overview.md` on every publish. Docker Hub only accepts
description updates from a PAT with the **Read, Write, & Delete** (admin) scope;
a token with only **Read & Write** still pushes images but gets HTTP `403` from
the description API. The step therefore tries the optional
**`DOCKERHUB_DESCRIPTION_TOKEN`** secret first and falls back to
`DOCKERHUB_TOKEN`. A rejected update is logged as a workflow warning and does
not fail the image publish. Either give `DOCKERHUB_TOKEN` the wider scope or add
an admin-scoped `DOCKERHUB_DESCRIPTION_TOKEN` secret, then re-run the workflow.

### Why not linuxserver.io

LinuxServer.io builds and maintains its own images. It does not generally adopt
third-party images. Publishing to GHCR and Docker Hub and submitting to the
catalogs below is the supported path.

---

## Unraid Community Apps

Files:

- `ca_profile.xml` (repository root) — required author/repository profile.
- `templates/minecraft-stats-js.xml` — the Docker app template.
- `deploy/unraid/README.md` — the page shown as **ReadMe** in Community Apps.
- `deploy/assets/icon.png` — public raw icon URL.

The app template points at a single web container. Unraid templates cannot
install two containers in one click, so the README walks users through creating
a database on an existing MariaDB container. The app creates its own tables on
first start.

**Status:** submitted and live in Community Apps as **Minecraft-Stats** (first
seen 2026-12-07). Community Apps reads the template from `main`, so edits for
future releases go live on the next catalog scan; resubmitting is not normally
required.

Submission requires:

- A public, active GitHub repository.
- An OSI-approved license in the repository root. This repository uses MIT.
- `ca_profile.xml` with a non-empty `<Profile>`.
- At least one valid Docker or plugin XML template.

Steps:

1. Push the files to `main`.
2. Sign in at <https://ca.unraid.net/submit/new>.
3. Add `https://github.com/aggthelegoman/minecraft-stats-js` as the repository.
4. Run the scan, fix anything it reports, and submit.
5. Approved apps appear after the next catalog build.

For each release, update `<Repository>` and `<Date>` in
`templates/minecraft-stats-js.xml`. Community Apps caches the template, so the
new tag can take a while to appear.

---

## CasaOS / ZimaOS

File:

- `deploy/casaos/Apps/MinecraftStats/docker-compose.yml`

The compose file bundles MariaDB and carries the `x-casaos` metadata used by the
app store. The app creates the schema on first start, so no host-mounted
`schema.sql` is required.

**Status:** the official-store pull request is open at
<https://github.com/IceWhaleTech/CasaOS-AppStore/pull/1206>, and a third-party
store is already published at
<https://cdn.jsdelivr.net/gh/aggthelegoman/minecraft-stats-casaos-store@gh-pages/store.json>
(rebuilt from
<https://github.com/aggthelegoman/minecraft-stats-casaos-store>).

Use it in one of three ways:

- **Custom store (available now):** add the `store.json` URL above as an app
  store source in CasaOS/ZimaOS.
- **Official store:** the pull request above adds the `MinecraftStats` folder
  under `Apps/`. The official store is curated and its CI rebuilds the published
  `store.json` after merge.
- **Custom app:** paste the compose file into CasaOS's custom-app / compose
  installer and change the default database, root, admin and session passwords
  before starting.

CasaOS/ZimaOS v2 clients read a generated `store.json`, not a raw source
directory. If you fork a store, use the official build tooling from
`IceWhaleTech/CasaOS-AppStore` to produce `dist/store.json`.

Before publishing, replace the `icon`, `thumbnail` and `screenshot_link` raw
URLs if the repository moves. The compose file references `main`, so those
assets work as soon as they are pushed.

---

## Runtipi

Files:

- `deploy/runtipi/apps/minecraft-stats/config.json`
- `deploy/runtipi/apps/minecraft-stats/docker-compose.yml`
- `deploy/runtipi/apps/minecraft-stats/metadata/description.md`
- `deploy/runtipi/apps/minecraft-stats/metadata/logo.jpg`

The app uses Runtipi's compose schema v2 (`x-runtipi.schema_version: 2`,
`internal_port: 3000`, `is_main: true`) and bundles MariaDB. The config form
generates the database, root, admin and session passwords.

**Status:** the official Runtipi store no longer accepts new applications, so
this manifest is intended for a private or community store instead of a pull
request against `runtipi/runtipi-appstore`.

To publish it as a community store:

1. Copy `deploy/runtipi/apps/minecraft-stats` to `apps/minecraft-stats` in a
   repository with the same `apps/<app-id>/` layout.
2. Add it as a custom app store in Runtipi.
3. Update the manifest and re-publish whenever a release changes the image tag.

For each release, update `version` in `config.json`, the image tag in
`docker-compose.yml`, and `updated_at` / `tipi_version`.

---

## Release checklist

1. Update `package.json` and `package-lock.json` versions.
2. Update the image tag in:
   - `templates/minecraft-stats-js.xml`
   - `deploy/casaos/Apps/MinecraftStats/docker-compose.yml`
   - `deploy/runtipi/apps/minecraft-stats/docker-compose.yml`
3. Update `version` / `updated_at` in the Runtipi `config.json`.
4. Commit, push `main`, then tag `vX.Y.Z` and push the tag.
5. Confirm both registries are public and both architectures are present:

   ```bash
   docker buildx imagetools inspect \
     ghcr.io/aggthelegoman/minecraft-stats-js:X.Y.Z

   docker buildx imagetools inspect \
     aggthelegoman/minecraft-stats-js:X.Y.Z
   ```

6. Push the updated manifests. Unraid picks up template changes from `main` on
   its next catalog scan, and the third-party CasaOS store rebuilds `gh-pages`
   on push.

## Remaining manual requirements

- A GitHub account with permission to publish packages for this repository.
- A Docker Hub account and access token, configured as repository secrets.
- Public visibility for both the GHCR package and the Docker Hub repository.
- The Unraid listing is live; resubmit only if it is removed from the catalog.
- Catalog pull requests are maintained by their own reviewers; nothing here
  guarantees acceptance.
