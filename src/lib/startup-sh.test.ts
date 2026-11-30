// CI guard for startup.sh and stop.sh (issues #18, #20, #21).
//
// Pre-start (#18) and post-start readiness (#20) checks must not claim
// "soviet-radio is up" just because *something* answers HTTP 200 on the port —
// both must verify the response carries the app's marker (the "Soviet Radio"
// title in index.html, present in both dev and production builds).
//
// Process lifecycle (#21): startup.sh records the backgrounded server PID in
// SOVIET_RADIO_PID (default /tmp/soviet-radio.$PORT.pid), cleans up the child
// and PID file if readiness fails, and stop.sh terminates the recorded PID and
// removes the PID file (no-oping cleanly on dead PIDs or missing PID files).
//
// Tests run the real shell scripts against stub HTTP responders on ephemeral
// ports and harmless stubbed sleep processes — never touching :8080 and never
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
): Promise<{ code: number | null; out: string }> {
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
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: Buffer.concat(chunks).toString() }));
  });
}

/** Run startup.sh pointed at the given port with optional extra env overrides. */
function runStartup(
  port: number,
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ code: number | null; out: string }> {
  return runScript(startupScript, {
    SOVIET_RADIO_PORT: String(port),
    SOVIET_RADIO_LOG: "/dev/null",
    ...extraEnv,
  });
}

/**
 * Create a temp PATH directory stubbing `npx` (runs harmless sleep instead of
 * real vite/npm) and `sleep` (no-op so the readiness wait loop runs instantly).
 */
function createFakeBin(tmpDir: string, childPidFile: string): string {
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const fakeNpx = path.join(binDir, "npx");
  fs.writeFileSync(
    fakeNpx,
    `#!/bin/sh\nprintf '%s\\n' "$$" >"${childPidFile}"\nexec "${REAL_SLEEP}" 60\n`,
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

test("successful start records PID file and stop.sh terminates the process and removes it (issue #21)", async () => {
  // Request 1 (pre-start check) returns 503; request 2+ answers with the app marker.
  const { port, close } = await stubServer((reqIndex, res) => {
    if (reqIndex === 1) {
      res.writeHead(503);
      res.end("starting");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "server.pid");
  const childPidFile = path.join(tmpDir, "child.pid");
  const fakeBin = createFakeBin(tmpDir, childPidFile);
  let recordedPid = 0;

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

test("stop.sh kills a harmless spawned sleep via SOVIET_RADIO_PID and removes the PID file (issue #21)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soviet-radio-test-"));
  const pidFile = path.join(tmpDir, "sleeper.pid");
  const sleeper = spawn(REAL_SLEEP, ["60"], { stdio: "ignore" });
  const sleepPid = sleeper.pid;
  expect(sleepPid).toBeDefined();

  const exited = new Promise<void>((resolve) => {
    sleeper.once("exit", () => resolve());
  });

  try {
    fs.writeFileSync(pidFile, `${sleepPid}\n`);

    const { code, out } = await runScript(stopScript, {
      SOVIET_RADIO_PID: pidFile,
    });
    expect(code, `expected exit 0, got ${code}\noutput: ${out}`).toBe(0);
    expect(out).toMatch(/stopped/i);
    expect(fs.existsSync(pidFile)).toBe(false);

    await exited;
    expect(isPidAlive(sleepPid!)).toBe(false);
  } finally {
    if (sleepPid) killQuietly(sleepPid);
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
