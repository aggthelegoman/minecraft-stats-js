# Publishing and app-store templates

This directory contains the image-publishing workflow and the manifests for the
self-hosted app catalogs. The runtime web app does not use any of these files.

## Published images

`.github/workflows/publish-image.yml` builds `linux/amd64` and `linux/arm64`
images and pushes them to GitHub Container Registry:

```text
ghcr.io/aggthelegoman/minecraft-stats-js:main
ghcr.io/aggthelegoman/minecraft-stats-js:latest
ghcr.io/aggthelegoman/minecraft-stats-js:0.1.1
ghcr.io/aggthelegoman/minecraft-stats-js:0.1
ghcr.io/aggthelegoman/minecraft-stats-js:sha-<commit>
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

### Docker Hub mirror (optional)

The workflow can mirror every tag it publishes to Docker Hub without rebuilding.

1. Create a Docker Hub account and an access token with read/write permission.
2. Add repository secrets **`DOCKERHUB_USERNAME`** (the account name) and
   **`DOCKERHUB_TOKEN`** (the access token).
3. Re-run the workflow. The mirror step is skipped automatically when the
   secrets are absent.

The mirrored image is
`docker.io/<DOCKERHUB_USERNAME>/minecraft-stats-js:<tag>`.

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

Use it in one of two ways:

- **Official store:** open a pull request against
  <https://github.com/IceWhaleTech/CasaOS-AppStore> adding the `MinecraftStats`
  folder under `Apps/`. The official store is curated and its CI rebuilds the
  published `store.json`.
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

To publish:

1. Fork <https://github.com/runtipi/runtipi-appstore>.
2. Copy `deploy/runtipi/apps/minecraft-stats` to `apps/minecraft-stats`.
3. Run the store's own checks (`bun install`, then its test/lint commands).
4. Open a pull request.

For each release, update `version` in `config.json`, the image tag in
`docker-compose.yml`, and `updated_at` / `tipi_version`.

Runtipi also supports private app stores. Point it at a repository with the same
`apps/<app-id>/` layout if you do not want to wait for the public catalog.

---

## Release checklist

1. Update `package.json` and `package-lock.json` versions.
2. Update the image tag in:
   - `templates/minecraft-stats-js.xml`
   - `deploy/casaos/Apps/MinecraftStats/docker-compose.yml`
   - `deploy/runtipi/apps/minecraft-stats/docker-compose.yml`
3. Update `version` / `updated_at` in the Runtipi `config.json`.
4. Commit, push `main`, then tag `vX.Y.Z` and push the tag.
5. Confirm the GHCR packages are public and both architectures are present:

   ```bash
   docker buildx imagetools inspect \
     ghcr.io/aggthelegoman/minecraft-stats-js:X.Y.Z
   ```

6. Open the catalog pull requests or the Unraid submission.

## Remaining manual requirements

- A GitHub account with permission to publish packages for this repository.
- A Docker Hub account and access token for the optional mirror.
- An Unraid account for the Community Apps submission form.
- Public GHCR package visibility.
- Catalog pull requests are maintained by their own reviewers; nothing here
  guarantees acceptance.
