import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const FORMAT = "whirligig-recording-v2";
const DEFAULT_HEADERS = ["content-type", "location"];
const REDACTED = "[REDACTED]";

export async function loadConfig(file) {
  let config;
  try {
    config = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Cannot read config ${file}: ${error.message}`);
  }
  validateConfig(config);
  return config;
}

export function validateConfig(config) {
  if (!config || config.version !== 1)
    throw new Error("Config must set version to 1");
  if (!Array.isArray(config.scenarios) || config.scenarios.length === 0)
    throw new Error("Config needs at least one scenario");
  const names = new Set();
  for (const item of config.scenarios) {
    if (!item || typeof item.name !== "string" || !item.name.trim())
      throw new Error("Each scenario needs a name");
    if (names.has(item.name))
      throw new Error(`Duplicate scenario name: ${item.name}`);
    names.add(item.name);
    if (
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(
        item.method ?? "GET",
      )
    )
      throw new Error(`Unsupported method in ${item.name}`);
    if (
      typeof item.path !== "string" ||
      !item.path.startsWith("/") ||
      item.path.startsWith("//")
    )
      throw new Error(
        `Scenario ${item.name} path must be a local path beginning with /`,
      );
    if (
      item.expectStatus !== undefined &&
      (!Number.isInteger(item.expectStatus) ||
        item.expectStatus < 100 ||
        item.expectStatus > 599)
    )
      throw new Error(`Invalid expectStatus in ${item.name}`);
    validateExpect(item.expect, item.name);
  }
  if (
    config.timeoutMs !== undefined &&
    (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1)
  )
    throw new Error("timeoutMs must be a positive integer");
  if (
    config.maxBodyBytes !== undefined &&
    (!Number.isInteger(config.maxBodyBytes) || config.maxBodyBytes < 1)
  )
    throw new Error("maxBodyBytes must be a positive integer");
  if (
    config.headersToCompare !== undefined &&
    (!Array.isArray(config.headersToCompare) ||
      config.headersToCompare.some((name) => typeof name !== "string"))
  )
    throw new Error("headersToCompare must be an array of strings");
  for (const key of ["ignoreJsonPointers", "redactJsonPointers"]) {
    if (
      config[key] !== undefined &&
      (!Array.isArray(config[key]) ||
        config[key].some(
          (path) => typeof path !== "string" || (path && !path.startsWith("/")),
        ))
    )
      throw new Error(`${key} must contain JSON pointers`);
  }
  if (
    config.redactHeaders !== undefined &&
    (!Array.isArray(config.redactHeaders) ||
      config.redactHeaders.some((name) => typeof name !== "string"))
  )
    throw new Error("redactHeaders must be an array of strings");
  if (config.app !== undefined) {
    if (
      !config.app ||
      !Array.isArray(config.app.command) ||
      config.app.command.length === 0 ||
      config.app.command.some((part) => typeof part !== "string" || !part)
    )
      throw new Error(
        "app.command must be a non-empty array of command arguments",
      );
    if (
      !Number.isInteger(config.app.startupTimeoutMs ?? 30000) ||
      (config.app.startupTimeoutMs ?? 30000) < 1
    )
      throw new Error("app.startupTimeoutMs must be a positive integer");
    if (
      config.app.readyPath !== undefined &&
      (typeof config.app.readyPath !== "string" ||
        !config.app.readyPath.startsWith("/"))
    )
      throw new Error("app.readyPath must begin with /");
    if (
      config.app.env !== undefined &&
      (!config.app.env ||
        typeof config.app.env !== "object" ||
        Array.isArray(config.app.env) ||
        Object.values(config.app.env).some(
          (value) => typeof value !== "string",
        ))
    )
      throw new Error("app.env must contain string values");
  }
}

export async function record(config, baseUrl, file) {
  const base = parseBase(baseUrl);
  const scenarios = [];
  for (const item of config.scenarios) {
    const result = await request(config, item, base);
    const failures = expectationFailures(result, item);
    if (failures.length)
      throw new Error(
        `${item.name}: baseline did not satisfy expectations: ${formatFailures(failures)}; recording not written`,
      );
    scenarios.push(result);
  }
  const payload = {
    format: FORMAT,
    configHash: digest(config),
    baseUrl: base.origin,
    recordedAt: new Date().toISOString(),
    scenarios,
  };
  const recording = { ...payload, integrity: digest(payload) };
  await mkdir(dirname(file), { recursive: true });
  const temporaryFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryFile, `${JSON.stringify(recording, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporaryFile, file);
  } catch (error) {
    await rm(temporaryFile, { force: true });
    throw error;
  }
  return recording;
}

export async function compare(config, baseUrl, file) {
  let baseline;
  try {
    baseline = JSON.parse(
      (await readFile(file, "utf8")).replace(/^\uFEFF/, ""),
    );
  } catch (error) {
    throw new Error(`Cannot read recording ${file}: ${error.message}`);
  }
  if (
    !baseline ||
    baseline.format !== FORMAT ||
    !Array.isArray(baseline.scenarios) ||
    typeof baseline.integrity !== "string"
  )
    throw new Error("Unsupported or malformed recording");
  const { integrity, ...payload } = baseline;
  if (integrity !== digest(payload))
    throw new Error(
      "Recording integrity check failed; record the baseline again from a trusted target",
    );
  if (baseline.configHash !== digest(config))
    throw new Error("Config differs from the one used to record the baseline");
  const old = new Map(baseline.scenarios.map((item) => [item.name, item]));
  const base = parseBase(baseUrl);
  const outcomes = [];
  for (const item of config.scenarios) {
    if (!old.has(item.name))
      throw new Error(`Recording is missing scenario: ${item.name}`);
    const actual = await request(config, item, base);
    const differences = diff(old.get(item.name), actual, config);
    differences.push(...expectationFailures(actual, item));
    outcomes.push({ name: item.name, differences });
  }
  return outcomes;
}

function validateExpect(expect, name) {
  if (expect === undefined) return;
  if (!expect || typeof expect !== "object" || Array.isArray(expect))
    throw new Error(`${name}: expect must be an object`);
  if (
    expect.status !== undefined &&
    (!Number.isInteger(expect.status) ||
      expect.status < 100 ||
      expect.status > 599)
  )
    throw new Error(`${name}: expect.status must be an HTTP status`);
  if (
    expect.headers !== undefined &&
    (!expect.headers ||
      typeof expect.headers !== "object" ||
      Array.isArray(expect.headers))
  )
    throw new Error(`${name}: expect.headers must be an object`);
  if (
    expect.json !== undefined &&
    (!expect.json ||
      typeof expect.json !== "object" ||
      Array.isArray(expect.json) ||
      Object.keys(expect.json).some(
        (pointer) =>
          pointer && (!pointer.startsWith("/") || /~(?![01])/.test(pointer)),
      ))
  )
    throw new Error(
      `${name}: expect.json maps JSON pointers to expected values`,
    );
}

function expectationFailures(actual, item) {
  const expect = item.expect ?? {};
  const failures = [];
  const expectedStatus = expect.status ?? item.expectStatus ?? 200;
  if (actual.status !== expectedStatus)
    failures.push({
      path: "expect.status",
      before: expectedStatus,
      after: actual.status,
    });
  for (const [name, value] of Object.entries(expect.headers ?? {})) {
    const key = name.toLowerCase();
    const observed = actual.headers[key] ?? null;
    if (observed !== value)
      failures.push({
        path: `expect.headers.${key}`,
        before: value,
        after: observed,
      });
  }
  for (const [pointer, value] of Object.entries(expect.json ?? {})) {
    const observed = pointerValue(
      actual.bodyKind === "json" ? actual.body : undefined,
      pointer,
    );
    if (!observed.found || !sameJson(observed.value, value))
      failures.push({
        path: `expect.json${pointer}`,
        before: value,
        after: observed.found ? observed.value : "[missing]",
      });
  }
  return failures;
}

function diff(before, after, config) {
  const result = [];
  if (before.status !== after.status)
    result.push({ path: "status", before: before.status, after: after.status });
  for (const header of config.headersToCompare ?? DEFAULT_HEADERS) {
    const key = header.toLowerCase();
    if ((before.headers[key] ?? null) !== (after.headers[key] ?? null))
      result.push({
        path: `headers.${key}`,
        before: before.headers[key] ?? null,
        after: after.headers[key] ?? null,
      });
  }
  if (before.bodyKind !== after.bodyKind)
    result.push({
      path: "body",
      before: preview(before.body),
      after: preview(after.body),
    });
  else if (before.bodyKind === "json")
    diffValue(before.body, after.body, "", result);
  else if (before.body !== after.body)
    result.push({
      path: "body",
      before: preview(before.body),
      after: preview(after.body),
    });
  return result;
}

async function request(config, item, base) {
  const url = new URL(item.path, base);
  if (url.origin !== base.origin)
    throw new Error(`${item.name}: request escaped configured origin`);
  const headers = new Headers(item.headers ?? {});
  let body;
  if (item.body !== undefined && item.body !== null) {
    body =
      typeof item.body === "string" ? item.body : JSON.stringify(item.body);
    if (!headers.has("content-type"))
      headers.set(
        "content-type",
        typeof item.body === "string"
          ? "text/plain; charset=utf-8"
          : "application/json",
      );
  }
  let response;
  try {
    response = await fetch(url, {
      method: item.method ?? "GET",
      headers,
      body: ["GET", "HEAD"].includes(item.method ?? "GET") ? undefined : body,
      signal: AbortSignal.timeout(config.timeoutMs ?? 5000),
      redirect: "manual",
    });
  } catch (error) {
    throw new Error(`${item.name}: request failed: ${error.message}`);
  }
  const raw = await readLimited(
    response,
    config.maxBodyBytes ?? 5242880,
    item.name,
  );
  const responseHeaders = {};
  const redacted = new Set(
    (config.redactHeaders ?? []).map((name) => name.toLowerCase()),
  );
  for (const name of new Set([
    ...(config.headersToCompare ?? DEFAULT_HEADERS),
    ...Object.keys(item.expect?.headers ?? {}),
  ])) {
    const key = name.toLowerCase();
    const value = response.headers.get(name);
    responseHeaders[key] =
      redacted.has(key) && value !== null ? REDACTED : value;
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().includes("json")) {
    try {
      return {
        name: item.name,
        status: response.status,
        headers: responseHeaders,
        bodyKind: "json",
        body: strip(
          JSON.parse(raw),
          new Set(config.ignoreJsonPointers ?? []),
          new Set(config.redactJsonPointers ?? []),
        ),
      };
    } catch {}
  }
  return {
    name: item.name,
    status: response.status,
    headers: responseHeaders,
    bodyKind: "text",
    body: raw.replace(/\r\n/g, "\n").trimEnd(),
  };
}

async function readLimited(response, limit, name) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error(`${name}: response exceeded maxBodyBytes (${limit})`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function strip(value, ignored, redacted, pointer = "") {
  if (redacted.has(pointer)) return REDACTED;
  if (Array.isArray(value))
    return value.map((item, index) =>
      strip(item, ignored, redacted, `${pointer}/${index}`),
    );
  if (value && typeof value === "object") {
    const output = {};
    for (const key of Object.keys(value).sort()) {
      const path = `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      if (!ignored.has(path))
        output[key] = strip(value[key], ignored, redacted, path);
    }
    return output;
  }
  return value;
}

function diffValue(before, after, path, output) {
  if (Object.is(before, after)) return;
  if (
    before &&
    after &&
    typeof before === "object" &&
    typeof after === "object" &&
    Array.isArray(before) === Array.isArray(after)
  ) {
    const keys = [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].sort((a, b) =>
      String(a).localeCompare(String(b), undefined, { numeric: true }),
    );
    for (const key of keys) {
      const child =
        `${path}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}` ||
        "/";
      if (!(key in before))
        output.push({
          path: child,
          before: "[missing]",
          after: preview(after[key]),
        });
      else if (!(key in after))
        output.push({
          path: child,
          before: preview(before[key]),
          after: "[missing]",
        });
      else diffValue(before[key], after[key], child, output);
      if (output.length >= 50) return;
    }
    return;
  }
  output.push({
    path: path || "/",
    before: preview(before),
    after: preview(after),
  });
}

function pointerValue(value, pointer) {
  if (pointer === "") return { found: true, value };
  if (
    typeof pointer !== "string" ||
    !pointer.startsWith("/") ||
    /~(?![01])/.test(pointer)
  )
    return { found: false };
  let current = value;
  for (const segment of pointer
    .slice(1)
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (
      current === null ||
      typeof current !== "object" ||
      !(segment in current)
    )
      return { found: false };
    current = current[segment];
  }
  return { found: true, value: current };
}

function sameJson(a, b) {
  if (Object.is(a, b)) return true;
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key, index) => key === bKeys[index] && sameJson(a[key], b[key]),
    )
  );
}

function parseBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid base URL: ${value}`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Base URL must be an http(s) origin without credentials, query, or fragment",
    );
  return url;
}

function digest(value) {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex");
}
function canonicalStringify(value) {
  if (Array.isArray(value))
    return `[${value.map(canonicalStringify).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function preview(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}
function formatFailures(failures) {
  return failures
    .map(
      (failure) =>
        `${failure.path} expected ${JSON.stringify(failure.before)}, got ${JSON.stringify(failure.after)}`,
    )
    .join("; ");
}
