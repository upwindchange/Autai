# CI/CD Infrastructure

Everything about how Autai builds, releases, and updates — what runs where,
where artifacts land, and the one-time GitHub setup you need.

## Map of the system

                    ┌──────────────────────────────────────────────┐
                    │ .github/workflows/build.yml  ("Build")       │
                    ├──────────────────────────────────────────────┤
  commit/push/PR ─▶│ (ignored — does not trigger a build)         │
                    │                                              │
  new git tag on ─▶│ job: check-trigger (verify tag is on main)   │
  main branch      │ job: sandbox-smoke (Developer ID + App       │
                    │      Sandbox bootup — BLOCKING release gate) │
                    │ job: build (3-OS matrix, --publish never)    │
                    │ job: release-draft (draft GitHub Release    │
                    │      for the tag; manual publish = the gate) │
                    │                                              │
  workflow_dispatch▶│ job: build (if build_binaries ticked;       │
  (manual, toggles) │      artifacts only, no release draft)       │
                    │ job: mac-store      (signed .pkg, optional)  │
                    │ job: windows-store  (signed .appx, optional) │
                    └──────────────────────────────────────────────┘
                                        │
              published GitHub Release │ artifact download (stores)
                                        ▼
                    ┌──────────────────────────────────────────────┐
                    │ src/main/update.ts (update CHECK + notify)   │
                    │ users install from their download source     │
                    └──────────────────────────────────────────────┘
```

- **Local, anytime**: `pnpm build` (current platform), `pnpm build:all`
  (all six OS/arch targets from one machine — see below for the wine caveat
  on Linux).
- **No dependency bots**: Dependabot was removed; you bump deps by hand.

## The Build workflow (`.github/workflows/build.yml`)

One workflow, five jobs:

| Job | Runs on | Trigger | Output |
|---|---|---|---|
| `check-trigger` | `ubuntu-latest` | Tag push or manual dispatch | Verifies whether a pushed git tag belongs to the main branch (`default_branch`, currently `master`) |
| `sandbox-smoke` | `macos-latest` | New git tag on main branch | **Blocking release gate.** Builds a Developer ID-signed `Autai.app` with App Sandbox entitlements and verifies it boots inside the real macOS App Sandbox (`/health` → `uiReady=true`, container created, screenshot + logs uploaded as `mac-smoke-sandboxed`). If it fails, `build` and `release-draft` are skipped. |
| `build` | `macos-latest`, `ubuntu-latest`, `windows-latest` (matrix) | New git tag on main branch (after `sandbox-smoke` passes), or manual dispatch with `build_binaries` ticked | Distributable binaries and `latest*.yml` update feeds as **workflow artifacts** (`--publish never`, never creates a release draft). The macOS zip is Developer ID-signed with hardened runtime and notarized (Gatekeeper-clean) using the `store-signing` environment secrets |
| `release-draft` | `ubuntu-latest` | New git tag on main branch (after `sandbox-smoke` and all 3 OS builds succeed) | **Draft GitHub Release** for that exact tag with all built binaries attached |
| `mac-store` | `macos-latest` | Manual dispatch, `build_mas` ticked | Signed Mac App Store `.pkg` (universal, x64+arm64) as workflow artifact, verified with `.pkg`/`codesign` checks + Developer ID-signed App Sandbox bootup smoke test (screenshot + logs uploaded as `mas-smoke-artifacts`), then uploaded to App Store Connect |
| `windows-store` | `windows-latest` | Manual dispatch, `build_appx` ticked | Unsigned Microsoft Store `.appx` for **both** x64 and arm64 as workflow artifacts (x64 validated with WACK; arm64 verified statically — manifest + PE machine type) |

## Manual macOS bootup smoke workflow (`.github/workflows/mac-smoke.yml`)

Manual-only (`workflow_dispatch`) bootup check on `macos-latest` for machines without local Apple hardware (15-minute job timeout, ~3 min):

- `mode: unsigned` (default) — builds an unpacked release-style unsigned `Autai.app` (`electron-builder --mac dir`, `CSC_IDENTITY_AUTO_DISCOVERY=false`) on any branch, no secrets required.
- `mode: sandboxed` — runs in `store-signing`, imports the `Developer ID Application` `.p12` (`MAC_DEVID_P12_BASE64` / `MAC_DEVID_P12_PASSWORD`), builds with `electron-builder.devid.json` (App Sandbox entitlements, `preAutoEntitlements: false`, and `electronDownload.platform: "mas"` so the **MAS build of Electron** is used — its Chromium `Seatbelt::ApplyCompiledProfile` is a no-op, which is what prevents helper processes from hitting `forbidden-sandbox-reinit`), and runs `scripts/smoke-mac.mjs --expect-sandbox` to verify the real macOS App Sandbox container is created on launch.
- Both modes verify `GET /health -> uiReady=true` + 5s stability check and capture `desktop.png`, stdout/stderr, `electron-log` files, crash reports, and macOS system log.
- Uploads `smoke-out/` as `mac-smoke-artifacts` (unsigned) or `mac-smoke-sandboxed` (sandboxed) on pass or fail.

All jobs: pnpm 11 + Node 24 (LTS; `better-sqlite3` v13 requires ≥ 22), install
with `--no-frozen-lockfile` (lockfiles are gitignored in this repo),
`electron-vite build`, then `electron-builder`. The `afterPack` hook
(`scripts/after-pack.mjs`) stamps the correct Node-API prebuild into every
package, so no native rebuild ever runs in CI.

## Where builds are stored

Three different places depending on the pipeline — this trips people up:

### 1. Workflow artifacts (desktop builds and store jobs)

**GitHub → repo → Actions tab → click any run → scroll to "Artifacts"
section.**

- Named `release_<os>` (desktop binary builds), `mas-packages`, `appx-packages`.
- Retention: **5 days** for desktop build artifacts (`retention-days: 5`); store
  artifacts use the repo default (90 days).
- Download = a flat zip of distributable installers/binaries and `latest*.yml`
  update feeds (unpacked `*-unpacked` directories and debug YAMLs are excluded).
- Authenticated GitHub users with repo access only — this is not a
  distribution channel.

### 2. GitHub Releases (new git tags on main branch — the real distribution)

**GitHub → repo → Releases (or directly: `github.com/upwindchange/Autai/releases`)**

- Triggered **only** when a new git tag is pushed whose commit is on the main
  branch (`master`). Commits, pushes, and PR merges into `master` do not build,
  and non-release builds (such as manual `build_binaries` or store builds) never
  create a release draft.
- The `sandbox-smoke` job runs first and is a **blocking release gate**: it
  builds a Developer ID-signed `Autai.app` with App Sandbox entitlements and
  verifies it boots inside the real macOS App Sandbox. If it fails, `build`
  and `release-draft` are skipped — no binaries are built and no draft release
  is created.
- If `sandbox-smoke` fails only because GitHub had no macOS runner available
  (the job is cancelled before any step runs), **re-run the failed job** from
  the run page (or `gh run rerun <run-id> --failed`). A successful retry
  unblocks `build` and `release-draft`; the gate is non-blocking once the
  retry passes.
- Once `sandbox-smoke` passes and all 3 OS builds succeed (`--publish never`),
  the `release-draft` job creates a **draft** release for the exact pushed tag
  containing every installer (NSIS exe, AppImage, mac zip), `.blockmap` files,
  and `latest*.yml` update feeds.
- Drafts are visible only to you. **Review it, then click "Publish
  release"** — that click is the release gate; nothing ships without it.
- Once published, this is what users download and what in-app updates read
  (next section).
- Recommended release flow:
  1. On `master`, bump `version` in `package.json`, commit, and push to `master`.
  2. Push a new git tag: `git tag v0.0.6 && git push origin v0.0.6`.
  3. Wait for `sandbox-smoke`, the `build` matrix, and `release-draft` to go green.
     If `sandbox-smoke` was cancelled due to runner capacity, re-run the failed job.
  4. Releases → draft → verify artifacts → **Publish**.

### 3. In-app update notification (users' machines)

`src/main/update.ts` performs a **check-only** update flow: it fetches the
latest release tag from the GitHub API and, if newer than the running
version, shows a success toast telling the user to get it from their
download source. It never downloads or installs anything — required for
App Store (Guideline 2.4.5(vii)) and Microsoft Store (policy 10.2.5)
compliance, and applied to all builds uniformly.

The update check runs identically in store builds (no download/install
ever happens anywhere — see `src/main/update.ts`); the toast wording is
channel-neutral ("install from where you got the app"), so it stays
compliant in MAS/Store builds without a store-specific branch.

## Store packages (manual dispatch)

Status: **all store secrets are already set** (mac certs, passwords,
provisioning profile, App Store Connect API key; the Microsoft Store needs
no cert at all — Partner Center re-signs), including `ASC_APP_ID` = the
numeric App Store Connect app id (6778137838 — see store-signing.md).
Reference material for
renewals/contingencies:
[store-signing.md](./store-signing.md). What's left to do:

1. **Actions tab → Build → Run workflow** (from `master`) → tick the
   store targets → Run.
2. When green, `mac-store` has already uploaded the `.pkg` to App Store
   Connect (altool, API-key auth) — after it finishes processing, pick the
   build and submit for review in the browser. For the Microsoft Store,
   download the `appx-packages` artifact and upload it to Partner Center.
   Submission to the stores stays manual on purpose — they are review
   processes.
3. One-time GitHub setting if not done yet: `store-signing` environment →
   deployment branches restricted to `master` + `v*` (reminder.md §1).

## What exists vs what doesn't

| Capability | Have? | Where |
|---|---|---|
| Automatic build on PR/push | ❌ (disabled on purpose to save Actions runtime) | — |
| Build binaries + draft release on main-branch tag | ✅ | `check-trigger` → `sandbox-smoke` (blocking gate) → `build` → `release-draft` |
| Manual binary build without release draft | ✅ | `workflow_dispatch` → `build_binaries` |
| In-app update notification | ✅ | `src/main/update.ts` — check + toast only, no download (store-policy compliant) |
| Manual publish gate | ✅ | GitHub Releases UI (by design) |
| Local all-platform packaging | ✅ | `pnpm build:all` (`scripts/build-all-platforms.mjs`) |
| Store package builds + signing | ✅ (mac secrets only; appx ships unsigned — Store re-signs) | `mac-store` / `windows-store` jobs |
| macOS launch / bootup smoke test | ✅ (manual standalone + blocking release gate on tag + gate before ASC upload) | `.github/workflows/mac-smoke.yml`, `.github/actions/mac-sandbox-smoke`, `scripts/smoke-mac.mjs`, `sandbox-smoke` / `mac-store` gates |
| Automatic tagging / version bumps | ❌ | You tag manually (`git tag vX.Y.Z`) |
| Automatic PR labeling | ❌ | Not configured |
| Automatic store upload | ✅ mac (`altool` → App Store Connect) / ❌ appx (Partner Center by hand) | `mac-store` upload step |
| Automatic store submission | ❌ | Picking a build + review stays manual (by design) |
| Dependency update bot | ❌ (removed on purpose) | — |

## Local builds (`pnpm build:all`)

`scripts/build-all-platforms.mjs` packages all six OS/arch combos from one
host (better-sqlite3 Node-API prebuilts make this trivial). Caveats:

- **Windows NSIS on a Linux host needs `wine`** (`sudo pacman -S wine` on
  CachyOS) for the installer step; the unpacked `.exe` trees are produced
  regardless.
- macOS targets build cross-platform on Linux, but codesign/notarization
  only run on macOS with your certs.
- Output lands in `release/<version>/` locally.
