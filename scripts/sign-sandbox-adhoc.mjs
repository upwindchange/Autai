#!/usr/bin/env node
/**
 * Signs an Autai.app bundle with real macOS App Sandbox entitlements
 * (`build/entitlements.mas.plist` on the main app and standalone login helper,
 * `build/entitlements.mas.inherit.plist` on child helper apps) and NO restricted
 * Apple portal entitlements (application-identifier, team-identifier,
 * application-groups).
 *
 * Why this exists:
 *   Production Mac App Store signed apps (`3rd Party Mac Developer Application`
 *   + production provisioning profile) carry restricted entitlements that
 *   macOS AMFI / taskgated-helper refuses to validate outside the Mac App Store
 *   (SIGKILL Code Signature Invalid, CPProfileManager Code=-215).
 *
 *   Re-signing a copy with `build/entitlements.mas.plist` and
 *   `build/entitlements.mas.inherit.plist` (without those restricted keys) lets
 *   the exact same Electron + better-sqlite3 binary launch locally under real
 *   macOS kernel App Sandbox (Seatbelt) on CI runners.
 *
 * Usage:
 *   node scripts/sign-sandbox-adhoc.mjs \
 *     --app /path/to/Autai.app \
 *     [--copy-to /tmp/Autai-sandbox-test.app] \
 *     [--identity "Autai Sandbox Test"] \
 *     [--keychain /path/to/keychain]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_ENTITLEMENTS = path.join(REPO_ROOT, "build", "entitlements.mas.plist");
const DEFAULT_CHILD_ENTITLEMENTS = path.join(REPO_ROOT, "build", "entitlements.mas.inherit.plist");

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

function parseArgs(argv) {
  const opts = {
    app: "",
    copyTo: "",
    entitlements: DEFAULT_ENTITLEMENTS,
    childEntitlements: DEFAULT_CHILD_ENTITLEMENTS,
    identity: "-",
    keychain: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const val = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (key === "--app") opts.app = val ?? "";
    else if (key === "--copy-to") opts.copyTo = val ?? "";
    else if (key === "--entitlements") opts.entitlements = val ?? "";
    else if (key === "--child-entitlements") opts.childEntitlements = val ?? "";
    else if (key === "--identity") opts.identity = val || "-";
    else if (key === "--keychain") opts.keychain = val ?? "";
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

  function walk(dir, insideNestedAppMacOS) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        if (entry.name.endsWith(".cstemp")) {
          fs.rmSync(full, { force: true });
          continue;
        }
        if (insideNestedAppMacOS) continue;
        if (isMachO(full)) {
          targets.push({ path: full, kind: "binary" });
        }
      } else if (entry.isDirectory()) {
        const isNestedAppMacOS =
          insideNestedAppMacOS ||
          (entry.name === "MacOS" && dir.endsWith(".app") && dir !== appBundlePath);
        walk(full, isNestedAppMacOS);
        if (entry.name.endsWith(".framework")) {
          targets.push({ path: full, kind: "framework" });
        } else if (entry.name.endsWith(".app")) {
          // LoginItems helpers are standalone executables that CANNOT use
          // com.apple.security.inherit (see app-builder-lib scheme.json).
          const isLoginHelper = full.includes(`${path.sep}Library${path.sep}LoginItems${path.sep}`);
          targets.push({ path: full, kind: isLoginHelper ? "login-helper" : "child-app" });
        }
      }
    }
  }

  walk(contentsDir, false);
  // Sign deepest paths first, top-level .app bundle last (Apple codesign order).
  targets.sort((a, b) => b.path.split(path.sep).length - a.path.split(path.sep).length);
  targets.push({ path: appBundlePath, kind: "main-app" });
  return targets;
}

function runCodesign(args) {
  execFileSync("/usr/bin/codesign", args, { stdio: "inherit" });
}

function dumpEntitlements(targetPath) {
  return execFileSync(
    "/usr/bin/codesign",
    ["-d", "--entitlements", "-", targetPath],
    { encoding: "utf8" },
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceApp = path.resolve(opts.app);
  const entitlementsPath = path.resolve(opts.entitlements);
  const childEntitlementsPath = path.resolve(opts.childEntitlements);

  if (!fs.existsSync(sourceApp)) {
    throw new Error(`App bundle does not exist: ${sourceApp}`);
  }
  if (!fs.existsSync(entitlementsPath)) {
    throw new Error(`Entitlements plist not found: ${entitlementsPath}`);
  }
  if (!fs.existsSync(childEntitlementsPath)) {
    throw new Error(`Child entitlements plist not found: ${childEntitlementsPath}`);
  }

  let targetApp = sourceApp;
  if (opts.copyTo) {
    targetApp = path.resolve(opts.copyTo);
    fs.rmSync(targetApp, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetApp), { recursive: true });
    console.log(`[sign-sandbox] Copying ${sourceApp} -> ${targetApp}`);
    fs.cpSync(sourceApp, targetApp, { recursive: true, verbatimSymlinks: true });
  }

  // Remove any production provisioning profile so AMFI validates the local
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

  const targets = collectSignTargets(targetApp);
  const childApps = targets.filter((t) => t.kind === "child-app");
  console.log(
    `[sign-sandbox] Signing ${targets.length} target(s) inside ${targetApp} (identity="${opts.identity}")`,
  );

  for (const target of targets) {
    const args = ["--sign", opts.identity, "--force", "--timestamp=none"];
    if (opts.keychain) {
      args.push("--keychain", opts.keychain);
    }
    if (target.kind === "child-app") {
      args.push("--entitlements", childEntitlementsPath);
    } else if (target.kind === "main-app" || target.kind === "login-helper") {
      args.push("--entitlements", entitlementsPath);
    }
    args.push(target.path);
    runCodesign(args);
  }

  const entitlementsDump = dumpEntitlements(targetApp);
  try {
    const mainDetails = execFileSync("/usr/bin/codesign", ["-dvvv", targetApp], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log(`[sign-sandbox] Main app signing details:\n${mainDetails.trim()}`);
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr) : String(err);
    console.log(`[sign-sandbox] Main app signing details:\n${stderr.trim()}`);
  }
  console.log("[sign-sandbox] Main app signed entitlements:");
  console.log(entitlementsDump.trim());
  if (!entitlementsDump.includes("com.apple.security.app-sandbox")) {
    throw new Error("Verification failed: com.apple.security.app-sandbox is missing from main app entitlements");
  }
  if (
    entitlementsDump.includes("com.apple.application-identifier") ||
    entitlementsDump.includes("com.apple.security.application-groups")
  ) {
    throw new Error("Verification failed: restricted Apple portal entitlements must not be present in local sandbox signature");
  }

  for (const child of childApps) {
    const macosDir = path.join(child.path, "Contents", "MacOS");
    if (!fs.existsSync(macosDir)) continue;
    for (const exe of fs.readdirSync(macosDir)) {
      const exePath = path.join(macosDir, exe);
      if (!fs.statSync(exePath).isFile()) continue;
      const childDump = dumpEntitlements(exePath);
      console.log(`[sign-sandbox] Helper executable entitlements (${exe}):\n${childDump.trim()}`);
      if (
        !childDump.includes("com.apple.security.app-sandbox") ||
        !childDump.includes("com.apple.security.inherit")
      ) {
        throw new Error(
          `Verification failed: com.apple.security.app-sandbox and com.apple.security.inherit must both be present on ${exePath}`,
        );
      }
    }
  }

  console.log(`[sign-sandbox] Ready: ${targetApp}`);
}

try {
  main();
} catch (err) {
  console.error("[sign-sandbox] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
