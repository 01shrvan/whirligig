import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { compare, record, validateConfig } from '../src/replay.mjs';

let server;
let baseUrl;
let folder;
let version = 'old';
let generatedAt = 'old';

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'whirligig-'));
  server = createServer((request, response) => {
    if (request.url === '/health') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'ok', generatedAt, version }));
      return;
    }
    response.statusCode = 404;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ error: 'missing' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await once(server, 'close');
  await rm(folder, { recursive: true, force: true });
});

const config = { version: 1, ignoreJsonPointers: ['/generatedAt'], scenarios: [{ name: 'health', path: '/health' }] };

test('records behavior and passes when only ignored values change', async () => {
  const file = join(folder, 'baseline.json');
  version = 'old';
  generatedAt = 'old';
  const saved = await record(config, baseUrl, file);
  assert.equal(saved.scenarios.length, 1);
  assert.match(await readFile(file, 'utf8'), /whirligig-recording-v1/);
  generatedAt = 'new';
  assert.deepEqual((await compare(config, baseUrl, file))[0].differences, []);
});

test('reports a meaningful JSON body mismatch by pointer', async () => {
  const file = join(folder, 'baseline.json');
  version = 'old';
  await record(config, baseUrl, file);
  version = 'new';
  assert.deepEqual((await compare(config, baseUrl, file))[0].differences, [{ path: '/version', before: 'old', after: 'new' }]);
});

test('does not record a baseline with an unexpected status', async () => {
  const broken = { version: 1, scenarios: [{ name: 'missing', path: '/missing', expectStatus: 200 }] };
  await assert.rejects(record(broken, baseUrl, join(folder, 'bad.json')), /expected 200/);
});

test('rejects external paths and duplicate scenario names', () => {
  assert.throws(() => validateConfig({ version: 1, scenarios: [{ name: 'escape', path: 'https://example.com' }] }), /local path/);
  assert.throws(() => validateConfig({ version: 1, scenarios: [{ name: 'one', path: '/' }, { name: 'one', path: '/two' }] }), /Duplicate/);
});

test('rejects a changed scenario config when checking', async () => {
  const file = join(folder, 'baseline.json');
  await record(config, baseUrl, file);
  await assert.rejects(compare({ ...config, timeoutMs: 9000 }, baseUrl, file), /Config differs/);
});

