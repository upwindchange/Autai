#!/usr/bin/env bash
# Inspect a built Mac App Store .pkg, install it with verbose logging, resolve
# the signed Autai.app bundle, and record code-signing / entitlement / arch
# diagnostics into <out-dir>.
#
# Bash 3.2 compatible (default /bin/bash on macOS GitHub runners).
set -euo pipefail

PKG="${1:?Usage: prepare-mas-app.sh <pkg-path> <out-dir> [release-dir]}"
OUT_DIR="${2:?Usage: prepare-mas-app.sh <pkg-path> <out-dir> [release-dir]}"
RELEASE_DIR="${3:-release}"

mkdir -p "$OUT_DIR"

TEMP_BASE="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
META_DIR="$TEMP_BASE/autai-pkg-meta"
EXTRACT_DIR="$TEMP_BASE/autai-mas-extracted"
rm -rf "$META_DIR" "$EXTRACT_DIR"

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
echo "=== 2. Installing MAS .pkg via installer -verboseR -dumplog ==="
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
  echo "--- /Applications ---"
  ls -la /Applications 2>&1 || true
  echo "--- $HOME/Applications ---"
  ls -la "$HOME/Applications" 2>&1 || true
  echo "--- /Users/runner/Applications ---"
  ls -la /Users/runner/Applications 2>&1 || true
  echo "--- /var/root/Applications ---"
  sudo ls -la /var/root/Applications 2>&1 || true
  echo "--- find *autai*.app ---"
  find /Applications "$HOME/Applications" /Users/runner/Applications /var/root/Applications -maxdepth 3 -iname '*autai*.app' 2>/dev/null || true
} > "$OUT_DIR/installer-state.txt"
cat "$OUT_DIR/installer-state.txt"

echo ""
echo "=== 3. Resolving Autai.app bundle ==="
APP_PATH=""
for candidate in "/Applications/Autai.app" "$HOME/Applications/Autai.app" "/Users/runner/Applications/Autai.app"; do
  if [ -d "$candidate" ]; then
    APP_PATH="$candidate"
    echo "Found installed app at: $APP_PATH"
    break
  fi
done

if [ -z "$APP_PATH" ]; then
  echo "::warning::installer did not place Autai.app in /Applications or ~/Applications (exit=$INSTALL_RC); extracting signed Autai.app directly from $PKG via pkgutil --expand-full"
  if pkgutil --expand-full "$PKG" "$EXTRACT_DIR"; then
    APP_PATH="$(find "$EXTRACT_DIR" -maxdepth 6 -type d -name 'Autai.app' | head -n 1 || true)"
    if [ -n "$APP_PATH" ]; then
      echo "Extracted signed app from .pkg to: $APP_PATH"
    fi
  fi
fi

if [ -z "$APP_PATH" ] && [ -d "$RELEASE_DIR" ]; then
  echo "::warning::Fallback: locating built Autai.app directly under $RELEASE_DIR"
  APP_PATH="$(find "$RELEASE_DIR" -maxdepth 4 -type d -name 'Autai.app' | head -n 1 || true)"
fi

if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "::error::Could not locate Autai.app via installer, pkgutil --expand-full, or $RELEASE_DIR"
  exit 1
fi

case "$APP_PATH" in
  /*) ;;
  *) APP_PATH="$(pwd)/$APP_PATH" ;;
esac

echo ""
echo "=== 4. Inspecting resolved app: $APP_PATH ==="
{
  echo "=== uname / sw_vers / id ==="
  uname -a
  sw_vers
  id
  echo "=== APP_PATH ==="
  echo "$APP_PATH"
  ls -la "$APP_PATH" "$APP_PATH/Contents" "$APP_PATH/Contents/MacOS" 2>&1 || true
  echo "=== xattr -lr ==="
  xattr -lr "$APP_PATH" 2>&1 || true
  echo "=== codesign --verify --deep --strict ==="
  codesign --verify --deep --strict --verbose=2 "$APP_PATH" 2>&1 || echo "(codesign --verify exited $?)"
  echo "=== codesign -dvvv ==="
  codesign -dvvv "$APP_PATH" 2>&1 || true
  echo "=== codesign -d --entitlements :- ==="
  codesign -d --entitlements :- "$APP_PATH" 2>&1 || true
  echo "=== lipo -archs (Autai) ==="
  lipo -archs "$APP_PATH/Contents/MacOS/Autai" 2>&1 || true
  echo "=== lipo -archs (better_sqlite3.node) ==="
  lipo -archs "$APP_PATH/Contents/Resources/app.asar.unpacked/out/main/better_sqlite3.node" 2>&1 || true
  echo "=== embedded.provisionprofile ==="
  ls -la "$APP_PATH/Contents/embedded.provisionprofile" 2>&1 || true
} > "$OUT_DIR/codesign-info.txt"
cat "$OUT_DIR/codesign-info.txt"

printf '%s\n' "$APP_PATH" > "$OUT_DIR/app-path.txt"
echo "Prepared MAS app for bootup test: $APP_PATH"
