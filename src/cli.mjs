#!/usr/bin/env node
import { resolve } from 'node:path';
import { compare, loadConfig, record } from './replay.mjs';

async function main(args) {
  const [command, ...rest] = args;
  if (!['record', 'check'].includes(command)) return usage();
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (!['--config', '--url', '--out', '--recording'].includes(key)) throw new Error(`Unknown option: ${key}`);
    if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`Missing value for ${key}`);
    options[key.slice(2)] = rest[++i];
  }
  if (!options.url) throw new Error('Missing required --url');
  const config = await loadConfig(resolve(options.config ?? 'replay.config.json'));
  if (command === 'record') {
    const output = resolve(options.out ?? '.whirligig/baseline.json');
    const result = await record(config, options.url, output);
    console.log(`RECORDED ${result.scenarios.length} scenarios from ${result.baseUrl}\n  ${output}`);
    return;
  }
  if (!options.recording) throw new Error('Missing required --recording');
  const outcomes = await compare(config, options.url, resolve(options.recording));
  let failed = false;
  for (const outcome of outcomes) {
    if (!outcome.differences.length) { console.log(`PASS ${outcome.name}`); continue; }
    failed = true;
    console.log(`FAIL ${outcome.name}`);
    for (const item of outcome.differences) console.log(`  ${item.path}: ${JSON.stringify(item.before)} -> ${JSON.stringify(item.after)}`);
  }
  const changes = outcomes.filter((item) => item.differences.length).length;
  console.log(failed ? `FAIL upgrade gate (${changes}/${outcomes.length} scenarios changed)` : `PASS upgrade gate (${outcomes.length} scenarios matched)`);
  if (failed) process.exitCode = 1;
}

function usage() {
  console.log('Whirligig\n\n  node src/cli.mjs record --url http://localhost:3000 [--config replay.config.json] [--out .whirligig/baseline.json]\n  node src/cli.mjs check --url http://localhost:3001 --recording .whirligig/baseline.json [--config replay.config.json]');
}

main(process.argv.slice(2)).catch((error) => { console.error(`ERROR ${error.message}`); process.exitCode = 2; });
