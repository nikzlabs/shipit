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
  repushProviderAccountToken,
  sweepSubAgentSpawnHomes,
  syncAgentTokenBack,
  syncAgentTokenIn,
  syncProviderAccountTokenBack,
  syncProviderAccountTokenIn,
  writeSessionAccountMarker,
  writeSessionResidentRoute,
} from "./session-credentials.js";
import { createOAuthAccountRepush } from "./oauth-account-repush.js";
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
    [".claude/.credentials.json", async () => { await ensureSessionAccountCredentials(root, "own", "claude", "acct"); }],
    [".local/share/opencode/shipit-data/.shipit-openai-account.json", () => { restoreOpenCodeAccount(own, () => root); }],
  ])("does not wait on %s when it is not a regular file", async (name, run) => {
    fs.mkdirSync(path.dirname(path.join(own, name)), { recursive: true });
    expect(await msWithFifoAt(path.join(own, name), run)).toBeLessThan(FIFO_WAIT_MS);
  });

  it("releases only spawn homes that are the session's own", async () => {
    fs.symlinkSync("..", path.join(own, "sub-agent-homes"));
    sweepSubAgentSpawnHomes(root, "own");
    expect(fs.existsSync(own)).toBe(true);
    await provisionSubAgentSpawnHome(root, "own", "other", "claude", "acct");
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

    const failReadOf = (matches: (file: string) => boolean): void => {
      const read = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
      const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (typeof file === "string" && file.includes("/") && fs.existsSync(file) && matches(file)) {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return read(file, ...rest);
      }) as typeof fs.readFileSync);
      restoreRead = () => { spy.mockRestore(); };
    };
    let restoreRead = (): void => undefined;

    it.each([".claude/.credentials.json", ".shipit-spawn-home.json"])("of a rotated token when %s cannot be read", async (name) => {
      await provisionSubAgentSpawnHome(root, "own", "run", "claude", "acct");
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

    it.each([".claude", ".claude.json"])("of what only the orphan holds, when the session has no %s", (missing) => {
      const orphan = path.join(own, "provider-accounts", "claude", "acct");
      put(path.join(orphan, ".claude", "projects", "p", "c.jsonl"), "conversation");
      put(path.join(orphan, ".claude.json"), '{"orphan":true}');
      if (missing === ".claude") put(path.join(own, ".claude.json"), "{}");
      else fs.mkdirSync(path.join(own, ".claude"));
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readFileSync(path.join(own, ".claude", "projects", "p", "c.jsonl"), "utf8")).toBe("conversation");
      expect(fs.readFileSync(path.join(own, ".claude.json"), "utf8")).toBe('{"orphan":true}');
      expect(fs.existsSync(orphan)).toBe(false);
    });

    describe("of a conversation, and gives the session no token of another account", () => {
      const conversation = () => path.join(own, ".claude", "projects", "p", "c.jsonl");
      const token = () => path.join(own, ".claude", ".credentials.json");
      const orphan = () => path.join(own, "provider-accounts", "claude", "second");
      const quarantine = (source: string) => path.join(source, ".shipit-stranded-tokens");
      beforeEach(() => {
        put(path.join(orphan(), ".claude", "projects", "p", "c.jsonl"), "conversation");
        put(path.join(orphan(), ".claude", ".credentials.json"), creds("second", 9_000_000_000_000));
        put(path.join(orphan(), ".claude.json"), "{}");
        put(path.join(own, ".claude.json"), "{}");
      });
      const expectSecondSetAside = (source: string): void => {
        const kept = fs.readdirSync(quarantine(source));
        expect(kept).toHaveLength(1);
        expect(fs.readFileSync(path.join(quarantine(source), kept[0]), "utf8")).toContain("token-second");
        expect(fs.existsSync(orphan())).toBe(false);
        expect(fs.readFileSync(conversation(), "utf8")).toBe("conversation");
      };

      it.each([false, true])("(token refresh first: %s)", (refreshed) => {
        if (refreshed) repushProviderAccountToken(root, "own", "claude", "acct");
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(token(), "utf8")).toContain("token-source");
        expectSecondSetAside(accountRoot());
      });

      it("and keeps an orphan that is a link, with what it leads to", () => {
        const profile = path.join(orphan(), "profile");
        fs.renameSync(path.join(orphan(), ".claude"), profile);
        fs.symlinkSync(profile, path.join(orphan(), ".claude"));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(token(), "utf8")).toContain("token-source");
        expect(fs.readFileSync(path.join(profile, "projects", "p", "c.jsonl"), "utf8")).toBe("conversation");
      });

      it.each([".claude", path.join(".claude", "projects")])("and keeps what a linked %s leads to, however often it repairs", (linked) => {
        const target = path.join(orphan(), "profile");
        fs.renameSync(path.join(orphan(), linked), target);
        fs.symlinkSync(target, path.join(orphan(), linked));
        const kept = path.join(target, linked === ".claude" ? "projects/p/c.jsonl" : "p/c.jsonl");
        put(path.join(own, "provider-accounts", "claude", "third", ".claude", "projects", "p", "d.jsonl"), "third");
        for (let i = 0; i < 3; i++) syncAgentTokenIn(root, "own", "claude");
        expect(fs.readFileSync(kept, "utf8")).toBe("conversation");
        expect(fs.readFileSync(path.join(own, ".claude", "projects", "p", "d.jsonl"), "utf8")).toBe("third");
        expect(fs.existsSync(token())).toBe(false);
      });

      it("and keeps what a linked account directory leads to", () => {
        const nested = path.join(orphan(), "nested");
        put(path.join(nested, ".claude", "projects", "p", "n.jsonl"), "nested");
        fs.symlinkSync(nested, path.join(own, "provider-accounts", "claude", "linked"));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(path.join(nested, ".claude", "projects", "p", "n.jsonl"), "utf8")).toBe("nested");
      });

      it("when a token's link starts to lead somewhere, and the orphan stays", () => {
        const linked = path.join(orphan(), ".claude", ".credentials.json");
        fs.renameSync(linked, path.join(orphan(), ".claude", "projects", "p", "backup.json"));
        fs.symlinkSync(path.join(own, ".claude", "projects", "p", "backup.json"), linked);
        fs.symlinkSync("/nowhere", path.join(orphan(), ".claude", "projects", "p", "linked"));
        for (let i = 0; i < 2; i++) syncAgentTokenIn(root, "own", "claude");
        expect(fs.existsSync(token())).toBe(false);
      });

      it("and restores settings from a leaked link when the orphan stays", () => {
        fs.symlinkSync("/nowhere", path.join(orphan(), ".claude", "projects", "p", "linked"));
        put(path.join(orphan(), ".claude.json"), '{"own":true}');
        put(path.join(accountRoot(), ".claude.json"), "{}");
        fs.rmSync(path.join(own, ".claude.json"));
        fs.symlinkSync("/credentials/provider-accounts/claude/second/.claude.json", path.join(own, ".claude.json"));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(path.join(own, ".claude.json"), "utf8")).toBe('{"own":true}');
      });

      it("and does not replace the session's settings from an orphan that stays", () => {
        fs.symlinkSync("/nowhere", path.join(orphan(), ".claude", "projects", "p", "linked"));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.existsSync(orphan())).toBe(true);
        put(path.join(own, ".claude.json"), '{"changed":true}');
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(path.join(own, ".claude.json"), "utf8")).toBe('{"changed":true}');
      });

      it("when a leaked link leads to an account that has none", () => {
        fs.mkdirSync(path.join(own, "provider-accounts", "claude", "acct", ".claude"), { recursive: true });
        fs.rmSync(path.join(accountRoot(), ".claude", ".credentials.json"));
        fs.symlinkSync("/credentials/provider-accounts/claude/acct/.claude", path.join(own, ".claude"));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.existsSync(token())).toBe(false);
        expectSecondSetAside(accountRoot());
      });

      it("with a token of each of many accounts", () => {
        const ids = Array.from({ length: 7 }, (_, i) => `many${i}`);
        for (const id of ids) put(path.join(own, "provider-accounts", "claude", id, ".claude", ".credentials.json"), creds(id, 1));
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        const texts = fs.readdirSync(quarantine(accountRoot())).map((name) => fs.readFileSync(path.join(quarantine(accountRoot()), name), "utf8"));
        for (const id of ids) expect(texts.some((text) => text.includes(`token-${id}`))).toBe(true);
      });

      it("when the merge completes a link to a token", () => {
        const linked = path.join(orphan(), ".claude", ".credentials.json");
        fs.renameSync(linked, path.join(orphan(), ".claude", "projects", "p", "backup.json"));
        fs.symlinkSync(path.join(own, ".claude", "projects", "p", "backup.json"), linked);
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(conversation(), "utf8")).toBe("conversation");
        expect(fs.readFileSync(token(), "utf8")).toContain("token-source");
      });

      it("when the selected source has none", () => {
        syncAgentTokenIn(root, "own", "claude");
        syncAgentTokenIn(root, "own", "claude");
        expect(fs.existsSync(token())).toBe(false);
        expectSecondSetAside(root);
      });

      it.each([1, 2])("when copy %i of a token fails once", (failing) => {
        const copy = fs.copyFileSync.bind(fs);
        let copies = 0;
        vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
          if (fs.readFileSync(from, "utf8").includes("token-")) {
            if (++copies === failing) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
          }
          copy(from, to, mode);
        });
        try { syncProviderAccountTokenIn(root, "own", "claude", "acct"); } catch { /* the turn goes on without it */ }
        expect(copies).toBeGreaterThanOrEqual(failing);
        syncProviderAccountTokenIn(root, "own", "claude", "acct");
        expect(fs.readFileSync(token(), "utf8")).toContain("token-source");
        expectSecondSetAside(accountRoot());
      });
    });

    it("delivers the token when a file is in the place of the accounts' directory", () => {
      put(path.join(own, "provider-accounts"), "a file");
      fs.mkdirSync(path.join(own, ".claude"));
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readFileSync(path.join(own, ".claude", ".credentials.json"), "utf8")).toContain("token-source");
    });

    it("of a token without a recorded account, when it cannot be read", async () => {
      const token = path.join(own, ".claude", ".credentials.json");
      put(token, creds("rotated", 8_000_000_000_000));
      failOpenOf(".claude/.credentials.json");
      await expect(ensureSessionAccountCredentials(root, "own", "claude", "acct")).rejects.toThrow("EIO");
      vi.mocked(fs.openSync).mockRestore();
      expect(fs.readFileSync(token, "utf8")).toContain("token-rotated");
    });

    it("recovers nothing into a session that holds none of the agent's files", () => {
      const conversation = path.join(own, "provider-accounts", "claude", "acct", ".claude", "projects", "p", "c.jsonl");
      put(conversation, "conversation");
      syncProviderAccountTokenIn(root, "own", "claude", "acct");
      expect(fs.readFileSync(conversation, "utf8")).toBe("conversation");
    });

    describe("of a rotated token when the account record cannot be read", () => {
      const token = () => path.join(own, ".claude", ".credentials.json");
      const holdAccount = (session: string): void => {
        put(path.join(perSessionCredentialsDir(root, session), ".claude", ".credentials.json"), creds("old", 1));
        writeSessionAccountMarker(root, session, "claude", "acct");
      };
      beforeEach(() => {
        writeSessionAccountMarker(root, "own", "claude", "acct");
        writeSessionAccountMarker(root, "own", "codex", "codex-acct");
        put(token(), creds("rotated", 8_000_000_000_000));
        put(path.join(root, ".claude", ".credentials.json"), creds("flat", 1_000_000_000_000));
        holdAccount("healthy");
        failOpenOf("own/.shipit-provider-accounts.json");
      });
      afterEach(() => {
        vi.mocked(fs.openSync).mockRestore();
        expect(fs.readFileSync(token(), "utf8")).toContain("token-rotated");
        expect(readSessionAccountMarker(root, "own")).toEqual({ claude: "acct", codex: "codex-acct" });
        expect(fs.readFileSync(path.join(root, ".claude", ".credentials.json"), "utf8")).toContain("token-flat");
      });

      it.each<[string, () => void]>([
        ["publishing to the account", () => { syncProviderAccountTokenBack(root, "own", "claude", "other", { sessionOwnRoute: true }); }],
        ["publishing to the flat root", () => { syncAgentTokenBack(root, "own", "claude"); }],
        ["recording an account", () => { writeSessionAccountMarker(root, "own", "claude", "other"); }],
      ])("%s", (_when, run) => {
        expect(run).toThrow("EIO");
      });

      it("preparing a turn", async () => {
        await expect(ensureSessionAccountCredentials(root, "own", "claude", "acct")).rejects.toThrow("EIO");
      });

      it("pushing a refreshed token", () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        createOAuthAccountRepush({
          credentialsDir: root,
          listSessions: () => ["own", "healthy"].map((id) => ({ id, agentId: "claude" as const, agentPinned: true })),
          hasLiveAgent: () => false,
        }, "test")("claude", "acct");
        expect(fs.readFileSync(path.join(perSessionCredentialsDir(root, "healthy"), ".claude", ".credentials.json"), "utf8"))
          .toContain("token-source");
      });
    });

    it("records the new account when the record cannot be read again after a switch", async () => {
      await ensureSessionAccountCredentials(root, "own", "claude", "acct");
      put(path.join(root, "provider-accounts", "claude", "second", ".claude", ".credentials.json"), creds("second", 9_000_000_000_000));
      const open = fs.openSync.bind(fs) as (...args: unknown[]) => number;
      const holdsSecond = () => fs.readFileSync(path.join(own, ".claude", ".credentials.json"), "utf8").includes("token-second");
      let checking = false;
      const spy = vi.spyOn(fs, "openSync").mockImplementation(((...args: unknown[]) => {
        if (!checking && String(args[0]).endsWith(".shipit-provider-accounts.json")) {
          checking = true;
          const replaced = holdsSecond();
          checking = false;
          if (replaced) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return open(...args);
      }) as typeof fs.openSync);
      await ensureSessionAccountCredentials(root, "own", "claude", "second");
      spy.mockRestore();
      expect(holdsSecond()).toBe(true);
      expect(readSessionAccountMarker(root, "own").claude).toBe("second");
    });

    it("of a rotated token when the account's own token cannot be read", async () => {
      await provisionSubAgentSpawnHome(root, "own", "run", "claude", "acct");
      const token = path.join(own, "sub-agent-homes", "run", ".claude", ".credentials.json");
      fs.writeFileSync(token, creds("rotated", 8_000_000_000_000));
      failReadOf((file) => file.startsWith(accountRoot()));
      sweepSubAgentSpawnHomes(root, "own");
      restoreRead();
      expect(fs.readFileSync(token, "utf8")).toContain("token-rotated");
    });

    it.each([1, 2])("of a rotated token when reading it fails from read %i on", async (failing) => {
      await provisionSubAgentSpawnHome(root, "own", "run", "claude", "acct");
      const token = path.join(own, "sub-agent-homes", "run", ".claude", ".credentials.json");
      fs.writeFileSync(token, creds("rotated", 8_000_000_000_000));
      const { ino } = fs.statSync(token);
      let reads = 0;
      failReadOf((file) => fs.statSync(file).ino === ino && ++reads >= failing);
      sweepSubAgentSpawnHomes(root, "own");
      restoreRead();
      const copies = [token, path.join(accountRoot(), ".claude", ".credentials.json")];
      expect(copies.filter((file) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("token-rotated"))).toHaveLength(1);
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
