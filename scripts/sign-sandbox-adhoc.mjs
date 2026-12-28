#!/usr/bin/env node
/**
 * Ad-hoc signs an Autai.app bundle with real macOS App Sandbox entitlements
 * (com.apple.security.app-sandbox = true) and NO restricted Apple portal
 * entitlements (application-identifier, team-identifier, application-groups).
 *
 * Why this exists:
 *   Production Mac App Store signed apps (`3rd Party Mac Developer Application`
 *   + production provisioning profile) carry restricted entitlements that
 *   macOS AMFI / taskgated-helper refuses to validate outside the Mac App Store
 *   (SIGKILL Code Signature Invalid, CPProfileManager Code=-215).
 *
 *   Re-signing a throwaway copy ad-hoc with the exact sandbox entitlements from
 *   `build/entitlements.mas.plist` (plus `com.apple.security.inherit` on child
 *   helpers) and stripping any production `embedded.provisionprofile` lets the
 *   exact same Electron + better-sqlite3 universal binary launch locally under
 *   real macOS kernel App Sandbox (Seatbelt) without needing Apple signing
 *   certificates on CI.
 *
 * Usage:
 *   node scripts/sign-sandbox-adhoc.mjs --app /path/to/Autai.app [--copy-to /tmp/Autai-sandbox-test.app]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_ENTITLEMENTS = path.join(REPO_ROOT, "build", "entitlements.mas.plist");

// Mach-O / Universal (FAT) magic numbers in big-endian 32-bit representation.
const MACHO_MAGICS = new Set([
  0xfeedface, // 32-bit BE
  0xcefaedfe, // 32-bit LE
  0xfeedfacf, // 64-bit BE
  0xcffaedfe, // 64-bit LE
  0xcafebabe, // FAT BE
  0xbebafeca, // FAT LE
  0xcafebabf, // FAT64 BE
  0xbfbafeca, // FAT64 LE
]);

const CHILD_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.inherit</key>
  <true/>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key>
  <true/>
</dict>
</plist>
`;

function parseArgs(argv) {
  const opts = { app: "", copyTo: "", entitlements: DEFAULT_ENTITLEMENTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const val = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (key === "--app") opts.app = val ?? "";
    else if (key === "--copy-to") opts.copyTo = val ?? "";
    else if (key === "--entitlements") opts.entitlements = val ?? "";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.app) {
    throw new Error("Missing required argument: --app <path-to-Autai.app>");
  }
  return opts;
}

function isMachO(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    return MACHO_MAGICS.has(buf.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function collectSignTargets(appBundlePath) {
  const contentsDir = path.join(appBundlePath, "Contents");
  const targets = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        if (entry.name.endsWith(".cstemp")) {
          fs.rmSync(full, { force: true });
          continue;
        }
        if (isMachO(full)) {
          targets.push({ path: full, kind: "binary" });
        }
      } else if (entry.isDirectory()) {
        walk(full);
        if (entry.name.endsWith(".framework")) {
          targets.push({ path: full, kind: "framework" });
        } else if (entry.name.endsWith(".app")) {
          targets.push({ path: full, kind: "child-app" });
        }
      }
    }
  }

  walk(contentsDir);
  // Sign deepest paths first, top-level .app bundle last (Apple codesign order).
  targets.sort((a, b) => b.path.split(path.sep).length - a.path.split(path.sep).length);
  targets.push({ path: appBundlePath, kind: "main-app" });
  return targets;
}

function runCodesign(args) {
  execFileSync("/usr/bin/codesign", args, { stdio: "inherit" });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceApp = path.resolve(opts.app);
  const entitlementsPath = path.resolve(opts.entitlements);

  if (!fs.existsSync(sourceApp)) {
    throw new Error(`App bundle does not exist: ${sourceApp}`);
  }
  if (!fs.existsSync(entitlementsPath)) {
    throw new Error(`Entitlements plist not found: ${entitlementsPath}`);
  }

  let targetApp = sourceApp;
  if (opts.copyTo) {
    targetApp = path.resolve(opts.copyTo);
    fs.rmSync(targetApp, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetApp), { recursive: true });
    console.log(`[sign-sandbox] Copying ${sourceApp} -> ${targetApp}`);
    fs.cpSync(sourceApp, targetApp, { recursive: true, verbatimSymlinks: true });
  }

  // Remove any production provisioning profile so AMFI validates the ad-hoc
  // sandbox signature cleanly instead of rejecting the production profile.
  const embeddedProfile = path.join(targetApp, "Contents", "embedded.provisionprofile");
  if (fs.existsSync(embeddedProfile)) {
    console.log(`[sign-sandbox] Removing production ${embeddedProfile}`);
    fs.rmSync(embeddedProfile, { force: true });
  }

  // Strip stale code-signing / quarantine extended attributes before re-signing.
  try {
    execFileSync("/usr/bin/xattr", ["-cr", targetApp], { stdio: "inherit" });
  } catch (err) {
    console.warn(
      `[sign-sandbox] xattr -cr warning (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autai-sandbox-ent-"));
  const childEntitlementsPath = path.join(tmpDir, "child.plist");
  fs.writeFileSync(childEntitlementsPath, CHILD_ENTITLEMENTS_PLIST, "utf8");

  try {
    const targets = collectSignTargets(targetApp);
    console.log(`[sign-sandbox] Ad-hoc signing ${targets.length} target(s) inside ${targetApp}`);

    for (const target of targets) {
      const args = ["--sign", "-", "--force", "--timestamp=none"];
      if (target.kind === "child-app") {
        args.push("--entitlements", childEntitlementsPath);
      } else if (target.kind === "main-app") {
        args.push("--entitlements", entitlementsPath);
      }
      args.push(target.path);
      runCodesign(args);
    }

    console.log("[sign-sandbox] Verifying signature with codesign --verify --deep --strict...");
    runCodesign(["--verify", "--deep", "--strict", "--verbose=2", targetApp]);

    const entitlementsDump = execFileSync(
      "/usr/bin/codesign",
      ["-d", "--entitlements", "-", targetApp],
      { encoding: "utf8" },
    );
    console.log("[sign-sandbox] Signed entitlements:");
    console.log(entitlementsDump.trim());
    if (!entitlementsDump.includes("com.apple.security.app-sandbox")) {
      throw new Error("Verification failed: com.apple.security.app-sandbox is missing from signed entitlements");
    }
    if (entitlementsDump.includes("com.apple.application-identifier") || entitlementsDump.includes("com.apple.security.application-groups")) {
      throw new Error("Verification failed: restricted Apple portal entitlements must not be present in ad-hoc sandbox signature");
    }
    console.log(`[sign-sandbox] Ready: ${targetApp}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error("[sign-sandbox] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
