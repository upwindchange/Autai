#!/usr/bin/env bash
# Creates a temporary self-signed Code Signing certificate in a dedicated
# keychain AND trusts it system-wide for code signing on a macOS CI runner
# (no Apple Developer secrets required) so App Sandbox parent + helper bundles
# share a valid, system-trusted non-ad-hoc signing identity.
#
# Prints "<keychain-path>|<cert-cn>" to stdout on success; exits non-zero on failure.
# Bash 3.2 compatible.
set -euo pipefail

TMP_DIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/autai-codesign"
mkdir -p "$TMP_DIR"

CN="Autai Sandbox Test"
KEYCHAIN="$TMP_DIR/sandbox-signing.keychain-db"
KEY_PASS="autai-ci-pass"
P12_PASS="autai-ci-p12"

rm -f "$KEYCHAIN" "$TMP_DIR/cert.key" "$TMP_DIR/cert.pem" "$TMP_DIR/cert.p12" "$TMP_DIR/ext.cnf"

cat > "$TMP_DIR/ext.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3_codesign
prompt = no

[dn]
CN = Autai Sandbox Test

[v3_codesign]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TMP_DIR/cert.key" \
  -out "$TMP_DIR/cert.pem" \
  -days 7 \
  -config "$TMP_DIR/ext.cnf" >/dev/null 2>&1

# macOS `security import` expects legacy PBES1/3DES PKCS#12 (same Apple quirk
# documented in docs/store-signing.md).
if ! openssl pkcs12 -export \
  -legacy \
  -out "$TMP_DIR/cert.p12" \
  -inkey "$TMP_DIR/cert.key" \
  -in "$TMP_DIR/cert.pem" \
  -passout "pass:$P12_PASS" >/dev/null 2>&1; then
  openssl pkcs12 -export \
    -out "$TMP_DIR/cert.p12" \
    -inkey "$TMP_DIR/cert.key" \
    -in "$TMP_DIR/cert.pem" \
    -passout "pass:$P12_PASS" >/dev/null 2>&1
fi

security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
security create-keychain -p "$KEY_PASS" "$KEYCHAIN"
security set-keychain-settings -lut 3600 "$KEYCHAIN"
security unlock-keychain -p "$KEY_PASS" "$KEYCHAIN"
security import "$TMP_DIR/cert.p12" -k "$KEYCHAIN" -P "$P12_PASS" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEY_PASS" "$KEYCHAIN" >/dev/null 2>&1

OLD_KEYCHAINS="$(security list-keychains -d user | tr -d '"' | xargs || true)"
if [ -n "$OLD_KEYCHAINS" ]; then
  security list-keychains -d user -s "$KEYCHAIN" $OLD_KEYCHAINS
else
  security list-keychains -d user -s "$KEYCHAIN"
fi

# Trust the local self-signed cert for code signing BOTH in the temporary
# keychain AND in the System keychain (/Library/Keychains/System.keychain) so
# child helper processes (whose default keychain search list does not include
# $KEYCHAIN) also validate the shared signing chain instead of Code=-423.
security add-trusted-cert -d -r trustRoot -p codeSign -k "$KEYCHAIN" "$TMP_DIR/cert.pem"
sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$TMP_DIR/cert.pem"

printf '%s|%s\n' "$KEYCHAIN" "$CN"
