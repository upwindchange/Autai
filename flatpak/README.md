# Flatpak packaging

Source build: `electron-vite build` bundles main + renderer, `electron-builder
--linux dir` packages the unpacked Electron app. All npm dependencies install
**offline** from a pnpm store that the generated sources populate, and the
Electron runtime comes from pinned dist zips — the build phase never touches
the network (a Flathub requirement).

Publishing to Flathub (submission PR and the per-release update flow) is
covered step by step in [FLATHUB.md](FLATHUB.md).

## What each file is

| File | What it is | Who reads it | Who writes it |
|---|---|---|---|
| `io.github.upwindchange.Autai.yml` | The flatpak-builder manifest (pins, permissions, build commands) | `flatpak-builder` | by hand |
| `pnpm-lock.yaml` | Pinned dependency tree, exactly what the offline install reproduces | `pnpm install` inside the build | `generate-sources.sh` (copy of the repo-root lockfile) |
| `generated-sources.json` | Every lockfile package as a checksummed tarball source + the store-packing script | `flatpak-builder` (included from the manifest) | `generate-sources.sh` |
| `generate-sources.sh` | Regenerates the two files above | you | by hand |
| `io.github.upwindchange.Autai.metainfo.xml` | AppStream store listing (Flathub page, release notes, screenshots) | `flatpak-builder` build (from the pinned source tree), flathub CI, `docs/store-listings/` | by hand |
| `io.github.upwindchange.Autai.desktop` | Desktop entry | `flatpak-builder` build (from the pinned source tree) | by hand |

The app repo keeps its root `pnpm-lock.yaml` out of git (dev convenience), so
the flatpak pins its own copy here. `generate-sources.sh` copies the current
root lockfile and derives everything from it.

## What generated-sources.json actually contains

It is a flatpak-builder **source list** (a JSON array of source objects —
URLs, checksums, destinations), not a binary. It has 1295 entries:

- **1290 `file` entries** — one per npm package in the lockfile: tarball URL +
  `sha512` checksum. flatpak-builder downloads each one and refuses it if the
  hash does not match.
- **2 `inline` entries** — plain text embedded as JSON strings:
  - `populate_pnpm_store.py` — the script that unpacks the tarballs into a
    pnpm content-addressed store;
  - `pnpm-manifest.json` — package name → integrity hash map for that script.
    The long `gbAecV…`-style strings in it are base64-encoded sha512 hashes
    (npm's standard SRI format), not compiled anything.
- **2 `script` entries** — small helper scripts (electron-builder arch args,
  node-gyp header symlinks). Neither downloads anything.
- **1 `shell` entry** — runs `populate_pnpm_store.py` before the build
  commands.

## Why these generated files are committed

They look like build output, but they are **pinned build inputs** — the same
category as a lockfile (generated, and still committed):

1. **Reproducibility.** Every dependency is pinned to a URL + hash recorded in
   git. Two builds of the same commit fetch byte-identical inputs.
2. **No network at build time.** Flathub build machines run the build phase
   offline; the tarballs are downloaded beforehand from the list in this file
   and unpacked into a pnpm store, so `pnpm install --offline` works.
3. **Supply chain.** A build that resolved dependencies live would trust
   whatever npm serves that day. Here the accepted hashes are code-reviewed.

Generating it at build time would break all three — and you would still need
pinned checksums somewhere, which is exactly this file.

It changes only when the dependency tree changes (same trigger as the root
lockfile), and regenerating is one command. For normal app development you
never touch it: `pnpm dev` does not read anything in this directory.

## Future updates

Run from the repo root. Keep these in sync — the manifest header lists the
same checklist:

1. **App source pin** — set the git `commit:` in the manifest to the release
   commit (the tree must contain `flatpak/` and `build/icons/`).
2. **Dependency change or release** — `pnpm install`, then
   `./flatpak/generate-sources.sh`. This refreshes `pnpm-lock.yaml` and
   `generated-sources.json` together.
3. **`electron` version bumped in package.json** — update the two Electron
   dist zip URLs and their `sha256` in the manifest (hashes come from the
   release's `SHASUMS256.txt`).
4. **pnpm major bumped** — update the pnpm tarball URL + `sha512` in the
   manifest, and the `--pnpm-store-version` in `generate-sources.sh`
   (`pnpm store path` on your machine shows the store format).
5. Build and test (below), then commit the manifest + the two regenerated
   files together.

## Future testing

```sh
# one-time setup
flatpak install flathub org.freedesktop.Platform//25.08 \
  org.freedesktop.Sdk//25.08 org.freedesktop.Sdk.Extension.node24//25.08 \
  org.electronjs.Electron2.BaseApp//25.08

# build from source and install locally
flatpak-builder --user --install --force-clean _flatpak \
  flatpak/io.github.upwindchange.Autai.yml
# in containers without FUSE add: --disable-rofiles-fuse

# smoke test
flatpak run io.github.upwindchange.Autai

# lints (same ones flathub CI runs)
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest \
  flatpak/io.github.upwindchange.Autai.yml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder builddir _flatpak
flatpak run --command=appstreamcli org.flatpak.Builder validate \
  flatpak/io.github.upwindchange.Autai.metainfo.xml
```

Known pre-flathub noise: `appstream-external-screenshot-url` fails until
flathub mirrors the metainfo screenshots (after first publish).

**Dev loop:** for day-to-day app work use `pnpm dev` — the flatpak build is
not part of it. To test your *working tree* inside the flatpak without
committing, replace the git source in the manifest with:

```yaml
      - type: dir
        path: ..
```

and remember the pinned tree supplies the desktop file, metainfo and icons,
so pick up changes to those from the working tree as well when relevant.

## What goes where

**Flathub submission** (copy into the flathub repo next to the manifest):

- `io.github.upwindchange.Autai.yml`
- `pnpm-lock.yaml`
- `generated-sources.json`
- `io.github.upwindchange.Autai.metainfo.xml` (flathub lints it as the store
  listing even though the build reads it from the pinned source tree)

**Local only:**

- `generate-sources.sh` — maintenance tool, never runs at build time
- `_flatpak/`, `.flatpak-builder/`, `repo/` — build output, gitignored

Everything else the build needs (app source, `LICENSE`, `build/icons/`,
`flatpak/` desktop + metainfo) comes from the pinned git source at build
time.
