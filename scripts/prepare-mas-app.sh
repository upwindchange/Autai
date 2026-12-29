#!/usr/bin/env bash
# Inspect a built Mac App Store .pkg, install it with verbose logging, verify the
# production MAS signature, and prepare an ad-hoc App Sandbox signed copy of the
# exact same universal binary for local CI launch testing.
#
# Why ad-hoc sandbox re-signing is required to launch on CI:
#   Production MAS-signed apps (3rd Party Mac Developer Application + production
#   provisioning profile) carry restricted Apple portal entitlements
#   (application-identifier, team-identifier, application-groups) that macOS
#   AMFI / taskgated-helper kills immediately with SIGKILL (Code Signature
#   Invalid) outside the Mac App Store. Re-signing a throwaway copy ad-hoc with
#   build/entitlements.mas.plist (without those 3 restricted keys) activates
#   real macOS kernel App Sandbox (Seatbelt) while letting AMFI boot the app.
#
# Bash 3.2 compatible (default /bin/bash on macOS GitHub runners).
set -euo pipefail

PKG="${1:?Usage: prepare-mas-app.sh <pkg-path> <out-dir> [release-dir]}"
OUT_DIR="${2:?Usage: prepare-mas-app.sh <pkg-path> <out-dir> [release-dir]}"
RELEASE_DIR="${3:-release}"

mkdir -p "$OUT_DIR"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMP_BASE="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
META_DIR="$TEMP_BASE/autai-pkg-meta"
EXTRACT_DIR="$TEMP_BASE/autai-mas-extracted"
PREBUILT_MOVED="$TEMP_BASE/prebuilt-Autai.app"
SANDBOX_APP="$TEMP_BASE/Autai-sandbox-test.app"
rm -rf "$META_DIR" "$EXTRACT_DIR" "$PREBUILT_MOVED" "$SANDBOX_APP"

echo "=== 1. Inspecting MAS .pkg: $PKG ==="
{
  echo "=== pkg file ==="
  ls -la "$PKG"
  echo "=== pkgutil --check-signature ==="
  pkgutil --check-signature "$PKG" 2>&1 || echo "(pkgutil --check-signature exited $?)"
  echo "=== pkgutil --expand (metadata & Distribution) ==="
  if pkgutil --expand "$PKG" "$META_DIR" 2>&1; then
    find "$META_DIR" -maxdepth 3 -print
    if [ -f "$META_DIR/Distribution" ]; then
      echo "--- Distribution ---"
      cat "$META_DIR/Distribution"
    fi
    for info in "$META_DIR"/*/PackageInfo "$META_DIR"/PackageInfo; do
      if [ -f "$info" ]; then
        echo "--- $info ---"
        cat "$info"
      fi
    done
  else
    echo "(pkgutil --expand metadata failed)"
  fi
} > "$OUT_DIR/pkg-info.txt"
cat "$OUT_DIR/pkg-info.txt"

echo ""
echo "=== 2. Moving pre-built Autai.app out of release/ before installer (prevents PackageKit <relocate>) ==="
if [ -d "$RELEASE_DIR" ]; then
  PREBUILT_APP="$(find "$RELEASE_DIR" -maxdepth 4 -type d -name 'Autai.app' | head -n 1 || true)"
  if [ -n "$PREBUILT_APP" ] && [ -d "$PREBUILT_APP" ]; then
    echo "Moving $PREBUILT_APP -> $PREBUILT_MOVED"
    mv "$PREBUILT_APP" "$PREBUILT_MOVED"
  fi
fi

echo ""
echo "=== 3. Installing MAS .pkg via installer -verboseR -dumplog ==="
INSTALL_RC=0
sudo installer -verboseR -dumplog -pkg "$PKG" -target / > "$OUT_DIR/installer.log" 2>&1 || INSTALL_RC=$?
cat "$OUT_DIR/installer.log"
echo "installer exit code: $INSTALL_RC" >> "$OUT_DIR/installer.log"

{
  echo ""
  echo "=== post-install state (id=$(id -un), HOME=$HOME, installer_rc=$INSTALL_RC) ==="
  echo "--- pkgutil --pkgs (autai) ---"
  pkgutil --pkgs 2>&1 | grep -i autai || echo "(no matching installed receipt in pkgutil --pkgs)"
  echo "--- pkgutil --pkg-info ai.autai.app ---"
  pkgutil --pkg-info ai.autai.app 2>&1 || true
  echo "--- /Applications/Autai.app ---"
  ls -la /Applications/Autai.app 2>&1 || true
  echo "--- find *autai*.app ---"
  find /Applications "$HOME/Applications" /Users/runner/Applications -maxdepth 3 -iname '*autai*.app' 2>/dev/null || true
} > "$OUT_DIR/installer-state.txt"
cat "$OUT_DIR/installer-state.txt"

echo ""
echo "=== 4. Locating production MAS-signed Autai.app ==="
PROD_APP=""
for candidate in "/Applications/Autai.app" "$HOME/Applications/Autai.app" "/Users/runner/Applications/Autai.app"; do
  if [ -d "$candidate" ]; then
    PROD_APP="$candidate"
    echo "Installed app found at: $PROD_APP"
    break
  fi
done

if [ -z "$PROD_APP" ]; then
  echo "::warning::installer did not place Autai.app in /Applications or ~/Applications (exit=$INSTALL_RC); extracting signed Autai.app directly from $PKG"
  if pkgutil --expand-full "$PKG" "$EXTRACT_DIR"; then
    PROD_APP="$(find "$EXTRACT_DIR" -maxdepth 6 -type d -name 'Autai.app' | head -n 1 || true)"
  fi
fi

if [ -z "$PROD_APP" ] && [ -d "$PREBUILT_MOVED" ]; then
  echo "::warning::Fallback: using pre-built MAS Autai.app moved from release/"
  PROD_APP="$PREBUILT_MOVED"
fi

if [ -z "$PROD_APP" ] || [ ! -d "$PROD_APP" ]; then
  echo "::error::Could not locate Autai.app via installer, pkgutil --expand-full, or release/"
  exit 1
fi

case "$PROD_APP" in
  /*) ;;
  *) PROD_APP="$(pwd)/$PROD_APP" ;;
esac

echo ""
echo "=== 5. Inspecting production MAS-signed app: $PROD_APP ==="
{
  echo "=== uname / sw_vers / id ==="
  uname -a
  sw_vers
  id
  echo "=== codesign --verify --deep --strict (production MAS) ==="
  codesign --verify --deep --strict --verbose=2 "$PROD_APP" 2>&1 || echo "(codesign --verify exited $?)"
  echo "=== codesign -dvvv (production MAS) ==="
  codesign -dvvv "$PROD_APP" 2>&1 || true
  echo "=== codesign -d --entitlements :- (production MAS) ==="
  codesign -d --entitlements :- "$PROD_APP" 2>&1 || true
  echo "=== lipo -archs (Autai) ==="
  lipo -archs "$PROD_APP/Contents/MacOS/Autai" 2>&1 || true
  echo "=== lipo -archs (better_sqlite3.node) ==="
  lipo -archs "$PROD_APP/Contents/Resources/app.asar.unpacked/out/main/better_sqlite3.node" 2>&1 || true
  echo "=== embedded.provisionprofile ==="
  ls -la "$PROD_APP/Contents/embedded.provisionprofile" 2>&1 || true
  echo "=== helper executable entitlements (production MAS) ==="
  for helper_dir in "$PROD_APP/Contents/Frameworks"/*.app; do
    if [ -d "$helper_dir/Contents/MacOS" ]; then
      for exe in "$helper_dir/Contents/MacOS"/*; do
        if [ -f "$exe" ]; then
          echo "--- $(basename "$exe") ---"
          codesign -d --entitlements - "$exe" 2>&1 || true
        fi
      done
    fi
  done
} > "$OUT_DIR/codesign-info.txt"
cat "$OUT_DIR/codesign-info.txt"

echo ""
echo "=== 6. Creating App Sandbox signed copy for CI launch: $SANDBOX_APP ==="
if CERT_INFO="$(bash "$SCRIPT_DIR/create-local-codesign-cert.sh")"; then
  KEYCHAIN="${CERT_INFO%%|*}"
  IDENTITY="${CERT_INFO#*|}"
  echo "Using local self-signed code signing identity: $IDENTITY ($KEYCHAIN)"
  node "$SCRIPT_DIR/sign-sandbox-adhoc.mjs" --app "$PROD_APP" --copy-to "$SANDBOX_APP" --identity "$IDENTITY" --keychain "$KEYCHAIN" 2>&1 | tee -a "$OUT_DIR/codesign-info.txt"
else
  echo "::warning::Local code signing cert creation failed; falling back to ad-hoc signing (-)"
  node "$SCRIPT_DIR/sign-sandbox-adhoc.mjs" --app "$PROD_APP" --copy-to "$SANDBOX_APP" 2>&1 | tee -a "$OUT_DIR/codesign-info.txt"
fi
printf '%s\n' "$SANDBOX_APP" > "$OUT_DIR/app-path.txt"
echo "Prepared sandboxed app for bootup test: $SANDBOX_APP"
