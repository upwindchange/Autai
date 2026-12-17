#!/bin/sh
# Regenerates the offline dependency inputs for io.github.upwindchange.Autai.yml:
# flatpak/pnpm-lock.yaml (the pinned dependency tree) and
# flatpak/generated-sources.json (every lockfile package as a tarball source,
# plus the script that packs them into a pnpm store for `pnpm install --offline`).
#
# Run after every dependency change and before every release bump, from a
# current install at the repo root (the app repo keeps its lockfile out of
# git, so the pinned copy lives here):
#
#   pnpm install            # at the repo root
#   ./flatpak/generate-sources.sh
#
# Needs `flatpak` with org.flatpak.Builder (provides flatpak-node-generator).
# The lockfile must be pnpm 11.x (lockfileVersion 9.0): the build's vendored
# pnpm writes store format v11, which this passes to the generator below.
set -eu
cd "$(dirname "$0")"
cp ../pnpm-lock.yaml pnpm-lock.yaml

flatpak run --command=python3 org.flatpak.Builder - pnpm-lock.yaml generated-sources.json <<'EOF'
import runpy
import sys

import flatpak_node_generator.providers.pnpm as pnpm
import flatpak_node_generator.providers.special as special


async def _skip(self, package):
    # Handlers disabled for this build, each dead weight:
    #  - electron: the manifest pins the Electron dist zips itself (installed
    #    via electronDist, no download at build time). Upstream would also
    #    crash on Electron >= 36: its arch table still expects linux-armv7l
    #    zips those versions no longer publish.
    #  - playwright: test-only dependency (nothing in src/ imports it); its
    #    browser builds are ~440 MB of unused downloads.
    #  - esbuild: the lockfile already carries the per-platform binaries and
    #    the build resolves them from node_modules; the generated cache
    #    duplicates a tarball and needs registry access while generating.
    pass


def _no_pnpm_config(self):
    # The build passes the store location as --store-dir on the pnpm command
    # line. The generated `echo "storeDir=..." >> pnpm-workspace.yaml` appends
    # an invalid line to that YAML file and breaks pnpm outright.
    pass


for _name in ("_handle_electron", "_handle_playwright", "_handle_esbuild"):
    setattr(special.SpecialSourceProvider, _name, _skip)
pnpm.PnpmModuleProvider._add_pnpm_config = _no_pnpm_config

sys.argv = [
    "flatpak-node-generator",
    "pnpm", sys.argv[1],
    "-o", sys.argv[2],
    "--pnpm-store-version", "v11",
]
runpy.run_module("flatpak_node_generator", run_name="__main__")
EOF
