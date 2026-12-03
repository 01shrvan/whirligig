import { createServer } from "node:http";

const version = process.env.FIXTURE_VERSION ?? "baseline";
const server = createServer((request, response) => {
  if (request.url === "/ready" || request.url === "/api/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, version }));
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "not-found" }));
});
server.listen(Number(process.env.PORT), "127.0.0.1");
