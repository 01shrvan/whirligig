# Whirligig

Whirligig checks whether a dependency upgrade changed the HTTP behavior your Next.js app actually serves. It starts the app from a selected checkout, replays fixed request scenarios, compares the candidate with a recorded baseline, and exits nonzero when the gate fails.

It proves only the scenarios and response fields you configure. Database writes, browser rendering, and untested user journeys are outside this HTTP gate.

## Run against two app checkouts

Requires Node.js 20 or later and pnpm 10.17.1 or later.

1. Create two worktrees for your app, one at the known-good revision and one with the dependency upgrade:

   ```sh
   git -C ../my-next-app worktree add ../my-next-app-before <known-good-ref>
   git -C ../my-next-app worktree add ../my-next-app-after <upgrade-ref>
   ```

2. Install each checkout from its lockfile:

   ```sh
   pnpm --dir ../my-next-app-before install --frozen-lockfile
   pnpm --dir ../my-next-app-after install --frozen-lockfile
   ```

3. Edit `replay.config.json` to cover important routes and invariants. Record the known-good checkout:

   ```sh
   node src/cli.mjs record --target ../my-next-app-before
   ```

4. Replay against the upgraded checkout:

   ```sh
   node src/cli.mjs check --target ../my-next-app-after --recording .whirligig/baseline.json
   ```

Whirligig allocates a local port, starts the configured command, waits for its readiness route, runs the scenarios, and shuts down the process tree. On Windows, configure the runtime directly (the example starts Next through Node) so Whirligig can own and terminate the full process tree. On Unix it starts a process group and signals the group.

You can use an already-running app by passing `--url http://localhost:3000` instead of `--target`. Run `node src/cli.mjs` for command help. Exit code `0` means the scenarios match, `1` means behavior changed, and `2` means setup, configuration, or recording validation failed.

## Real Next.js example

`examples/next-app` is a small Next.js App Router fixture with a health route and a deterministic catalog response. Install it once with `pnpm --dir examples/next-app install --frozen-lockfile`, then try:

```sh
node src/cli.mjs record --config examples/next-app/whirligig.config.json --target examples/next-app --out .whirligig/next-baseline.json
node src/cli.mjs check --config examples/next-app/whirligig.config.json --target examples/next-app --recording .whirligig/next-baseline.json
```

To see a failure, change the fixture catalog price or ID between the record and check commands. The report points to the changed JSON field.

## Config

```json
{
  "version": 1,
  "timeoutMs": 5000,
  "maxBodyBytes": 1048576,
  "headersToCompare": ["content-type"],
  "ignoreJsonPointers": ["/generatedAt", "/requestId"],
  "redactJsonPointers": ["/account/email"],
  "app": {
    "command": [
      "pnpm",
      "dev",
      "--",
      "--hostname",
      "127.0.0.1",
      "--port",
      "{port}"
    ],
    "readyPath": "/api/health",
    "startupTimeoutMs": 60000,
    "env": { "NODE_ENV": "development" }
  },
  "scenarios": [
    {
      "name": "create-item",
      "method": "POST",
      "path": "/api/items",
      "headers": { "authorization": "Bearer fixture-token" },
      "body": { "name": "fixture" },
      "expect": {
        "status": 201,
        "headers": { "content-type": "application/json" },
        "json": { "/item/id": "fixture-item", "/item/name": "fixture" }
      }
    }
  ]
}
```

The command is an argument array and may contain `{port}`. Invoke a runtime directly instead of a shell wrapper so Whirligig can stop the full process tree. `app.cwd` can select a subdirectory inside `--target`. Configure all required environment values under `app.env`. Requests run sequentially, with one independent request per scenario. Methods supported: GET, HEAD, POST, PUT, PATCH, DELETE. Paths stay on the configured local origin. Object request bodies are sent as JSON.

Status is always compared. Only headers listed in `headersToCompare` and scenario `expect.headers` are stored. JSON object key order is ignored. `expect` checks the known-good contract before recording and checks the candidate too. `expect.json` keys are RFC 6901 JSON pointers. JSON response pointers in `ignoreJsonPointers` are omitted from snapshots; pointers in `redactJsonPointers` are replaced with `[REDACTED]` before writing recordings. Redacted fields are intentionally not compared. Recordings are written atomically with restrictive file permissions where supported and include a config hash and integrity checksum.

Recordings contain response bodies unless fields are omitted or redacted. Keep them local and configure redaction for private data. Request headers and request bodies are not copied into recordings.

## Development

```sh
pnpm install
pnpm format
pnpm test
pnpm format:check
```

Tests use Node's built-in runner and a local HTTP fixture. They cover baseline recording, status and JSON assertions, mismatch output, recording integrity, process startup/teardown, redaction, and CLI gate exit codes.
