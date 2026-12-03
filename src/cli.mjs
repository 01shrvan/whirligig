#!/usr/bin/env node
import { resolve } from "node:path";
import { compare, loadConfig, record } from "./replay.mjs";
import { startTargetApp } from "./server.mjs";

async function main(args) {
  const [command, ...rest] = args;
  if (!["record", "check"].includes(command)) return usage();
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (
      !["--config", "--url", "--target", "--out", "--recording"].includes(key)
    ) {
      throw new Error(`Unknown option: ${key}`);
    }
    if (!rest[i + 1] || rest[i + 1].startsWith("--"))
      throw new Error(`Missing value for ${key}`);
    options[key.slice(2)] = rest[++i];
  }
  if (Boolean(options.url) === Boolean(options.target))
    throw new Error("Provide exactly one of --url or --target");
  const configPath = resolve(options.config ?? "replay.config.json");
  const config = await loadConfig(configPath);
  let started;
  let url = options.url;
  try {
    if (options.target) {
      if (!config.app)
        throw new Error(
          "Config needs an app.command array when using --target",
        );
      started = await startTargetApp(config.app, resolve(options.target));
      url = started.baseUrl;
      console.log(`APP READY ${url}`);
    }
    if (command === "record") {
      const output = resolve(options.out ?? ".whirligig/baseline.json");
      const result = await record(config, url, output);
      console.log(
        `RECORDED ${result.scenarios.length} scenarios from ${result.baseUrl}\n  ${output}`,
      );
      return;
    }
    if (!options.recording) throw new Error("Missing required --recording");
    const outcomes = await compare(config, url, resolve(options.recording));
    let failed = false;
    for (const outcome of outcomes) {
      if (!outcome.differences.length) {
        console.log(`PASS ${outcome.name}`);
        continue;
      }
      failed = true;
      console.log(`FAIL ${outcome.name}`);
      for (const item of outcome.differences)
        console.log(
          `  ${item.path}: ${JSON.stringify(item.before)} -> ${JSON.stringify(item.after)}`,
        );
    }
    const changes = outcomes.filter((item) => item.differences.length).length;
    console.log(
      failed
        ? `FAIL upgrade gate (${changes}/${outcomes.length} scenarios changed)`
        : `PASS upgrade gate (${outcomes.length} scenarios matched)`,
    );
    if (failed) process.exitCode = 1;
  } finally {
    if (started) await started.stop();
  }
}

function usage() {
  console.log(
    "Whirligig\n\n  node src/cli.mjs record --url http://localhost:3000 [--config replay.config.json]\n  node src/cli.mjs check --url http://localhost:3001 --recording .whirligig/baseline.json [--config replay.config.json]\n  node src/cli.mjs record --target ../app-before --config replay.config.json\n  node src/cli.mjs check --target ../app-after --recording .whirligig/baseline.json --config replay.config.json",
  );
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 2;
});
