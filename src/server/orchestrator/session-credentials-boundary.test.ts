import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureSessionAccountCredentials,
  ensureSessionAgentUserConfig,
  ensureSessionCredentialsScaffold,
  perSessionCredentialsDir,
  provisionSubAgentSpawnHome,
  readSessionAccountMarker,
  readSessionResidentRoute,
  sweepSubAgentSpawnHomes,
  syncAgentTokenIn,
  syncProviderAccountTokenBack,
  syncProviderAccountTokenIn,
  writeSessionAccountMarker,
  writeSessionResidentRoute,
} from "./session-credentials.js";
import { restoreOpenCodeAccount, revokeOpenCodeAccount } from "./openai-account-delivery.js";
import { FIFO_WAIT_MS, msWithFifoAt } from "../shared/fifo-test-helpers.js";

const creds = (tail: string, expiresAt: number): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: `token-${tail}`, expiresAt } });

/** What ShipIt does in a session's credentials must stay in that session's own directory. */
describe("session credentials stay inside the session", () => {
  let root: string;
  let own: string;
  let other: string;
  let otherState: Record<string, string>;
  const accountRoot = () => path.join(root, "provider-accounts", "claude", "acct");

  function snapshot(dir: string, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.join(prefix, entry.name);
      if (entry.isDirectory()) Object.assign(out, snapshot(path.join(dir, entry.name), rel));
      else out[rel] = fs.readFileSync(path.join(dir, entry.name), "utf8");
    }
    return out;
  }

  function put(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "creds-boundary-"));
    own = perSessionCredentialsDir(root, "own");
    other = perSessionCredentialsDir(root, "other");
    fs.mkdirSync(own, { recursive: true });
    put(path.join(accountRoot(), ".claude", ".credentials.json"), creds("source", 5_000_000_000_000));
    put(path.join(other, ".claude", ".credentials.json"), creds("other", 9_000_000_000_000));
    put(path.join(other, ".claude", "projects", "p", "c.jsonl"), "other conversation");
    put(path.join(other, ".claude.json"), "{}");
    put(path.join(other, ".gitconfig"), "other");
    put(path.join(other, ".local", "share", "opencode", "shipit-data", ".shipit-openai-account.json"), "{}");
    put(path.join(other, ".local", "share", "opencode", "shipit-data", "opencode", "auth.json"), "{}");
    otherState = snapshot(other);
  });

  afterEach(() => {
    expect(snapshot(other)).toEqual(otherState);
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(["/credentials/../nothing", "/credentials/x/../../other/.claude"])(
    "repairs a leaked link to %s without leaving the session",
    (target) => {
      fs.symlinkSync(target, path.join(own, ".claude"));
      put(path.join(root, ".claude", ".credentials.json"), creds("flat", 5_000_000_000_000));
      syncAgentTokenIn(root, "own", "claude");
      expect(snapshot(path.join(own, ".claude"))).toEqual({ ".credentials.json": creds("flat", 5_000_000_000_000) });
    },
  );

  it("merges no history that the orphan only links to", () => {
    const orphan = path.join(own, "provider-accounts", "claude", "acct", ".claude");
    fs.mkdirSync(orphan, { recursive: true });
    fs.mkdirSync(path.join(own, ".claude"));
    fs.symlinkSync(path.join(other, ".claude", "projects"), path.join(orphan, "projects"));
    syncProviderAccountTokenIn(root, "own", "claude", "acct");
    expect(fs.existsSync(path.join(own, ".claude", "projects"))).toBe(false);
  });

  it("publishes only a token that the session holds itself", () => {
    writeSessionAccountMarker(root, "own", "claude", "acct");
    fs.mkdirSync(path.join(own, ".claude"));
    fs.symlinkSync(
      path.join(other, ".claude", ".credentials.json"),
      path.join(own, ".claude", ".credentials.json"),
    );
    syncProviderAccountTokenBack(root, "own", "claude", "acct");
    expect(fs.readFileSync(path.join(accountRoot(), ".claude", ".credentials.json"), "utf8")).toContain("token-source");
  });

  it("ignores a recorded account that is not a plain id", () => {
    put(path.join(own, ".shipit-provider-accounts.json"), JSON.stringify({ claude: "../../../sessions/other" }));
    expect(readSessionAccountMarker(root, "own")).toEqual({});
  });

  it.each([
    [".gitconfig", () => { ensureSessionCredentialsScaffold(root, "own"); }],
    [".claude.json", () => { ensureSessionAgentUserConfig(root, "own", "claude"); }],
    [".shipit-resident-route.json", () => { writeSessionResidentRoute(root, "own", "claude", { kind: "account", id: "a" }); }],
  ])("replaces a link at %s", (name, run) => {
    const target = path.join(other, name === ".shipit-resident-route.json" ? ".claude.json" : name);
    fs.symlinkSync(target, path.join(own, name));
    run();
    expect(fs.lstatSync(path.join(own, name)).isFile()).toBe(true);
  });

  it.each([
    [".gitconfig", () => { ensureSessionCredentialsScaffold(root, "own"); }],
    [".claude.json", () => { ensureSessionAgentUserConfig(root, "own", "claude"); }],
    [".shipit-provider-accounts.json", () => { readSessionAccountMarker(root, "own"); }],
    [".shipit-resident-route.json", () => { readSessionResidentRoute(root, "own"); }],
    [".claude/.credentials.json", () => { syncProviderAccountTokenIn(root, "own", "claude", "acct"); }],
    [".claude/.credentials.json", () => { ensureSessionAccountCredentials(root, "own", "claude", "acct"); }],
    [".local/share/opencode/shipit-data/.shipit-openai-account.json", () => { restoreOpenCodeAccount(own, () => root); }],
  ])("does not wait on %s when it is not a regular file", (name, run) => {
    fs.mkdirSync(path.dirname(path.join(own, name)), { recursive: true });
    expect(msWithFifoAt(path.join(own, name), run)).toBeLessThan(FIFO_WAIT_MS);
  });

  it("releases only spawn homes that are the session's own", () => {
    fs.symlinkSync("..", path.join(own, "sub-agent-homes"));
    sweepSubAgentSpawnHomes(root, "own");
    expect(fs.existsSync(own)).toBe(true);
    provisionSubAgentSpawnHome(root, "own", "other", "claude", "acct");
    expect(fs.lstatSync(path.join(own, "sub-agent-homes")).isDirectory()).toBe(true);
  });

  it("clears a linked OpenCode data directory instead of the data behind it", () => {
    fs.symlinkSync(path.join(other, ".local"), path.join(own, ".local"));
    revokeOpenCodeAccount(own);
    expect(fs.existsSync(path.join(own, ".local"))).toBe(false);
  });

  describe("keeps the only copy", () => {
    const failOpenOf = (name: string): void => {
      const open = fs.openSync.bind(fs) as (...args: unknown[]) => number;
      vi.spyOn(fs, "openSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (String(file).endsWith(name)) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return open(file, ...rest);
      }) as typeof fs.openSync);
    };

    it.each([".claude/.credentials.json", ".shipit-spawn-home.json"])("of a rotated token when %s cannot be read", (name) => {
      provisionSubAgentSpawnHome(root, "own", "run", "claude", "acct");
      const token = path.join(own, "sub-agent-homes", "run", ".claude", ".credentials.json");
      fs.writeFileSync(token, creds("rotated", 8_000_000_000_000));
      failOpenOf(`run/${name}`);
      sweepSubAgentSpawnHomes(root, "own");
      expect(fs.readFileSync(token, "utf8")).toContain("token-rotated");
    });

    it("of a conversation that it could not read", () => {
      const conversation = path.join(own, "provider-accounts", "claude", "acct", ".claude", "projects", "p", "c.jsonl");
      put(conversation, "conversation");
      fs.mkdirSync(path.join(own, ".claude"));
      failOpenOf("projects/p/c.jsonl");
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readFileSync(conversation, "utf8")).toBe("conversation");
    });

    it("of another account's conversation, when the link leads to one account", () => {
      for (const account of ["acct", "second"]) {
        put(path.join(own, "provider-accounts", "claude", account, ".claude", "projects", "p", `${account}.jsonl`), account);
      }
      fs.symlinkSync("/credentials/provider-accounts/claude/acct/.claude", path.join(own, ".claude"));
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readdirSync(path.join(own, ".claude", "projects", "p")).sort()).toEqual(["acct.jsonl", "second.jsonl"]);
    });

    it("of another agent's conversations", () => {
      put(path.join(own, "provider-accounts", "claude", "acct", ".claude", "projects", "p", "c.jsonl"), "claude");
      const rollout = path.join(own, "provider-accounts", "codex", "acct", ".codex", "sessions", "r.jsonl");
      put(rollout, "codex");
      fs.mkdirSync(path.join(own, ".claude"));
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readFileSync(path.join(own, ".claude", "projects", "p", "c.jsonl"), "utf8")).toBe("claude");
      expect(fs.readFileSync(rollout, "utf8")).toBe("codex");
      expect(fs.existsSync(path.join(own, "provider-accounts", "claude"))).toBe(false);
    });
  });
});
