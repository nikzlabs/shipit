import Fastify from "fastify";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerMergeCheckRoute } from "./merge-check-routes.js";

let dir: string;
let commit: string;
let app: ReturnType<typeof Fastify>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-check-route-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "c");
  commit = git("rev-parse", "HEAD").toString().trim();
  app = Fastify();
  registerMergeCheckRoute(app, dir);
});

afterEach(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("answers with the result of the command", async () => {
  const res = await app.inject({ method: "POST", url: "/merge-check", payload: { install: [], repoSubdir: "", commit, command: "echo no; exit 2" } });
  expect(res.json()).toEqual({ ok: false, reason: "failed (exit code 2)", output: "no" });
});

it("refuses a directory outside the workspace, and a commit that is no hash", async () => {
  const post = (payload: object) => app.inject({ method: "POST", url: "/merge-check", payload });
  expect((await post({ install: [], repoSubdir: "../x", commit, command: "true" })).statusCode).toBe(400);
  expect((await post({ install: [], repoSubdir: "", commit: "--orphan", command: "true" })).statusCode).toBe(400);
});

it("stops the command when the caller leaves", async () => {
  const marker = path.join(dir, "marker");
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const caller = new AbortController();
  const asked = fetch(`${address}/merge-check`, {
    method: "POST", signal: caller.signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ install: [], repoSubdir: "", commit, command: `echo begun > ${marker}; sleep 2; echo ended > ${marker}` }),
  }).catch(() => "left");
  await vi.waitFor(() => { expect(fs.existsSync(marker)).toBe(true); }, 5000);
  caller.abort();
  expect(await asked).toBe("left");
  await new Promise((resolve) => { setTimeout(resolve, 2500); });
  expect(fs.readFileSync(marker, "utf8")).toBe("begun\n");
}, 15_000);
