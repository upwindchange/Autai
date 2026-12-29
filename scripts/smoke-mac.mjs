#!/usr/bin/env node
/**
 * macOS bootup smoke test for packaged Autai.app.
 *
 * Launches the packaged macOS app directly (bypassing `open` so exit codes,
 * signals, stdout, and stderr are captured), polls `GET /health` until
 * `{ status: "ok", uiReady: true }`, verifies the app stays alive for a short
 * settle window, captures a desktop screenshot, and collects app logs, crash
 * reports, container tree, and macOS unified logs into the output directory.
 *
 * Zero external dependencies (Node.js >= 22).
 *
 * Usage:
 *   node scripts/smoke-mac.mjs --app /path/to/Autai.app [--out smoke-out] [--port 17878] [--timeout 30] [--settle 5] [--label arm64]
 */
import { spawn, execFile } from "node:child_process";
import { finished } from "node:stream/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BUNDLE_ID = "ai.autai.app";

function parseArgs(argv) {
  const opts = {
    app: "",
    out: "smoke-out",
    port: 17878,
    timeout: 30,
    settle: 5,
    label: "",
    expectSandbox: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--expect-sandbox") {
      opts.expectSandbox = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const val = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (key === "--app") opts.app = val ?? "";
    else if (key === "--out") opts.out = val ?? "smoke-out";
    else if (key === "--port") opts.port = Number.parseInt(val ?? "", 10);
    else if (key === "--timeout") opts.timeout = Number.parseInt(val ?? "", 10);
    else if (key === "--settle") opts.settle = Number.parseInt(val ?? "", 10);
    else if (key === "--label") opts.label = val ?? "";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.app) {
    throw new Error("Missing required argument: --app <path-to-Autai.app>");
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error(`Invalid --port value: ${opts.port}`);
  }
  if (!Number.isFinite(opts.timeout) || opts.timeout < 1) {
    throw new Error(`Invalid --timeout value: ${opts.timeout}`);
  }
  if (!Number.isFinite(opts.settle) || opts.settle < 0) {
    throw new Error(`Invalid --settle value: ${opts.settle}`);
  }
  return opts;
}

function resolveExecutable(appPath) {
  const resolved = path.resolve(appPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`App path does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  }
  const macosDir = path.join(resolved, "Contents", "MacOS");
  const preferred = path.join(macosDir, "Autai");
  if (fs.existsSync(preferred)) {
    fs.accessSync(preferred, fs.constants.X_OK);
    return preferred;
  }
  if (fs.existsSync(macosDir)) {
    const entries = fs.readdirSync(macosDir);
    for (const name of entries) {
      const candidate = path.join(macosDir, name);
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    }
  }
  throw new Error(`Could not locate executable inside ${resolved}/Contents/MacOS`);
}

function sleep(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

async function probeHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function captureScreenshot(screenshotPath) {
  try {
    await execFileAsync("screencapture", ["-x", screenshotPath], {
      timeout: 10000,
    });
    return fs.existsSync(screenshotPath);
  } catch (err) {
    console.warn(
      `[smoke] screencapture failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function stopProcess(child, isExited) {
  if (isExited()) return;
  child.kill("SIGTERM");
  const deadline = Date.now() + 4000;
  while (!isExited() && Date.now() < deadline) {
    await sleep(100);
  }
  if (!isExited()) {
    child.kill("SIGKILL");
    const killDeadline = Date.now() + 2000;
    while (!isExited() && Date.now() < killDeadline) {
      await sleep(100);
    }
  }
}

function copyMatchingFiles(srcDir, destDir, filterFn) {
  if (!fs.existsSync(srcDir)) return [];
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (filterFn && !filterFn(entry.name, path.join(srcDir, entry.name))) {
      continue;
    }
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    try {
      fs.copyFileSync(src, dest);
      copied.push(dest);
    } catch {
      // Best-effort diagnostic copy
    }
  }
  return copied;
}

async function collectDiagnostics(outDir, launchStartedAt) {
  const home = os.homedir();
  const appLogsDest = path.join(outDir, "app-logs");
  const crashDest = path.join(outDir, "crash-reports");
  const collectedLogs = [];
  const collectedCrashReports = [];

  const logSources = [
    ["user-Autai", path.join(home, "Library/Application Support/Autai/logs")],
    ["user-autai", path.join(home, "Library/Application Support/autai/logs")],
    [
      "sandbox-Autai",
      path.join(
        home,
        `Library/Containers/${BUNDLE_ID}/Data/Library/Application Support/Autai/logs`,
      ),
    ],
    [
      "sandbox-autai",
      path.join(
        home,
        `Library/Containers/${BUNDLE_ID}/Data/Library/Application Support/autai/logs`,
      ),
    ],
  ];

  for (const [tag, dir] of logSources) {
    const copied = copyMatchingFiles(dir, path.join(appLogsDest, tag), (name) =>
      name.endsWith(".log"),
    );
    collectedLogs.push(...copied);
  }

  const crashSources = [
    path.join(home, "Library/Logs/DiagnosticReports"),
    path.join(home, "Library/Logs/DiagnosticReports Retired"),
    path.join(
      home,
      `Library/Containers/${BUNDLE_ID}/Data/Library/Logs/DiagnosticReports`,
    ),
    path.join(
      home,
      `Library/Containers/${BUNDLE_ID}/Data/Library/Logs/DiagnosticReports Retired`,
    ),
  ];

  const sinceMs = launchStartedAt - 5000;
  for (const dir of crashSources) {
    const copied = copyMatchingFiles(
      dir,
      crashDest,
      (name, fullPath) => {
        if (!/\.(ips|crash)$/i.test(name)) return false;
        if (!/autai/i.test(name)) return false;
        try {
          return fs.statSync(fullPath).mtimeMs >= sinceMs;
        } catch {
          return false;
        }
      },
    );
    collectedCrashReports.push(...copied);
  }

  // Snapshot MAS sandbox container layout if present (shows DB/WAL/logs creation)
  const containerDataDir = path.join(
    home,
    `Library/Containers/${BUNDLE_ID}/Data`,
  );
  if (fs.existsSync(containerDataDir)) {
    try {
      const { stdout } = await execFileAsync(
        "find",
        [containerDataDir, "-maxdepth", "5", "-ls"],
        { timeout: 5000 },
      );
      fs.writeFileSync(path.join(outDir, "container-tree.txt"), stdout);
    } catch (err) {
      fs.writeFileSync(
        path.join(outDir, "container-tree.txt"),
        `Failed to list container tree: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  // Capture macOS unified log for App Sandbox / AMFI / dyld / crash messages
  const predicate = `process == "Autai" OR eventMessage CONTAINS "${BUNDLE_ID}" OR ((process == "kernel" OR process == "ReportCrash" OR process == "amfid" OR process == "sandboxd") AND eventMessage CONTAINS "Autai")`;
  try {
    const { stdout } = await execFileAsync(
      "log",
      ["show", "--last", "2m", "--style", "compact", "--predicate", predicate],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
    );
    fs.writeFileSync(path.join(outDir, "system-log.txt"), stdout);
  } catch (err) {
    const detail =
      err instanceof Error ? err.message : String(err);
    const extra =
      err && typeof err === "object" && "stderr" in err ? `\n${String(err.stderr)}` : "";
    fs.writeFileSync(
      path.join(outDir, "system-log.txt"),
      `Failed to collect macOS unified log: ${detail}${extra}\n`,
    );
  }

  return { collectedLogs, collectedCrashReports };
}

function printTail(title, filePath, maxLines = 60) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split(/\r?\n/);
    const tail = lines.slice(-maxLines).join("\n").trim();
    if (tail) {
      console.log(`\n--- ${title} (last ${maxLines} lines) ---`);
      console.log(tail);
    }
  } catch {
    // Ignore missing file
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const execPath = resolveExecutable(opts.app);
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });

  const stdoutLogPath = path.join(outDir, "stdout-stderr.log");
  const logStream = fs.createWriteStream(stdoutLogPath, { flags: "w" });

  console.log(
    `[smoke] Launching ${execPath} --smoke-port ${opts.port} (timeout=${opts.timeout}s, settle=${opts.settle}s)`,
  );

  const launchStartedAt = Date.now();
  let exitInfo = null;
  let spawnError = null;
  let fatalLine = null;

  const child = spawn(execPath, ["--smoke-port", String(opts.port)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  const appendOutput = (chunk, prefix) => {
    const text = chunk.toString("utf8");
    if (!fatalLine) {
      const match = text.match(/^.*:FATAL:.*$/m);
      if (match) fatalLine = match[0];
    }
    const lines = text.split(/\r?\n/);
    const formatted = lines
      .filter((line, idx) => line.length > 0 || idx < lines.length - 1)
      .map((line) => `[${prefix}] ${line}`)
      .join("\n");
    if (formatted) logStream.write(`${formatted}\n`);
  };
  child.stderr.on("data", (chunk) => appendOutput(chunk, "stderr"));
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal, at: Date.now() };
  });
  child.once("error", (err) => {
    spawnError = err instanceof Error ? err.message : String(err);
  });

  let lastHealth = null;
  let uiReadyAt = null;
  let failureReason = null;
  const bootDeadline = Date.now() + opts.timeout * 1000;

  while (Date.now() < bootDeadline) {
    if (exitInfo) {
      failureReason = `App exited before boot completed (code=${exitInfo.code}, signal=${exitInfo.signal})`;
      break;
    }
    if (fatalLine) {
      failureReason = `App emitted a fatal error before boot completed: ${fatalLine}`;
      break;
    }
    const probe = await probeHealth(opts.port);
    if (probe.ok && probe.data) {
      lastHealth = probe.data;
      if (probe.data.status === "ok" && probe.data.uiReady === true) {
        uiReadyAt = Date.now();
        break;
      }
    }
    await sleep(400);
  }

  if (!failureReason && uiReadyAt === null) {
    failureReason =
      lastHealth ?
        `Timed out after ${opts.timeout}s: /health responded (${JSON.stringify(lastHealth)}) but uiReady did not become true`
      : `Timed out after ${opts.timeout}s: GET http://127.0.0.1:${opts.port}/health never responded`;
  }

  // Wait settle window after uiReady to catch delayed crashes
  const settleStartedAt = Date.now();
  if (!failureReason && opts.settle > 0) {
    console.log(
      `[smoke] /health reported uiReady=true in ${uiReadyAt - launchStartedAt}ms; watching for ${opts.settle}s...`,
    );
    const settleDeadline = Date.now() + opts.settle * 1000;
    while (Date.now() < settleDeadline) {
      if (exitInfo) {
        failureReason = `App crashed during ${opts.settle}s stability window (code=${exitInfo.code}, signal=${exitInfo.signal})`;
        break;
      }
      await sleep(500);
    }
    if (!failureReason) {
      const finalProbe = await probeHealth(opts.port);
      if (exitInfo) {
        failureReason = `App crashed during ${opts.settle}s stability window (code=${exitInfo.code}, signal=${exitInfo.signal})`;
      } else if (!finalProbe.ok) {
        failureReason = `/health stopped responding after uiReady=true (${finalProbe.error ?? `HTTP ${finalProbe.status}`})`;
      } else {
        lastHealth = finalProbe.data;
      }
    }
  }

  // Capture desktop screenshot while app UI (or failure state / dialog) is visible
  const screenshotPath = path.join(outDir, "desktop.png");
  const screenshotCaptured = await captureScreenshot(screenshotPath);
  if (screenshotCaptured) {
    console.log(`[smoke] Screenshot saved to ${screenshotPath}`);
  }

  await stopProcess(child, () => exitInfo !== null);
  await Promise.all([
    finished(child.stdout).catch(() => {}),
    finished(child.stderr).catch(() => {}),
  ]);
  logStream.end();
  await finished(logStream);

  const { collectedLogs, collectedCrashReports } = await collectDiagnostics(
    outDir,
    launchStartedAt,
  );

  let verboseLogPath = null;
  if (failureReason !== null) {
    // Best-effort extra diagnostics on failure: codesign details + 4s verbose Chromium log
    // (never runs on passing boots).
    const signingDebugPath = path.join(outDir, "signing-debug.txt");
    const macosDir = path.dirname(execPath);
    const appRoot = path.resolve(macosDir, "..", "..");
    const codeSignOut = await execFileAsync(
      "sh",
      [
        "-c",
        `codesign -dvvv "${appRoot}" 2>&1; echo "---"; for h in "${appRoot}/Contents/Frameworks"/*.app/Contents/MacOS/*; do [ -f "$h" ] && echo "=== $h ===" && codesign -dvvv "$h" 2>&1; done`,
      ],
      { timeout: 10000 },
    ).catch((err) => ({ stdout: String(err), stderr: "" }));
    fs.writeFileSync(signingDebugPath, `${codeSignOut.stdout}${codeSignOut.stderr}`, "utf8");

    verboseLogPath = path.join(outDir, "diagnostic-verbose.log");
    const verbosePort = opts.port < 65535 ? opts.port + 1 : opts.port - 1;
    try {
      const { promise: vp, resolve: vr } = Promise.withResolvers();
      const vChild = spawn(
        execPath,
        ["--smoke-port", String(verbosePort), "--enable-logging=stderr", "--v=1"],
        { stdio: ["ignore", "pipe", "pipe"], env: process.env },
      );
      let vOut = "";
      const onData = (d) => {
        if (vOut.length < 200_000) vOut += d.toString("utf8");
      };
      vChild.stdout.on("data", onData);
      vChild.stderr.on("data", onData);
      vChild.once("exit", () => vr());
      const vWait = setTimeout(() => {
        try {
          vChild.kill("SIGKILL");
        } catch {}
        vr();
      }, 4000);
      await vp;
      clearTimeout(vWait);
      fs.writeFileSync(verboseLogPath, vOut, "utf8");
    } catch (err) {
      fs.writeFileSync(verboseLogPath, `Failed to capture verbose log: ${err}\n`, "utf8");
    }
  }
  const containerDataDir = path.join(
    os.homedir(),
    `Library/Containers/${BUNDLE_ID}/Data`,
  );
  const sandboxContainerCreated = fs.existsSync(containerDataDir);
  if (failureReason === null && opts.expectSandbox && !sandboxContainerCreated) {
    failureReason = `Expected App Sandbox container at ${containerDataDir}, but it was not created (sandbox may not be active)`;
  }

  const result = {
    ok: failureReason === null,
    label: opts.label || undefined,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    execPath,
    port: opts.port,
    expectSandbox: opts.expectSandbox,
    sandboxContainerCreated,
    bootMs: uiReadyAt ? uiReadyAt - launchStartedAt : null,
    settleMs: Date.now() - settleStartedAt,
    lastHealth,
    exitInfo,
    spawnError,
    failureReason,
    screenshotCaptured,
    collectedLogs,
    collectedCrashReports,
  };
  fs.writeFileSync(
    path.join(outDir, "result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );

  if (result.ok) {
    console.log(
      `[smoke] PASS: Autai booted cleanly (uiReady=true in ${result.bootMs}ms, sandboxContainer=${sandboxContainerCreated}) and stayed healthy for ${opts.settle}s.`,
    );
    if (collectedLogs.length > 0) {
      console.log(`[smoke] Collected ${collectedLogs.length} app log file(s).`);
    }
    if (collectedCrashReports.length > 0) {
      console.log(
        `[smoke] WARNING: Found ${collectedCrashReports.length} crash report(s) in DiagnosticReports despite boot passing.`,
      );
    }
    process.exit(0);
  } else {
    console.error(`[smoke] FAIL: ${failureReason}`);
    printTail("stdout-stderr.log", stdoutLogPath);
    for (const logFile of collectedLogs) {
      printTail(path.relative(outDir, logFile), logFile);
    }
    if (verboseLogPath && fs.existsSync(verboseLogPath)) {
      printTail("diagnostic-verbose.log", verboseLogPath, 80);
    }
    console.error(`[smoke] Diagnostics saved to ${outDir}`);
    process.exit(1);
}

main().catch((err) => {
  console.error("[smoke] Unexpected error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
