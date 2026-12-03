import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { compare, record, validateConfig } from "../src/replay.mjs";
import { startTargetApp } from "../src/server.mjs";

let server;
let baseUrl;
let folder;
let version = "old";
let generatedAt = "old";
let healthStatus = "ok";

before(async () => {
  folder = await mkdtemp(join(tmpdir(), "whirligig-"));
  server = createServer((request, response) => {
    if (request.url === "/health") {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ status: healthStatus, generatedAt, version }),
      );
      return;
    }
    response.statusCode = 404;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ error: "missing" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await once(server, "close");
  await rm(folder, { recursive: true, force: true });
});

const config = {
  version: 1,
  ignoreJsonPointers: ["/generatedAt"],
  scenarios: [
    { name: "health", path: "/health", expect: { json: { "/status": "ok" } } },
  ],
};

function runCli(args) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      process.execPath,
      [join(process.cwd(), "src", "cli.mjs"), ...args],
      { cwd: process.cwd(), windowsHide: true },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolveResult({ code, output }));
  });
}

test("records behavior and passes when only ignored values change", async () => {
  const file = join(folder, "baseline.json");
  version = "old";
  generatedAt = "old";
  const saved = await record(config, baseUrl, file);
  assert.equal(saved.scenarios.length, 1);
  assert.match(await readFile(file, "utf8"), /whirligig-recording-v2/);
  generatedAt = "new";
  assert.deepEqual((await compare(config, baseUrl, file))[0].differences, []);
});

test("reports JSON body changes by pointer and enforces explicit expectations", async () => {
  const file = join(folder, "baseline.json");
  version = "old";
  await record(config, baseUrl, file);
  version = "new";
  const result = (await compare(config, baseUrl, file))[0];
  assert.deepEqual(result.differences, [
    { path: "/version", before: "old", after: "new" },
  ]);
});

test("fails an explicit invariant when candidate behavior violates it", async () => {
  const file = join(folder, "expected.json");
  healthStatus = "ok";
  await record(config, baseUrl, file);
  healthStatus = "unhealthy";
  const result = (await compare(config, baseUrl, file))[0];
  assert.ok(
    result.differences.some((item) => item.path === "expect.json/status"),
  );
  healthStatus = "ok";
});

test("does not record a baseline with an unexpected status", async () => {
  const broken = {
    version: 1,
    scenarios: [{ name: "missing", path: "/missing", expectStatus: 200 }],
  };
  await assert.rejects(
    record(broken, baseUrl, join(folder, "bad.json")),
    /expected 200/,
  );
});

test("rejects external paths, duplicate names, and malformed expectations", () => {
  assert.throws(
    () =>
      validateConfig({
        version: 1,
        scenarios: [{ name: "escape", path: "https://example.com" }],
      }),
    /local path/,
  );
  assert.throws(
    () =>
      validateConfig({
        version: 1,
        scenarios: [
          { name: "one", path: "/" },
          { name: "one", path: "/two" },
        ],
      }),
    /Duplicate/,
  );
  assert.throws(
    () =>
      validateConfig({
        version: 1,
        scenarios: [
          { name: "bad", path: "/", expect: { json: { "not-a-pointer": 1 } } },
        ],
      }),
    /JSON pointers/,
  );
});

test("refuses a changed scenario config", async () => {
  const file = join(folder, "baseline.json");
  await record(config, baseUrl, file);
  await assert.rejects(
    compare({ ...config, timeoutMs: 9000 }, baseUrl, file),
    /Config differs/,
  );
});

test("detects a modified recording before replay", async () => {
  const file = join(folder, "tampered.json");
  await record(config, baseUrl, file);
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.scenarios[0].body.status = "edited";
  await writeFile(file, JSON.stringify(saved));
  await assert.rejects(
    compare(config, baseUrl, file),
    /integrity check failed/,
  );
});

test("CLI uses exit code 0 for a match and 1 for a behavior change", async () => {
  const configFile = join(folder, "cli.config.json");
  const recordingFile = join(folder, "cli-baseline.json");
  await writeFile(configFile, JSON.stringify(config));
  healthStatus = "ok";
  version = "old";
  await record(config, baseUrl, recordingFile);
  const passed = await runCli([
    "check",
    "--config",
    configFile,
    "--url",
    baseUrl,
    "--recording",
    recordingFile,
  ]);
  assert.equal(passed.code, 0, passed.output);
  version = "new";
  const failed = await runCli([
    "check",
    "--config",
    configFile,
    "--url",
    baseUrl,
    "--recording",
    recordingFile,
  ]);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /\/version/);
});

test("starts, waits for, records, and stops a target app", async () => {
  const appConfig = {
    app: {
      command: [
        process.execPath,
        join(process.cwd(), "test", "fixtures", "app.mjs"),
      ],
      readyPath: "/ready",
      startupTimeoutMs: 5000,
      env: { FIXTURE_VERSION: "candidate" },
    },
  };
  const running = await startTargetApp(appConfig.app, process.cwd());
  try {
    const result = await record(
      {
        version: 1,
        scenarios: [
          {
            name: "health",
            path: "/api/health",
            expect: { json: { "/version": "candidate", "/ok": true } },
          },
        ],
      },
      running.baseUrl,
      join(folder, "started-app.json"),
    );
    assert.equal(result.scenarios[0].body.version, "candidate");
  } finally {
    await running.stop();
  }
  await assert.rejects(fetch(`${running.baseUrl}/ready`), /fetch failed/);
});

test("redacts configured response paths before writing a baseline", async () => {
  const file = join(folder, "redacted.json");
  const privateConfig = {
    version: 1,
    redactJsonPointers: ["/secret"],
    scenarios: [{ name: "health", path: "/health" }],
  };
  server.removeAllListeners("request");
  server.on("request", (request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ secret: "private-value", ok: true }));
  });
  await record(privateConfig, baseUrl, file);
  const saved = await readFile(file, "utf8");
  assert.doesNotMatch(saved, /private-value/);
  assert.match(saved, /\[REDACTED\]/);
});
