# Publishing Autai to Flathub

Step-by-step: first-time submission, then the recurring version-update flow.
The Flathub docs are the authority for process details (things change there
occasionally): <https://docs.flathub.org/docs/for-app-authors/submission> and
<https://docs.flathub.org/docs/for-app-authors/maintenance>. This file maps
that process onto Autai's files.

## The two repositories

| Repo | Role |
|---|---|
| `github.com/upwindchange/Autai` | source of truth — app code + this `flatpak/` directory |
| `github.com/flathub/io.github.upwindchange.Autai` | build input for Flathub; exists only after the submission is accepted; you get write access |

The flathub repo holds a *copy* of the manifest and its two companion files.
Every release, changes are made in this repo first and copied over via a PR.

## Files that go into the submission PR

| File | From | Why |
|---|---|---|
| `io.github.upwindchange.Autai.yml` | `flatpak/` | the manifest flathub-builder builds |
| `generated-sources.json` | `flatpak/` | included by the manifest (offline dependency sources) |
| `pnpm-lock.yaml` | `flatpak/` | included by the manifest (pinned dependency tree) |
| `io.github.upwindchange.Autai.metainfo.xml` | `flatpak/` | the store listing; reviewers and CI lint it (the build itself installs it from the pinned source tree) |

Desktop file and icons are *not* needed in the PR — the build installs them
from the pinned git source (`flatpak/io.github.upwindchange.Autai.desktop`,
`build/icons/`). Nothing else is required; `generate-sources.sh` is dev
tooling and stays out.

## 1. Before submitting

- Read the Flathub **Requirements** page
  (<https://docs.flathub.org/docs/for-app-authors/requirements>) and — since
  Autai is an AI application — the **Generative AI policy** linked from the
  submission page. Reviewers will evaluate the app against both.
- The app ID `io.github.upwindchange.Autai` follows the required
  reverse-DNS `io.github.<user>.<App>` shape. IDs are permanent — renaming
  means resubmitting.
- Make sure the metainfo's `<release>` list is current and its screenshot
  URLs work (before flathub mirrors them, the `appstream-external-screenshot-url`
  lint error is expected and accepted).

## 2. Build and test locally

```sh
flatpak install -y flathub org.flatpak.Builder
flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo

# build + export to ./repo + install  (flathub's own build wrapper)
flatpak run --command=flathub-build org.flatpak.Builder --install \
  flatpak/io.github.upwindchange.Autai.yml
# FUSE-less container: prefix the build with
#   flatpak run --command=flatpak-builder org.flatpak.Builder --disable-rofiles-fuse ...

flatpak run io.github.upwindchange.Autai        # smoke test

# linters — run these before every PR
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest \
  flatpak/io.github.upwindchange.Autai.yml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder repo repo
```

`flathub-build` exports to `./repo` — that is the directory the `repo` lint
checks (and the `repo/` entry in `.gitignore`).

## 3. The submission PR

Submissions are PRs against the **`new-pr` branch of `flathub/flathub`** —
never against `master`. Use the GitHub web UI, or with the `gh` CLI:

```sh
gh repo fork --clone flathub/flathub && cd flathub && git checkout --track origin/new-pr
```

Manual route:

```sh
# fork github.com/flathub/flathub on GitHub with
# "Copy the master branch only" UNCHECKED, then:
git clone --branch=new-pr git@github.com:YOUR_GITHUB_USERNAME/flathub.git
cd flathub
git checkout -b autai-submission new-pr

cp /path/to/Autai/flatpak/io.github.upwindchange.Autai.yml .
cp /path/to/Autai/flatpak/generated-sources.json .
cp /path/to/Autai/flatpak/pnpm-lock.yaml .
cp /path/to/Autai/flatpak/io.github.upwindchange.Autai.metainfo.xml .

git add io.github.upwindchange.Autai.yml generated-sources.json \
        pnpm-lock.yaml io.github.upwindchange.Autai.metainfo.xml
git commit -m "Add io.github.upwindchange.Autai"
git push -u origin autai-submission
```

Then open the PR **against the `new-pr` base branch** (GitHub's compare page
defaults to `master` — change it) with the title:

    Add io.github.upwindchange.Autai

Fill in the PR **template** — PRs that remove it get closed. Two things
reviewers always want:

- **Permission justification** — explain every `finish-args` entry. Draft:
  - `--share=network` — the app is an AI research client; every answer and
    the browser agent stream from remote AI providers and the live web.
  - `--filesystem=home` — Story Mode reads and writes book files anywhere
    under the home directory (drag-and-drop in, export chapters out); the
    browser agent saves downloads there.
  - `--socket=pulseaudio` — web pages the browser agent opens can play
    audio/video.
  - `--device=dri` — GPU-accelerated rendering for the Electron UI.
  - `--socket=wayland` + `--socket=fallback-x11` + `--share=ipc` — display
    access (native Wayland where available).
  - `--env=ELECTRON_TRASH=gio` — moving deleted files to the trash inside
    the sandbox.
- **AI disclosure** — per the Generative AI policy: Autai sends user prompts
  and fetched page content to the AI provider the user configures; no
  models ship with the app.

Do not close the PR to address comments — push to the same branch. Do not
merge `master` into the submission branch.

## 4. Review and approval

1. Reviewers (volunteers) comment; answer everything, push fixes.
2. When it looks ready, comment `bot, build` to trigger a test build.
3. Install the test build from the link the bot posts and try it.
4. On approval the PR is merged and `flathub/io.github.upwindchange.Autai`
   is created; accept the write-access invitation **within one week** (GitHub
   2FA must be enabled on your account).
5. The app publishes to Flathub after the first official build succeeds.

## 5. Updating a release (the recurring flow)

Updates never go through the submission process again — each update is a PR
against `flathub/io.github.upwindchange.Autai` (`master` = the stable
channel). Flathub publishes whatever merges.

### In the Autai repo first

1. Tag and push the release commit in `upwindchange/Autai`.
2. If **dependencies changed**: `pnpm install`, then
   `./flatpak/generate-sources.sh` — refreshes `flatpak/pnpm-lock.yaml` and
   `flatpak/generated-sources.json` together.
3. Update `flatpak/io.github.upwindchange.Autai.yml`:
   - `commit:` pin → the release commit (manifest header lists the full
     checklist);
   - if `electron` changed in package.json → the two Electron dist zip URLs
     and `sha256` values (from the release's `SHASUMS256.txt`);
   - if the pnpm major changed → the pnpm tarball URL + `sha512`, and
     `--pnpm-store-version` in `generate-sources.sh`.
4. Add a `<release version="X.Y.Z" date="YYYY-MM-DD">` entry at the top of
   `flatpak/io.github.upwindchange.Autai.metainfo.xml` — it is what the
   Flathub page shows as release notes.
5. Test locally (section 2 commands), commit.

### In the flathub repo

1. Copy the changed files over
   (`io.github.upwindchange.Autai.yml`, `generated-sources.json`,
   `pnpm-lock.yaml`, `io.github.upwindchange.Autai.metainfo.xml`).
2. Open a PR against `master`, e.g. title
   `Update to X.Y.Z`, listing what changed (source pin, dependency refresh,
   electron/pnpm bumps).
3. The PR automatically gets a **test build**; the bot comments an install
   link. Install it and smoke-test.
4. Merge → the official build publishes automatically (timing depends on
   the publish queue).

### The update bot (External Data Checker)

Flathub runs a data checker across the organisation every ~2 hours. The
manifest's `x-checker-data` on the git source makes it open a PR by itself
when a new release tag appears on `upwindchange/Autai`. Handling those PRs:

- **Dependencies did not change** (only src/): the bot PR is complete —
  test its build and merge it.
- **Dependencies changed or electron/pnpm bumped**: push the regenerated
  `pnpm-lock.yaml` + `generated-sources.json` and the pin edits as follow-up
  commits onto the bot's PR (or close it and open your own), then test and
  merge.

Never enable automerge for this app — bot PRs are only complete when the
dependency tree is unchanged, and Flathub restricts automerge anyway. If the
bot PRs become noise, disable the checker with a `flathub.json` containing
`{"disable-external-data-checker": true}` and update manually.

### Update checklist (copy per release)

- [ ] release tagged and pushed in `upwindchange/Autai`
- [ ] `flatpak/io.github.upwindchange.Autai.yml` — `commit:` pin bumped
- [ ] electron version changed? → two zip URLs + sha256 updated
- [ ] pnpm major changed? → tarball URL + sha512 + `--pnpm-store-version`
- [ ] dependencies changed? → `pnpm install` + `./flatpak/generate-sources.sh`
- [ ] metainfo `<release>` entry added
- [ ] local build + `flatpak run` smoke + both linters green
- [ ] PR opened on `flathub/io.github.upwindchange.Autai`, test build
      installed and tried, then merged
