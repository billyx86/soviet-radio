// CI guard for startup.sh and stop.sh (issues #18, #20, #21, #23, #24, #27, #29, #30, #33).
//
// Preflight (#27) and env validation (#29, #33): startup.sh checks
// `command -v curl` and validates SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS,
// SOVIET_RADIO_POLL_INTERVAL_SECONDS (positive number), SOVIET_RADIO_MODE
// (auto|dev|prod), and SOVIET_RADIO_PORT (1..65535) before any port probe or
// server launch, failing fast with a clear stderr message and exit 1.
//
// Pre-start (#18) and post-start readiness (#20) checks must not claim
// "soviet-radio is up" just because *something* answers HTTP 200 on the port —
// both must verify the response carries the app's marker (the "Soviet Radio"
// title in index.html, present in both dev and production builds).
//
// Process lifecycle (#21, #23, #30): startup.sh launches the backgrounded
// server in its own process group (via setsid when available), records its PID
// in SOVIET_RADIO_PID (default /tmp/soviet-radio.$PORT.pid), signals the whole
// process group on readiness failure or stop.sh, and re-probes the port after
// signaling (warning in startup.sh and failing loudly with exit 1 in stop.sh
// if the app marker is still being served). stop.sh also verifies the recorded
// PID belongs to soviet-radio's Vite server before signaling (refusing to
// signal recycled/unrelated PIDs, removing the stale PID file, and exiting 1).
//
// Startup timeout (#24) & poll interval (#33): startup.sh's post-start
// readiness wait loop polls every SOVIET_RADIO_POLL_INTERVAL_SECONDS (default
// 0.5s) up to SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS (default 15s = 30
// iterations), computing ceil(timeout / interval) attempts and rejecting
// invalid values.
//
// Tests run the real shell scripts against stub HTTP responders on ephemeral
// ports and harmless stubbed processes — never touching :8080 and never
// spawning real vite/npm.

import { test, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const startupScript = path.join(root, "startup.sh");
const stopScript = path.join(root, "stop.sh");

const APP_HTML =
  '<!doctype html><html lang="ru"><head><meta charset="UTF-8"/><title>Радио Маяк — Soviet Radio</title></head><body><div id="root"></div></body></html>';
const FOREIGN_HTML =
  "<!doctype html><html><head><title>llama-swap dashboard</title></head><body>unrelated service</body></html>";

const REAL_SLEEP = ["/bin/sleep", "/usr/bin/sleep"].find((p) => fs.existsSync(p)) ?? "sleep";
const REAL_SH = ["/bin/sh", "/usr/bin/sh"].find((p) => fs.existsSync(p)) ?? "/bin/sh";
const REAL_DIRNAME =
  ["/usr/bin/dirname", "/bin/dirname"].find((p) => fs.existsSync(p)) ?? "/usr/bin/dirname";

/** Start an HTTP server on 127.0.0.1:<ephemeral> driven by a per-request handler. */
function stubServer(
  handler: (reqIndex: number, res: http.ServerResponse) => void
): Promise<{
  port: number;
  getRequestCount: () => number;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    let count = 0;
    const server = http.createServer((_req, res) => {
      count += 1;
      handler(count, res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr !== null) {
        resolve({
          port: addr.port,
          getRequestCount: () => count,
          close: () =>
            new Promise<void>((r) => {
              server.close(() => r());
            }),
        });
      } else {
        reject(new Error("stub server has no address"));
      }
    });
  });
}

/** Start an HTTP server answering every request with 200 and the given HTML body. */
function stubResponder(html: string) {
  return stubServer((_reqIndex, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
}

/** Run a shell script with custom environment overrides (undefined unsets a key). */
function runScript(
  scriptPath: string,
  envOverrides: Record<string, string | undefined>
): Promise<{ code: number | null; out: string; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
    const child = spawn("sh", [scriptPath], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => {
      outChunks.push(c);
      stdoutChunks.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      outChunks.push(c);
      stderrChunks.push(c);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code,
        out: Buffer.concat(outChunks).toString(),
        stdout: Buffer.concat(stdoutChunks).toString(),
        stderr: Buffer.concat(stderrChunks).toString(),
      })
    );
  });
}

/** Run startup.sh pointed at the given port with optional extra env overrides. */
function runStartup(
  port: number,
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ code: number | null; out: string; stdout: string; stderr: string }> {
  return runScript(startupScript, {
    SOVIET_RADIO_PORT: String(port),
    SOVIET_RADIO_LOG: "/dev/null",
    ...extraEnv,
  });
}

/**
 * Create a temp PATH directory stubbing `npx` (runs a harmless long-lived node
 * process preserving the `vite ...` argv instead of real vite/npm) and `sleep`
 * (no-op so the readiness wait loop runs instantly).
 */
function createFakeBin(tmpDir: string, childPidFile: string): string {
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const fakeNpx = path.join(binDir, "npx");
  fs.writeFileSync(
    fakeNpx,
    `#!/bin/sh\nprintf '%s\\n' "$$" >"${childPidFile}"\nexec "${process.execPath}" -e 'setTimeout(() => {}, 60000)' -- "$@"\n`,
    { mode: 0o755 }
  );

  const fakeSleep = path.join(binDir, "sleep");
  fs.writeFileSync(fakeSleep, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  return binDir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
  // On Linux containers without a reaping PID 1, killed orphans stay in
  // zombie (Z) state where kill(pid, 0) still succeeds.
  const procStatus = `/proc/${pid}/status`;
  try {
    if (fs.existsSync(procStatus)) {
      const content = fs.readFileSync(procStatus, "utf8");
      if (/^State:\s+Z/m.test(content)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

test("port held by a foreign service: does not claim soviet-radio is up, exits 1 (issue #18)", async () => {
  const { port, close } = await stubResponder(FOREIGN_HTML);
  try {
    const { code, out } = await runStartup(port);
    expect(code, `expected exit 1, got ${code}\noutput: ${out}`).toBe(1);
    expect(out).not.toMatch(/assuming soviet-radio is up/i);
    expect(out).not.toMatch(/soviet-radio is (already )?up/i);
    expect(out).toMatch(/unknown service/i);
    expect(out).toMatch(/was NOT started/i);
    expect(out).toMatch(new RegExp(String(port)));
  } finally {
    await close();
  }
});

test("port held by the app itself (marker present): reports already up, exits 0 (issue #18)", async () => {
  // Same title the real index.html carries, in both dev and prod builds.
  const { port, close } = await stubResponder(APP_HTML);
  try {
    const { code, out } = await runStartup(port);
    expect(code, `expected exit 0, got ${code}\noutput: ${out}`).toBe(0);
    expect(out).toMatch(/soviet-radio is (already )?up/i);
    expect(out).not.toMatch(/was NOT started/i);
  } finally {
    await close();
  }
});

test("foreign 200 appearing only AFTER pre-start check: exits 1, does not claim ready, cleans up child and PID file (issues #20, #21)", async () => {
  // Request 1 (pre-start check) returns 503 so startup proceeds to launch.
  // Subsequent requests (readiness loop) return 200 from a foreign service.
  const { port, getRequestCount, close } = await stubServer((reqIndex, res) => {
    if (reqIndex === 1) {
      res.writeHead(503);
      res.end("not ready yet");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FOREIGN_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "server.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const fakeBin = createFakeBin(tmpDir, childPidFile);

  try {
    const { code, out } = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });

    expect(code, `expected exit 1, got ${code}\noutput: ${out}`).toBe(1);
    expect(getRequestCount()).toBeGreaterThanOrEqual(2);
    expect(out).toMatch(/did not become ready/i);
    expect(out).not.toMatch(/soviet-radio is (already )?up/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    if (fs.existsSync(childPidFile)) {
      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isPidAlive(childPid)).toBe(false);
    }
  } finally {
    if (fs.existsSync(childPidFile)) {
      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      if (Number.isInteger(childPid) && childPid > 0) killQuietly(childPid);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("successful start records PID file and stop.sh terminates the process and removes it (issues #21, #30)", async () => {
  let recordedPid = 0;
  // Request 1 (pre-start check) returns 503; subsequent requests answer with
  // the app marker while the recorded child is alive, and stop serving once
  // the child dies so stop.sh's post-signal re-probe (issue #30) sees the
  // port is no longer serving and exits 0.
  const { port, close } = await stubServer((reqIndex, res) => {
    if (reqIndex === 1) {
      res.writeHead(503);
      res.end("starting");
      return;
    }
    if (recordedPid > 0 && !isPidAlive(recordedPid)) {
      res.socket?.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "server.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const fakeBin = createFakeBin(tmpDir, childPidFile);

  try {
    const startRes = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expect(startRes.code, `expected exit 0, got ${startRes.code}\noutput: ${startRes.out}`).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(true);

    recordedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(recordedPid) && recordedPid > 0).toBe(true);
    expect(isPidAlive(recordedPid)).toBe(true);

    const stopRes = await runScript(stopScript, {
      SOVIET_RADIO_PORT: String(port),
      SOVIET_RADIO_PID: pidFile,
    });
    expect(stopRes.code, `expected exit 0, got ${stopRes.code}\noutput: ${stopRes.out}`).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect(isPidAlive(recordedPid)).toBe(false);
  } finally {
    if (recordedPid > 0) killQuietly(recordedPid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("stop.sh stops a matching vite stub process via SOVIET_RADIO_PID and removes the PID file (issues #21, #23)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "vite-stub.pid");
  const stubVite = spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60000)", "--", "vite", "--host", "0.0.0.0", "--port", "59124"],
    { stdio: "ignore" }
  );
  const stubPid = stubVite.pid;
  expect(stubPid).toBeDefined();

  const exited = new Promise<void>((resolve) => {
    stubVite.once("exit", () => resolve());
  });

  try {
    fs.writeFileSync(pidFile, `${stubPid}\n`);

    const { code, out } = await runScript(stopScript, {
      SOVIET_RADIO_PID: pidFile,
    });
    expect(code, `expected exit 0, got ${code}\noutput: ${out}`).toBe(0);
    expect(out).toMatch(/stopped/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    await exited;
    expect(isPidAlive(stubPid!)).toBe(false);
  } finally {
    if (stubPid) killQuietly(stubPid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stop.sh refuses to signal a recycled/unrelated PID, removes stale PID file, and exits 1 (issue #23)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const sleepPidFile = path.join(tmpDir, "sleeper.pid");
  const nodePidFile = path.join(tmpDir, "other-node.pid");

  const sleeper = spawn(REAL_SLEEP, ["60"], { stdio: "ignore" });
  const unrelatedNode = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  const sleepPid = sleeper.pid!;
  const nodePid = unrelatedNode.pid!;

  try {
    // 1. Unrelated non-node binary (sleep) must NOT be killed.
    fs.writeFileSync(sleepPidFile, `${sleepPid}\n`);
    const sleepRes = await runScript(stopScript, {
      SOVIET_RADIO_PID: sleepPidFile,
    });
    expect(sleepRes.code, `expected exit 1, got ${sleepRes.code}\noutput: ${sleepRes.out}`).toBe(1);
    expect(sleepRes.stderr).toMatch(/does not belong to soviet-radio|refusing/i);
    expect(sleepRes.out).not.toMatch(/stopped soviet-radio/i);
    expect(fs.existsSync(sleepPidFile)).toBe(false);
    expect(isPidAlive(sleepPid)).toBe(true);

    // 2. Unrelated node process without vite in its cmdline must also NOT be killed.
    fs.writeFileSync(nodePidFile, `${nodePid}\n`);
    const nodeRes = await runScript(stopScript, {
      SOVIET_RADIO_PID: nodePidFile,
    });
    expect(nodeRes.code, `expected exit 1, got ${nodeRes.code}\noutput: ${nodeRes.out}`).toBe(1);
    expect(nodeRes.stderr).toMatch(/does not belong to soviet-radio|refusing/i);
    expect(fs.existsSync(nodePidFile)).toBe(false);
    expect(isPidAlive(nodePid)).toBe(true);
  } finally {
    killQuietly(sleepPid);
    killQuietly(nodePid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS extends readiness loop beyond default 15s (30 checks) cap (issue #24)", async () => {
  // Request 1 (pre-start) + requests 2..35 (34 readiness probes) return 503;
  // request 36 (35th readiness probe) returns APP_HTML.
  // Default 15s cap (30 probes = 31 total requests) fails; 20s (40 probes) succeeds.
  const readyOnRequest = 36;
  const makeSlowServer = () =>
    stubServer((reqIndex, res) => {
      if (reqIndex < readyOnRequest) {
        res.writeHead(503);
        res.end("still starting");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(APP_HTML);
    });

  // 1. Default timeout (unset -> 15s = 30 readiness probes) fails before request 36.
  {
    const { port, getRequestCount, close } = await makeSlowServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
    const pidFile = path.join(tmpDir, "default.pid");
    const childPidFile = path.join(tmpDir, "child.pid");
    const fakeBin = createFakeBin(tmpDir, childPidFile);
    try {
      const res = await runStartup(port, {
        SOVIET_RADIO_MODE: "dev",
        SOVIET_RADIO_PID: pidFile,
        SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: undefined,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      });
      expect(res.code, `expected exit 1, got ${res.code}\noutput: ${res.out}`).toBe(1);
      // 1 pre-start check + 30 readiness checks + 1 post-cleanup re-probe (issue #30) = 32 requests.
      expect(getRequestCount()).toBe(32);
      expect(res.stderr).toMatch(/did not become ready/i);
      expect(fs.existsSync(pidFile)).toBe(false);
    } finally {
      if (fs.existsSync(childPidFile)) {
        const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) killQuietly(pid);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await close();
    }
  }

  // 2. Extended timeout (20s = 40 readiness probes) waits long enough to succeed.
  {
    const { port, getRequestCount, close } = await makeSlowServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
    const pidFile = path.join(tmpDir, "extended.pid");
    const childPidFile = path.join(tmpDir, "child.pid");
    const fakeBin = createFakeBin(tmpDir, childPidFile);
    let recordedPid = 0;
    try {
      const res = await runStartup(port, {
        SOVIET_RADIO_MODE: "dev",
        SOVIET_RADIO_PID: pidFile,
        SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "20",
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      });
      expect(res.code, `expected exit 0, got ${res.code}\noutput: ${res.out}`).toBe(0);
      expect(getRequestCount()).toBe(readyOnRequest);
      expect(fs.existsSync(pidFile)).toBe(true);
      recordedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(isPidAlive(recordedPid)).toBe(true);
    } finally {
      if (recordedPid > 0) killQuietly(recordedPid);
      if (fs.existsSync(childPidFile)) {
        const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) killQuietly(pid);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await close();
    }
  }
});

test("SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS shortens readiness loop and rejects invalid values (issue #24)", async () => {
  // Short timeout: 2s -> 4 readiness probes (+ 1 pre-start check + 1 post-cleanup re-probe = 6 total requests; issue #30).
  const { port, getRequestCount, close } = await stubServer((_reqIndex, res) => {
    res.writeHead(503);
    res.end("never ready");
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "short.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const fakeBin = createFakeBin(tmpDir, childPidFile);

  try {
    const shortRes = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "2",
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expect(shortRes.code, `expected exit 1, got ${shortRes.code}\noutput: ${shortRes.out}`).toBe(1);
    expect(getRequestCount()).toBe(6);
    expect(shortRes.stderr).toMatch(/did not become ready within 2s/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    // Invalid values (0, non-numeric) fail fast with exit 1 before launching anything.
    for (const bad of ["0", "-5", "abc"]) {
      const badRes = await runStartup(port, {
        SOVIET_RADIO_MODE: "dev",
        SOVIET_RADIO_PID: pidFile,
        SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: bad,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      });
      expect(badRes.code, `expected exit 1 for '${bad}', got ${badRes.code}`).toBe(1);
      expect(badRes.stderr).toMatch(/invalid SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS/i);
    }
  } finally {
    if (fs.existsSync(childPidFile)) {
      const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) killQuietly(pid);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("SOVIET_RADIO_POLL_INTERVAL_SECONDS controls readiness poll cadence and rejects invalid values (issue #33)", async () => {
  const { port, getRequestCount, close } = await stubServer((_reqIndex, res) => {
    res.writeHead(503);
    res.end("never ready");
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-poll-"));
  const pidFile = path.join(tmpDir, "poll.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const sleepArgsFile = path.join(tmpDir, "sleep-args.txt");
  const fakeBin = createFakeBin(tmpDir, childPidFile);
  // Record sleep arguments while remaining instant so we verify the configured
  // interval is passed to sleep (not hardcoded 0.5).
  fs.writeFileSync(
    path.join(fakeBin, "sleep"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >>"${sleepArgsFile}"\nexit 0\n`,
    { mode: 0o755 }
  );

  try {
    // 1. Invalid values fail fast with exit 1 before probing or launching anything.
    for (const bad of ["abc", "0", "-1", "1.2.3", "0.0", ".5", "1."]) {
      const badRes = await runStartup(port, {
        SOVIET_RADIO_MODE: "dev",
        SOVIET_RADIO_PID: pidFile,
        SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "2",
        SOVIET_RADIO_POLL_INTERVAL_SECONDS: bad,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      });
      expect(badRes.code, `expected exit 1 for '${bad}', got ${badRes.code}`).toBe(1);
      expect(badRes.stderr).toMatch(/invalid SOVIET_RADIO_POLL_INTERVAL_SECONDS/i);
      expect(badRes.stdout).toBe("");
    }
    expect(getRequestCount()).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect(fs.existsSync(childPidFile)).toBe(false);

    // 2. Interval "1" with timeout "2" -> ceil(2 / 1) = 2 readiness probes
    // (+ 1 pre-start check + 1 post-cleanup re-probe = 4 total requests).
    const res = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "2",
      SOVIET_RADIO_POLL_INTERVAL_SECONDS: "1",
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expect(res.code, `expected exit 1, got ${res.code}\noutput: ${res.out}`).toBe(1);
    expect(getRequestCount()).toBe(4);
    expect(res.stderr).toMatch(/did not become ready/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    const sleepArgs = fs.readFileSync(sleepArgsFile, "utf8").trim().split("\n");
    expect(sleepArgs.filter((arg) => arg === "1")).toHaveLength(2);
    expect(sleepArgs).not.toContain("0.5");

    if (fs.existsSync(childPidFile)) {
      const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      expect(isPidAlive(pid)).toBe(false);
    }

    // 3. Non-divisible ratio uses ceil: timeout "1" with interval "0.3" ->
    // ceil(1 / 0.3) = 4 readiness probes (+ 1 pre-start + 1 post-cleanup = 6 requests).
    const countBeforeCeil = getRequestCount();
    fs.rmSync(sleepArgsFile, { force: true });
    const ceilRes = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "1",
      SOVIET_RADIO_POLL_INTERVAL_SECONDS: "0.3",
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expect(ceilRes.code, `expected exit 1, got ${ceilRes.code}\noutput: ${ceilRes.out}`).toBe(1);
    expect(getRequestCount() - countBeforeCeil).toBe(6);
    expect(ceilRes.stderr).toMatch(/did not become ready/i);
    const ceilSleepArgs = fs.readFileSync(sleepArgsFile, "utf8").trim().split("\n");
    expect(ceilSleepArgs.filter((arg) => arg === "0.3")).toHaveLength(4);
  } finally {
    if (fs.existsSync(childPidFile)) {
      const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) killQuietly(pid);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("stop.sh derives default PID file path from SOVIET_RADIO_PORT when SOVIET_RADIO_PID is unset (issue #21)", async () => {
  const port = 59123;
  const { code, out } = await runScript(stopScript, {
    SOVIET_RADIO_PORT: String(port),
    SOVIET_RADIO_PID: undefined,
  });
  expect(code, `expected exit 0, got ${code}\noutput: ${out}`).toBe(0);
  expect(out).toContain(`/tmp/soviet-radio.${port}.pid`);
});

test("stop.sh no-ops cleanly on a dead PID (removing stale PID file) and missing PID file (issue #21)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "stale.pid");

  // Spawn a trivial child and await its exit so its PID is guaranteed dead.
  const shortLived = spawn("sh", ["-c", "exit 0"], { stdio: "ignore" });
  const deadPid = shortLived.pid!;
  await new Promise<void>((resolve) => shortLived.once("exit", () => resolve()));

  try {
    fs.writeFileSync(pidFile, `${deadPid}\n`);

    const staleRes = await runScript(stopScript, { SOVIET_RADIO_PID: pidFile });
    expect(staleRes.code, `expected exit 0, got ${staleRes.code}\noutput: ${staleRes.out}`).toBe(0);
    expect(staleRes.out).toMatch(/not running/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    const missingRes = await runScript(stopScript, { SOVIET_RADIO_PID: pidFile });
    expect(
      missingRes.code,
      `expected exit 0, got ${missingRes.code}\noutput: ${missingRes.out}`
    ).toBe(0);
    expect(missingRes.out).toMatch(/no PID file/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("startup.sh preflight fails fast with exit 1 and clear stderr message when curl is missing (issue #27)", async () => {
  // Even with a live responder on the port, missing curl must fail during
  // preflight before any HTTP probe or server launch is attempted.
  const { port, getRequestCount, close } = await stubServer((_reqIndex, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-nocurl-"));
  const noCurlBin = path.join(tmpDir, "bin");
  const pidFile = path.join(tmpDir, "server.pid");
  const invokedSentinel = path.join(tmpDir, "launched.txt");

  try {
    fs.mkdirSync(noCurlBin, { recursive: true });
    fs.symlinkSync(REAL_SH, path.join(noCurlBin, "sh"));
    fs.symlinkSync(REAL_DIRNAME, path.join(noCurlBin, "dirname"));

    // Sentinel stubs for npm/npx to guarantee startup.sh never reaches launch.
    const sentinelStub = `#!/bin/sh\necho "$0 $*" >>"${invokedSentinel}"\nexit 99\n`;
    fs.writeFileSync(path.join(noCurlBin, "npm"), sentinelStub, { mode: 0o755 });
    fs.writeFileSync(path.join(noCurlBin, "npx"), sentinelStub, { mode: 0o755 });

    const { code, stdout, stderr, out } = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      PATH: noCurlBin,
    });

    expect(code, `expected exit 1, got ${code}\noutput: ${out}`).toBe(1);
    expect(stderr).toMatch(/curl/i);
    expect(stderr).toMatch(/required|not found|install/i);
    expect(stdout).toBe("");
    expect(out).not.toMatch(/did not become ready/i);
    expect(out).not.toMatch(/soviet-radio is (already )?up/i);
    expect(getRequestCount()).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect(fs.existsSync(invokedSentinel)).toBe(false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("startup.sh validates SOVIET_RADIO_MODE and SOVIET_RADIO_PORT before probing or launching (issue #29)", async () => {
  const { port, getRequestCount, close } = await stubServer((_reqIndex, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  try {
    for (const badMode of ["prodt", "production", "DEV"]) {
      const res = await runStartup(port, { SOVIET_RADIO_MODE: badMode });
      expect(res.code, `expected exit 1 for mode '${badMode}', got ${res.code}`).toBe(1);
      expect(res.stderr).toMatch(/invalid SOVIET_RADIO_MODE/i);
      expect(res.stderr).toContain(`'${badMode}'`);
      expect(res.stdout).toBe("");
    }

    for (const badPort of ["abc", "0", "65536", "-1", "8080a", "9999999999"]) {
      const res = await runScript(startupScript, {
        SOVIET_RADIO_MODE: "prod",
        SOVIET_RADIO_PORT: badPort,
        SOVIET_RADIO_LOG: "/dev/null",
      });
      expect(res.code, `expected exit 1 for port '${badPort}', got ${res.code}`).toBe(1);
      expect(res.stderr).toMatch(/invalid SOVIET_RADIO_PORT/i);
      expect(res.stdout).toBe("");
    }

    // No invalid call should have reached the HTTP pre-start probe.
    expect(getRequestCount()).toBe(0);

    // Empty SOVIET_RADIO_MODE must fall back to 'auto' rather than failing validation.
    const emptyModeRes = await runStartup(port, { SOVIET_RADIO_MODE: "" });
    expect(
      emptyModeRes.code,
      `expected empty MODE to fall back to auto, got ${emptyModeRes.code}\noutput: ${emptyModeRes.out}`
    ).toBe(0);
    expect(emptyModeRes.out).toMatch(/soviet-radio is (already )?up/i);
    expect(getRequestCount()).toBe(1);
  } finally {
    await close();
  }
});

test("stop.sh fails loudly with exit 1 when the app marker is still served after signaling (issue #30)", async () => {
  // Stub server keeps answering APP_HTML forever, modeling a leaked vite child
  // that survived signaling of the recorded PID.
  const { port, close } = await stubResponder(APP_HTML);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "leaked.pid");
  const stubVite = spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60000)", "--", "vite", "--host", "0.0.0.0", "--port", String(port)],
    { stdio: "ignore" }
  );
  const stubPid = stubVite.pid!;

  try {
    fs.writeFileSync(pidFile, `${stubPid}\n`);

    const stopRes = await runScript(stopScript, {
      SOVIET_RADIO_PORT: String(port),
      SOVIET_RADIO_PID: pidFile,
    });
    expect(stopRes.code, `expected exit 1, got ${stopRes.code}\noutput: ${stopRes.out}`).toBe(1);
    expect(stopRes.stderr).toMatch(/still (being served|serving)/i);
    expect(stopRes.stderr).toContain(String(port));
    expect(stopRes.out).not.toMatch(/stopped soviet-radio/i);
    expect(fs.existsSync(pidFile)).toBe(true);
  } finally {
    killQuietly(stubPid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("startup.sh warns on stderr when the port is still served after readiness-failure cleanup (issue #30)", async () => {
  // Requests 1..5 (pre-start + 4 readiness probes for 2s timeout) return 503;
  // request 6 (post-cleanup re-probe) returns APP_HTML as if a child survived.
  const { port, getRequestCount, close } = await stubServer((reqIndex, res) => {
    if (reqIndex <= 5) {
      res.writeHead(503);
      res.end("not ready");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "cleanup-warn.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const fakeBin = createFakeBin(tmpDir, childPidFile);

  try {
    const res = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS: "2",
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expect(res.code, `expected exit 1, got ${res.code}\noutput: ${res.out}`).toBe(1);
    expect(getRequestCount()).toBe(6);
    expect(res.stderr).toContain(
      `startup.sh: port ${port} is still being served after cleanup — inspect the process tree`
    );
    expect(res.stderr).toMatch(/did not become ready within 2s/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    if (fs.existsSync(childPidFile)) {
      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      expect(isPidAlive(childPid)).toBe(false);
    }
  } finally {
    if (fs.existsSync(childPidFile)) {
      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      if (Number.isInteger(childPid) && childPid > 0) killQuietly(childPid);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});

test("startup.sh + stop.sh terminate both wrapper and spawned vite child via process group (issue #30)", async () => {
  let grandchildPid = 0;
  const { port, close } = await stubServer((reqIndex, res) => {
    if (reqIndex === 1) {
      res.writeHead(503);
      res.end("starting");
      return;
    }
    if (grandchildPid > 0 && !isPidAlive(grandchildPid)) {
      res.socket?.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-pgroup-"));
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const pidFile = path.join(tmpDir, "server.pid");
  const grandchildPidFile = path.join(tmpDir, "grandchild.pid");

  // Fake npx wrapper that spawns a child node process (modeling npx -> vite)
  // rather than exec-ing directly, so single-PID signaling would orphan the child.
  fs.writeFileSync(
    path.join(binDir, "npx"),
    `#!/bin/sh\n"${process.execPath}" -e 'setTimeout(() => {}, 60000)' -- "$@" &\nprintf '%s\\n' "$!" >"${grandchildPidFile}"\nwait\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(binDir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  let wrapperPid = 0;
  try {
    const startRes = await runStartup(port, {
      SOVIET_RADIO_MODE: "dev",
      SOVIET_RADIO_PID: pidFile,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    });
    expect(startRes.code, `expected exit 0, got ${startRes.code}\noutput: ${startRes.out}`).toBe(0);

    wrapperPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(wrapperPid) && wrapperPid > 0).toBe(true);

    // Wait briefly for the fake npx wrapper to record its spawned child PID.
    for (let attempt = 0; attempt < 40 && !fs.existsSync(grandchildPidFile); attempt += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(grandchildPidFile)).toBe(true);
    grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(grandchildPid).not.toBe(wrapperPid);
    expect(isPidAlive(wrapperPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const stopRes = await runScript(stopScript, {
      SOVIET_RADIO_PORT: String(port),
      SOVIET_RADIO_PID: pidFile,
    });
    expect(stopRes.code, `expected exit 0, got ${stopRes.code}\noutput: ${stopRes.out}`).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect(isPidAlive(wrapperPid)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
  } finally {
    if (wrapperPid > 0) killQuietly(wrapperPid);
    if (grandchildPid > 0) killQuietly(grandchildPid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await close();
  }
});
