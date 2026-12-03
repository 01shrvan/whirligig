# Whirligig

Record HTTP behavior from a Next.js app before a dependency upgrade, then replay the same requests against the upgraded app. A matching run passes. Changes to status, selected response headers, or response bodies fail the gate with a scenario name and JSON pointer.

Whirligig checks only the behavior covered by configured scenarios. It does not prove untested routes or hidden side effects safe.

## Quick start

Requires Node.js 20 or later. There are no runtime dependencies.

1. Copy `replay.config.json` into your Next.js project and edit the scenarios to cover important pages and API routes.
2. Start the current app, for example `pnpm dev -- --port 3100`.
3. Record the baseline from this folder:

   ```sh
   node src/cli.mjs record --config ../my-next-app/replay.config.json --url http://localhost:3100
   ```

4. Upgrade the dependency and start the candidate app on another port, for example `pnpm dev -- --port 3101`.
5. Replay the scenarios and use the exit code as the gate:

   ```sh
   node src/cli.mjs check --config ../my-next-app/replay.config.json --url http://localhost:3101 --recording .whirligig/baseline.json
   ```

Exit code `0` means every scenario matched. Exit code `1` means behavior changed. Exit code `2` means config, recording, or request setup failed. Re-record only when you intentionally accept candidate behavior as the new baseline.

## Scenario format

```json
{
  "version": 1,
  "timeoutMs": 5000,
  "headersToCompare": ["content-type", "location"],
  "ignoreJsonPointers": ["/generatedAt", "/requestId"],
  "scenarios": [
    {
      "name": "create-item",
      "method": "POST",
      "path": "/api/items",
      "headers": { "authorization": "Bearer fixture-token" },
      "body": { "name": "fixture" },
      "expectStatus": 201
    }
  ]
}
```

Methods supported: GET, HEAD, POST, PUT, PATCH, DELETE. Paths must start with `/` and remain on the configured origin. Object bodies are sent as JSON. Status is always compared. Only headers named in `headersToCompare` are compared. JSON bodies ignore object key order; `ignoreJsonPointers` uses RFC 6901 pointers to omit volatile fields, including nested paths such as `/meta/requestId`. Text bodies normalize line endings and trailing whitespace.

The baseline must satisfy each scenario's `expectStatus` (200 by default), so a broken baseline cannot silently become the reference. Recordings include a hash of the config; changing scenarios requires a new baseline.

## Tests

```sh
node --test
```

The tests use Node's built-in runner and a local HTTP fixture server.
