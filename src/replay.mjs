import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const FORMAT = 'whirligig-recording-v1';
const DEFAULT_HEADERS = ['content-type', 'location'];

export async function loadConfig(file) {
  let config;
  try { config = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`Cannot read config ${file}: ${error.message}`); }
  validateConfig(config);
  return config;
}

export function validateConfig(config) {
  if (!config || config.version !== 1) throw new Error('Config must set version to 1');
  if (!Array.isArray(config.scenarios) || config.scenarios.length === 0) throw new Error('Config needs at least one scenario');
  const names = new Set();
  for (const item of config.scenarios) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) throw new Error('Each scenario needs a name');
    if (names.has(item.name)) throw new Error(`Duplicate scenario name: ${item.name}`);
    names.add(item.name);
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(item.method ?? 'GET')) throw new Error(`Unsupported method in ${item.name}`);
    if (typeof item.path !== 'string' || !item.path.startsWith('/') || item.path.startsWith('//')) throw new Error(`Scenario ${item.name} path must be a local path beginning with /`);
    if (item.expectStatus !== undefined && (!Number.isInteger(item.expectStatus) || item.expectStatus < 100 || item.expectStatus > 599)) throw new Error(`Invalid expectStatus in ${item.name}`);
  }
  if (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1)) throw new Error('timeoutMs must be a positive integer');
  if (config.headersToCompare !== undefined && (!Array.isArray(config.headersToCompare) || config.headersToCompare.some((name) => typeof name !== 'string'))) throw new Error('headersToCompare must be an array of strings');
  if (config.ignoreJsonPointers !== undefined && (!Array.isArray(config.ignoreJsonPointers) || config.ignoreJsonPointers.some((path) => typeof path !== 'string' || (path && !path.startsWith('/'))))) throw new Error('ignoreJsonPointers must contain JSON pointers');
}

export async function record(config, baseUrl, file) {
  const base = parseBase(baseUrl);
  const scenarios = [];
  for (const item of config.scenarios) {
    const result = await request(config, item, base);
    const expected = item.expectStatus ?? 200;
    if (result.status !== expected) throw new Error(`${item.name}: baseline returned ${result.status}, expected ${expected}; recording not written`);
    scenarios.push(result);
  }
  const recording = { format: FORMAT, configHash: digest(config), baseUrl: base.origin, recordedAt: new Date().toISOString(), scenarios };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(recording, null, 2)}\n`, 'utf8');
  return recording;
}

export async function compare(config, baseUrl, file) {
  let baseline;
  try { baseline = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`Cannot read recording ${file}: ${error.message}`); }
  if (baseline.format !== FORMAT) throw new Error('Unsupported recording format');
  if (baseline.configHash !== digest(config)) throw new Error('Config differs from the one used to record the baseline');
  const old = new Map(baseline.scenarios.map((item) => [item.name, item]));
  const base = parseBase(baseUrl);
  const outcomes = [];
  for (const item of config.scenarios) {
    if (!old.has(item.name)) throw new Error(`Recording is missing scenario: ${item.name}`);
    outcomes.push({ name: item.name, differences: diff(old.get(item.name), await request(config, item, base), config) });
  }
  return outcomes;
}

function diff(before, after, config) {
  const result = [];
  if (before.status !== after.status) result.push({ path: 'status', before: before.status, after: after.status });
  for (const header of config.headersToCompare ?? DEFAULT_HEADERS) {
    const key = header.toLowerCase();
    if ((before.headers[key] ?? null) !== (after.headers[key] ?? null)) result.push({ path: `headers.${key}`, before: before.headers[key] ?? null, after: after.headers[key] ?? null });
  }
  if (before.bodyKind !== after.bodyKind) result.push({ path: 'body', before: preview(before.body), after: preview(after.body) });
  else if (before.bodyKind === 'json') diffValue(before.body, after.body, '', result);
  else if (before.body !== after.body) result.push({ path: 'body', before: preview(before.body), after: preview(after.body) });
  return result;
}

async function request(config, item, base) {
  const url = new URL(item.path, base);
  if (url.origin !== base.origin) throw new Error(`${item.name}: request escaped configured origin`);
  const headers = new Headers(item.headers ?? {});
  let body;
  if (item.body !== undefined && item.body !== null) {
    body = typeof item.body === 'string' ? item.body : JSON.stringify(item.body);
    if (!headers.has('content-type')) headers.set('content-type', typeof item.body === 'string' ? 'text/plain; charset=utf-8' : 'application/json');
  }
  let response;
  try {
    response = await fetch(url, { method: item.method ?? 'GET', headers, body: ['GET', 'HEAD'].includes(item.method ?? 'GET') ? undefined : body, signal: AbortSignal.timeout(config.timeoutMs ?? 5000), redirect: 'manual' });
  } catch (error) { throw new Error(`${item.name}: request failed: ${error.message}`); }
  const raw = await response.text();
  const max = config.maxBodyBytes ?? 5242880;
  if (Buffer.byteLength(raw) > max) throw new Error(`${item.name}: response exceeded maxBodyBytes (${max})`);
  const responseHeaders = {};
  for (const name of config.headersToCompare ?? DEFAULT_HEADERS) responseHeaders[name.toLowerCase()] = response.headers.get(name);
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('json')) {
    try { return { name: item.name, status: response.status, headers: responseHeaders, bodyKind: 'json', body: strip(JSON.parse(raw), new Set(config.ignoreJsonPointers ?? [])) }; }
    catch { }
  }
  return { name: item.name, status: response.status, headers: responseHeaders, bodyKind: 'text', body: raw.replace(/\r\n/g, '\n').trimEnd() };
}

function strip(value, ignored, pointer = '') {
  if (Array.isArray(value)) return value.map((item, index) => strip(item, ignored, `${pointer}/${index}`));
  if (value && typeof value === 'object') {
    const output = {};
    for (const key of Object.keys(value).sort()) {
      const path = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      if (!ignored.has(path)) output[key] = strip(value[key], ignored, path);
    }
    return output;
  }
  return value;
}

function diffValue(before, after, path, output) {
  if (Object.is(before, after)) return;
  if (before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
    for (const key of keys) {
      const child = `${path}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}` || '/';
      if (!(key in before)) output.push({ path: child, before: '[missing]', after: preview(after[key]) });
      else if (!(key in after)) output.push({ path: child, before: preview(before[key]), after: '[missing]' });
      else diffValue(before[key], after[key], child, output);
      if (output.length >= 50) return;
    }
    return;
  }
  output.push({ path: path || '/', before: preview(before), after: preview(after) });
}

function parseBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`Invalid base URL: ${value}`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Base URL must be an http(s) origin without credentials, query, or fragment');
  return url;
}

function digest(config) { return createHash('sha256').update(JSON.stringify(config)).digest('hex'); }
function preview(value) { const text = typeof value === 'string' ? value : JSON.stringify(value); return text.length > 180 ? `${text.slice(0, 177)}...` : text; }

