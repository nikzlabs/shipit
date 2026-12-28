import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { DatabaseManager } from "../shared/database.js";
import { configureLfsHostCredentialResolver } from "../shared/git-remote-credential.js";
import type { RepoNotice } from "../shared/types.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";
import { fetchLfsIntoCache } from "./git-lfs-store.js";
import { lfsCacheNotice, readLfsRefusal } from "./lfs-cache-notice.js";
import { createLfsHostCredentialResolver } from "./lfs-host-credential.js";
import type { GitHubAuthManager } from "./github-auth.js";
import { RepoGit } from "./repo-git.js";
import { createRepoPrefetcher } from "./repo-prefetch.js";
import { RepoStore } from "./repo-store.js";
import { RepoNoticeReporter } from "./services/repo-notices.js";

const run = (cmd: string, cwd: string): string =>
  execSync(cmd, { cwd, stdio: ["pipe", "pipe", "pipe"] }).toString();

const REPO = "https://github.com/example/game.git";

// Real git + git-lfs, because the causes are told apart by what git-lfs prints.
describe("lfsCacheNotice", () => {
  let certDir: string;
  let server: https.Server;
  let host = "";
  let respond: "auth" | "403" | "404" | "500" | "storage-403" = "auth";
  let requests = 0;
  let root: string;
  let bareDir: string;
  let secrets: Record<string, string>;
  let savedGlobal: string | undefined;

  beforeAll(async () => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-lfs-notice-tls-"));
    run(
      "openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 1 "
      + "-subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1",
      certDir,
    );
    const expected = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
    server = https.createServer({
      key: fs.readFileSync(path.join(certDir, "key.pem")),
      cert: fs.readFileSync(path.join(certDir, "cert.pem")),
    }, (req, res) => {
      requests++;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url?.startsWith("/object/")) {
          if (respond === "storage-403") res.writeHead(403).end();
          else res.writeHead(200).end("art");
          return;
        }
        const status = respond === "auth"
          ? (req.headers.authorization === expected ? 200 : 401)
          : respond === "storage-403" ? 200 : Number(respond);
        if (status !== 200) {
          res.writeHead(status, { "WWW-Authenticate": "Basic realm=\"lfs\"" }).end();
          return;
        }
        const { objects } = JSON.parse(Buffer.concat(chunks).toString()) as { objects: { oid: string; size: number }[] };
        res.writeHead(200, { "Content-Type": "application/vnd.git-lfs+json" }).end(JSON.stringify({
          transfer: "basic",
          objects: objects.map((o) => ({
            ...o, authenticated: true, actions: { download: { href: `https://${host}/object/${o.oid}` } },
          })),
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => {
    server.close();
    fs.rmSync(certDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-lfs-notice-"));
    savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(path.join(root, "credentials"));
    setGitIdentity("Test", "test@example.com");
    bareDir = path.join(root, "cache.git");
    respond = "auth";
    requests = 0;
    secrets = {};
    vi.stubEnv("SHIPIT_GIT_LFS_CACHE_FETCH_TIMEOUT_MS", "8000");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    configureLfsHostCredentialResolver(createLfsHostCredentialResolver({
      loadSecrets: () => secrets,
      repoUrlForDir: () => REPO,
    }));
  });

  afterEach(() => {
    configureLfsHostCredentialResolver(undefined);
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function makeCache(shipitYaml?: string, lfsUrl = `https://${host}/example/game`): void {
    const work = path.join(root, "work");
    fs.mkdirSync(work);
    run("git init -q -b main", work);
    fs.writeFileSync(path.join(work, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n");
    fs.writeFileSync(path.join(work, ".lfsconfig"), `[lfs]\n\turl = ${lfsUrl}\n`);
    if (shipitYaml !== undefined) fs.writeFileSync(path.join(work, "shipit.yaml"), shipitYaml);
    // The pointer to "art", written as a plain file.
    run("git -c filter.lfs.clean= -c filter.lfs.process= -c filter.lfs.required=false add -A", work);
    fs.writeFileSync(path.join(work, "a.png"),
      "version https://git-lfs.github.com/spec/v1\n"
      + `oid sha256:${createHash("sha256").update("art").digest("hex")}\nsize 3\n`);
    run("git -c filter.lfs.clean= -c filter.lfs.process= -c filter.lfs.required=false add -A && git commit -q -m init", work);
    run(`git clone -q --bare work cache.git`, root);
    run(`git remote set-url origin ${REPO}`, bareDir);
    run(`git config http.sslCAInfo ${path.join(certDir, "cert.pem")}`, bareDir);
  }

  const declared = (): string => `lfs:\n  host: ${host}\n  credential: LFS_CREDENTIAL\n`;

  async function noticeNow(): Promise<RepoNotice | null> {
    const result = await fetchLfsIntoCache(bareDir, { isAvailable: async () => true });
    if (result.status !== "failed") throw new Error(`expected a failure, got ${result.status}`);
    return lfsCacheNotice(bareDir, result);
  }

  it("says that no `lfs` section names a credential, and gives the section to add", async () => {
    makeCache("agent: {}\n");
    const first = await noticeNow();
    expect(first).toMatchObject({ problem: `absent:${host}`, action: "project-secrets" });
    expect(first?.detail).toContain("has no `lfs` section");
    expect(first?.snippet).toBe(declared());
    // git-lfs remembers that the host wants a sign-in, and prints less the second time.
    expect(await noticeNow()).toEqual(first);
  });

  it("does not blame the GitHub credential for another host's refusal", async () => {
    makeCache();
    await fetchLfsIntoCache(bareDir, {
      isAvailable: async () => true,
      resolveCredential: async () => ({ username: "x-access-token", password: "gh-token" }),
    });
    const logged = vi.mocked(console.warn).mock.calls.flat().join("\n");
    expect(logged).toContain("Cache LFS fetch failed");
    expect(logged).not.toContain("refused the credential ShipIt holds");
    expect(logged).not.toContain("trace git-lfs");
  });

  it("says the same when the repository has no shipit.yaml", async () => {
    makeCache();
    expect((await noticeNow())?.problem).toBe(`absent:${host}`);
  });

  it("says that ShipIt ignores an invalid section, without quoting it", async () => {
    makeCache(`lfs:\n  host: ${host}\n  credential: https://alice:s3cret@${host}\n`);
    const notice = await noticeNow();
    expect(notice?.detail).toContain("because it is not valid");
    expect(JSON.stringify(notice)).not.toContain("s3cret");
  });

  it("says that the section names another host", async () => {
    makeCache("lfs:\n  host: other.example.com\n  credential: MY_LFS\n");
    const notice = await noticeNow();
    expect(notice?.detail).toContain("another host, `other.example.com`");
    expect(notice?.snippet).toBe(`lfs:\n  host: ${host}\n  credential: MY_LFS\n`);
  });

  it.each([
    ["missing", undefined, "`LFS_CREDENTIAL` is not set"],
    ["malformed", "alice s3cret", "not in the right form"],
    ["other-host", "https://alice:s3cret@other.example.com", "is for another host"],
  ])("names a %s secret, never its value", async (cause, value, text) => {
    makeCache(declared());
    if (value) secrets.LFS_CREDENTIAL = value;
    const notice = await noticeNow();
    expect(notice).toMatchObject({ problem: `${cause}:${host}:LFS_CREDENTIAL`, action: "project-secrets" });
    expect(notice?.detail).toContain(text);
    expect(JSON.stringify(notice)).not.toContain("s3cret");
  });

  it("stops at the first refusal of the password, where git-lfs would ask forever", async () => {
    makeCache(declared());
    secrets.LFS_CREDENTIAL = `https://alice:wrong@${host}`;
    const notice = await noticeNow();
    expect(notice?.problem).toBe(`refused:${host}:LFS_CREDENTIAL`);
    expect(notice?.detail).toContain("refused the username and password");
    expect(requests).toBeLessThan(50);
  });

  it.each(["403", "404"] as const)("says that the server answered %s to the declared user", async (status) => {
    makeCache(declared());
    secrets.LFS_CREDENTIAL = `https://alice:s3cret@${host}`;
    respond = status;
    const notice = await noticeNow();
    expect(notice?.problem).toBe(`denied:${status}:${host}:LFS_CREDENTIAL`);
    expect(notice?.detail).toContain(`answered ShipIt's request with ${status}`);
  });

  it("asks for a check of the address before a sign-in when an anonymous request gets 404", async () => {
    makeCache();
    respond = "404";
    const notice = await noticeNow();
    expect(notice?.problem).toBe(`absent:${host}`);
    expect(notice?.fix).toMatch(/^First check that the LFS address in `\.lfsconfig` is right\./);
  });

  it("claims nothing about a secret that ShipIt failed to look up", async () => {
    makeCache(declared());
    configureLfsHostCredentialResolver(() => Promise.reject(new Error("database locked")));
    respond = "403";
    expect(await noticeNow()).toBeNull();
  });

  it.each(["500", "storage-403"] as const)("gives no notice for %s", async (failure) => {
    makeCache(declared());
    secrets.LFS_CREDENTIAL = `https://alice:s3cret@${host}`;
    respond = failure;
    expect(await noticeNow()).toBeNull();
  });

  it("gives no notice for a server that cannot be reached", async () => {
    makeCache(undefined, "https://127.0.0.1:1/example/game");
    expect(await noticeNow()).toBeNull();
  });

  it("sends the user to the GitHub account for GitHub's own refusal", async () => {
    const notice = await lfsCacheNotice(root, {
      status: "failed",
      ref: "main",
      hadSecret: false,
      output: "batch response: This repository is over its data quota.",
      trace: "10:00:00.000001 trace git-lfs: HTTP: POST https://github.com/example/game.git/info/lfs/objects/batch\n"
        + "10:00:00.000002 trace git-lfs: HTTP: 403",
    });
    expect(notice).toMatchObject({ problem: "github:403", action: "integrations" });
  });

  it("shows one notice while the prefetch keeps failing, and clears it after the next success", async () => {
    makeCache(declared());
    const remoteUrl = `file://${path.join(root, "work")}`;
    run(`git remote set-url origin ${remoteUrl}`, bareDir);
    const db = new DatabaseManager(":memory:");
    const store = new RepoStore(db);
    store.add(remoteUrl);
    store.setReady(remoteUrl);
    const broadcast = vi.fn();
    const prefetcher = createRepoPrefetcher({
      repoStore: store,
      getBareCacheDir: () => bareDir,
      createRepoGit: (dir) => new RepoGit(dir),
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      notices: new RepoNoticeReporter(store, broadcast),
    });
    const failures = (): number =>
      vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes("Cache LFS fetch failed")).length;
    const prefetchUntil = (done: () => boolean): Promise<void> => vi.waitFor(() => {
      prefetcher.prefetchRepo(remoteUrl);
      if (!done()) throw new Error("not yet");
    }, { timeout: 20_000, interval: 50 });

    await prefetchUntil(() => failures() >= 4);
    expect(store.get(remoteUrl)?.notices).toMatchObject([{ problem: `missing:${host}:LFS_CREDENTIAL` }]);
    expect(broadcast).toHaveBeenCalledTimes(1);

    secrets.LFS_CREDENTIAL = `https://alice:s3cret@${host}`;
    await prefetchUntil(() => store.get(remoteUrl)?.notices === undefined);
    expect(broadcast).toHaveBeenCalledTimes(2);
    db.close();
  }, 40_000);
});

describe("readLfsRefusal", () => {
  it("ignores a sign-in that the storage behind the server asks for", () => {
    expect(readLfsRefusal({
      output: "Git credentials for https://storage.example.com/object not found.\nerror: failed to fetch some objects",
      trace: "",
    })).toBeNull();
  });

  it("reads the last batch request, not an earlier 401 that asked for the credential", () => {
    const post = "t trace git-lfs: HTTP: POST https://lfs.example.com/a/objects/batch";
    expect(readLfsRefusal({
      output: "batch response: x",
      trace: [post, "t trace git-lfs: HTTP: 401", post, "t trace git-lfs: HTTP: 503"].join("\n"),
    })).toBeNull();
  });
});
