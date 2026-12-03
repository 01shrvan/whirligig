import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PORT_TOKEN = "{port}";

export async function startTargetApp(app, targetDir) {
  if (
    !app ||
    !Array.isArray(app.command) ||
    app.command.length === 0 ||
    app.command.some((part) => typeof part !== "string" || !part)
  ) {
    throw new Error(
      "Config app.command must be a non-empty array of command arguments",
    );
  }
  const port = await reservePort();
  const [command, ...templateArgs] = app.command;
  const args = templateArgs.map((part) =>
    part.replaceAll(PORT_TOKEN, String(port)),
  );
  const resolved = await resolveCommand(command, args);
  const child = spawn(resolved.binary, resolved.args, {
    cwd: resolve(targetDir, app.cwd ?? "."),
    env: { ...process.env, ...app.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    detached: process.platform !== "win32",
  });
  let spawnError;
  let startupLog = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8").on("data", (chunk) => {
      startupLog = `${startupLog}${chunk}`.slice(-8000);
    });
  }
  child.once("error", (error) => {
    spawnError = error;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const startupTimeoutMs = app.startupTimeoutMs ?? 30000;
  const readyUrl = new URL(app.readyPath ?? "/", baseUrl);
  const startedAt = Date.now();
  while (Date.now() - startedAt < startupTimeoutMs) {
    if (spawnError)
      throw new Error(
        `Could not start app command "${command}": ${spawnError.message}${logTail(startupLog)}`,
      );
    if (child.exitCode !== null)
      throw new Error(
        `App command exited with code ${child.exitCode} before becoming ready${logTail(startupLog)}`,
      );
    try {
      const response = await fetch(readyUrl, {
        signal: AbortSignal.timeout(1000),
        redirect: "manual",
      });
      await response.body?.cancel();
      if (response.status === (app.readyStatus ?? 200))
        return { baseUrl, stop: () => stopProcess(child) };
    } catch {}
    await delay(200);
  }
  await stopProcess(child);
  throw new Error(
    `App did not return HTTP ${app.readyStatus ?? 200} from ${readyUrl} within ${startupTimeoutMs}ms${logTail(startupLog)}`,
  );
}

async function resolveCommand(command, args) {
  if (
    process.platform !== "win32" ||
    !["pnpm", "pnpm.cmd"].includes(command.toLowerCase())
  ) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
      throw new Error(
        `Use the runtime name "${command.replace(/\.(cmd|bat)$/i, "")}" in app.command instead of a Windows script wrapper`,
      );
    }
    return { binary: command, args };
  }
  let wrapper;
  try {
    const { stdout } = await execFileAsync("where.exe", ["pnpm.cmd"], {
      windowsHide: true,
    });
    wrapper = stdout
      .split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim();
  } catch (error) {
    throw new Error(`Could not locate pnpm.cmd: ${error.message}`);
  }
  if (!wrapper) throw new Error("Could not locate pnpm.cmd on PATH");
  const executable = resolve(
    dirname(wrapper),
    "node_modules",
    "pnpm",
    "bin",
    "pnpm.cjs",
  );
  try {
    await access(executable);
  } catch {
    throw new Error(
      `Could not locate pnpm's Node entry point beside ${wrapper}`,
    );
  }
  return { binary: process.execPath, args: [executable, ...args] };
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  return address.port;
}

async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      await execFileAsync(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true },
      );
    } catch {
      child.kill();
    }
    await waitForExit(child, 2000);
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  await waitForExit(child, 2000);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolveExit) => child.once("exit", resolveExit)),
    delay(timeoutMs),
  ]);
}

function logTail(value) {
  return value.trim() ? `\n${value.trim()}` : "";
}
