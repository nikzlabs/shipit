// Inlines the bootstrap so an SDK change can be tested before the orchestrator that serves
// the preview ships it; the proxy skips a page that already has the marker. See README.md.

import http from "node:http";
import fs from "node:fs";
import { AGENT_INTERFACE_SDK_SCRIPT } from "../src/server/shared/agent-interface-sdk/bootstrap.js";

const PORT = Number(process.env.PORT ?? 3002);
const HARNESS_PORT = Number(process.env.HARNESS_PORT ?? PORT + 1);
const withHarness = process.argv.includes("--harness");

const read = (name: string) => fs.readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

function send(res: http.ServerResponse, body: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

const pageServer = http.createServer((req, res) => {
  if (req.url === "/favicon.ico") {
    res.writeHead(204).end();
    return;
  }
  send(res, read("index.html").replace("<!--shipit-sdk-->", AGENT_INTERFACE_SDK_SCRIPT));
});
pageServer.listen(PORT, "0.0.0.0", () => {
  console.log(`[sdk-test] page      http://127.0.0.1:${PORT}/`);
});

if (withHarness) {
  const harnessServer = http.createServer((_req, res) => send(res, read("harness.html")));
  harnessServer.listen(HARNESS_PORT, "127.0.0.1", () => {
    console.log(
      `[sdk-test] harness   http://127.0.0.1:${HARNESS_PORT}/?child=${
        encodeURIComponent(`http://localhost:${PORT}/`)
      }`,
    );
  });
}
