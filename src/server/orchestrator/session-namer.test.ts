import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

describe("buildSessionNamePrompt", () => {
  it("carries the message and leaves no unfilled token behind", async () => {
    const { buildSessionNamePrompt } = await import("./session-namer.js");
    const prompt = buildSessionNamePrompt("Add a login page");

    expect(prompt).toContain("Add a login page");
    expect(prompt).not.toContain("{{");
  });

  it("truncates the message at 200 characters", async () => {
    const { buildSessionNamePrompt } = await import("./session-namer.js");
    const prompt = buildSessionNamePrompt("z".repeat(250));

    expect(prompt).toContain("z".repeat(200));
    expect(prompt).not.toContain("z".repeat(201));
  });
});

describe("parseSessionName", () => {
  it("returns null for a brace run that matches the shape but is not JSON", async () => {
    const { parseSessionName } = await import("./session-namer.js");

    expect(parseSessionName('{"slug": "a", "title": "b",,}')).toBeNull();
  });

  it("accepts a correct answer whose keys arrive in the other order", async () => {
    const { parseSessionName } = await import("./session-namer.js");

    expect(parseSessionName('{"title": "Add Login", "slug": "add-login"}'))
      .toEqual({ slug: "add-login", title: "Add Login" });
  });
});

describe("generateSessionName", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("node:child_process");
  });

  it("invokes the local Claude CLI and parses the output", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          file: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          expect(file).toBe("claude");
          expect(args).toContain("-p");
          expect(args).toContain("--output-format");
          expect(args).toContain("json");
          expect(args).toContain("--no-session-persistence");
          setImmediate(() => {
            cb(null, '{"slug": "add-login", "title": "Add Login Page"}\n', "");
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("Add a login page", { harnessId: "claude" });
    expect(result.name).toEqual({ slug: "add-login", title: "Add Login Page" });
  });

  it("gives ChatGPT naming an access-only home instead of the canonical Codex home", async () => {
    const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "oc-naming-source-"));
    fs.mkdirSync(path.join(source, ".codex"));
    const access_token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "external-a" } })).toString("base64url")}.test`;
    fs.writeFileSync(path.join(source, ".codex/auth.json"), JSON.stringify({ tokens: { access_token, refresh_token: "source-refresh-only" } }));
    let home: string | undefined;
    vi.doMock("node:child_process", () => ({
      execFile: (_file: string, args: string[], opts: { env: Record<string, string> }, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
        home = opts.env.HOME;
        expect(home).not.toBe(source);
        expect(fs.existsSync(path.join(home, ".codex/auth.json"))).toBe(false);
        expect(fs.readFileSync(path.join(opts.env.XDG_DATA_HOME, "opencode/auth.json"), "utf8")).not.toContain("source-refresh-only");
        expect(args).toContain("openai/gpt-5.5");
        setImmediate(() => cb(null, JSON.stringify({ type: "text", part: { type: "text", text: '{"slug":"account-test","title":"Account Test"}' } }), ""));
        return { on: () => {}, stdin: { end: () => {} } };
      },
    }));
    try {
      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("test", { harnessId: "opencode", model: "gpt-5.5", credentialRoot: source, serviceRouting: { serviceId: "openai", serviceName: "OpenAI", billingMode: "sub", style: "openai-responses", baseUrl: "https://api.openai.com/v1", credentialTarget: { kind: "openai-chatgpt", accountId: "account-a" } } });
      expect(result.name).toEqual({ slug: "account-test", title: "Account Test" });
      expect(home && fs.existsSync(home)).toBe(false);
    } finally { fs.rmSync(source, { recursive: true, force: true }); }
  });

  it("names on OpenCode 2's ChatGPT route by importing an access-only credential first", async () => {
    const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-naming-source-"));
    fs.mkdirSync(path.join(source, ".codex"));
    const access_token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "external-a" } })).toString("base64url")}.test`;
    fs.writeFileSync(path.join(source, ".codex/auth.json"), JSON.stringify({ tokens: { access_token, refresh_token: "source-refresh-only" } }));
    const calls: { file: string; args: string[]; env: Record<string, string> }[] = [];
    // The host's own install report need not name opencode2.
    vi.stubEnv("SHIPIT_AGENTS_INSTALL_REPORT", path.join(source, "no-report.json"));
    vi.doMock("node:child_process", () => ({
      execFile: (file: string, args: string[], opts: { env: Record<string, string> }, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
        calls.push({ file, args, env: opts.env });
        if (args[1] === "import") expect(fs.readFileSync(args[2], "utf8")).not.toContain("source-refresh-only");
        const out = args[0] === "run" ? JSON.stringify({ type: "text", part: { type: "text", text: '{"slug":"v2-test","title":"V2 Test"}' } }) : "ok";
        setImmediate(() => cb(null, out, ""));
        return { on: () => {}, stdin: { end: () => {} } };
      },
    }));
    try {
      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("test", { harnessId: "opencode2", model: "gpt-6-luna", credentialRoot: source, serviceRouting: { serviceId: "openai", serviceName: "OpenAI", billingMode: "sub", style: "openai-responses", baseUrl: "https://api.openai.com/v1", credentialTarget: { kind: "openai-chatgpt", accountId: "account-a" } } });
      expect(result.name).toEqual({ slug: "v2-test", title: "V2 Test" });
      expect(calls.map((c) => [c.file, ...c.args.slice(0, 2)])).toEqual([
        ["opencode2", "auth", "import"],
        ["opencode2", "auth", "switch"],
        ["opencode2", "run", "--standalone"],
      ]);
      expect(calls[2].args).toContain("openai/gpt-6-luna");
      const root = path.dirname(calls[2].env.XDG_DATA_HOME);
      expect(calls.every((c) => c.env.XDG_DATA_HOME.startsWith(root) && c.env.OPENCODE_CONFIG_DIR.startsWith(root))).toBe(true);
      expect(fs.existsSync(root)).toBe(false);
      expect(fs.existsSync(path.join(source, ".local/share/opencode"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("never relays an OpenCode 2 auth command's output, which can echo the token", async () => {
    const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-naming-quiet-"));
    fs.mkdirSync(path.join(source, ".codex"));
    const access_token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "external-a" } })).toString("base64url")}.test`;
    fs.writeFileSync(path.join(source, ".codex/auth.json"), JSON.stringify({ tokens: { access_token } }));
    vi.stubEnv("SHIPIT_AGENTS_INSTALL_REPORT", path.join(source, "no-report.json"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("node:child_process", () => ({
      execFile: (_file: string, _args: string[], _opts: unknown, cb: (err: (Error & { code?: number }) | null, stdout: string, stderr: string) => void) => {
        setImmediate(() => cb(Object.assign(new Error(`Command failed\n${access_token}`), { code: 1 }), "", `bad credential ${access_token}`));
        return { on: () => {}, stdin: { end: () => {} } };
      },
    }));
    try {
      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("test", { harnessId: "opencode2", model: "gpt-6-luna", credentialRoot: source, serviceRouting: { serviceId: "openai", serviceName: "OpenAI", billingMode: "sub", style: "openai-responses", baseUrl: "https://api.openai.com/v1", credentialTarget: { kind: "openai-chatgpt", accountId: "account-a" } } });
      expect(result.name).toBeNull();
      expect(JSON.stringify(result)).not.toContain(access_token);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(access_token);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("runs the CLI with HOME at the account credential root when given one", async () => {
    let seenEnv: Record<string, string> = {};
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenEnv = opts.env ?? {};
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));
    // Local mode has no private copy and keeps its environment as it was.
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/root/.claude-local");

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", {
      harnessId: "claude",
      credentialRoot: "/credentials/provider-accounts/claude/acct_work",
    });
    vi.unstubAllEnvs();

    expect(seenEnv.HOME).toBe("/credentials/provider-accounts/claude/acct_work");
    expect(seenEnv.CLAUDE_CONFIG_DIR).toBe("/root/.claude-local");
  });

  it("runs Claude naming in the credential copy it is given, never in the account root", async () => {
    let seenEnv: Record<string, string> = {};
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenEnv = opts.env ?? {};
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/credentials/provider-accounts/claude/acct_work/.claude");
    const settledAfterRun: boolean[] = [];

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", {
      harnessId: "claude",
      credentialRoot: "/credentials/provider-accounts/claude/acct_work",
      inCredentialCopy: async (run) => {
        const value = await run("/tmp/private-copy");
        settledAfterRun.push(seenEnv.HOME === "/tmp/private-copy");
        return value;
      },
    });
    vi.unstubAllEnvs();

    expect(result.name).toEqual({ slug: "s", title: "T" });
    expect(seenEnv.HOME).toBe("/tmp/private-copy");
    expect(seenEnv.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(settledAfterRun).toEqual([true]);
  });

  it("reports a credential copy that cannot be made as the naming failure, without a spawn", async () => {
    const execFile = vi.fn();
    vi.doMock("node:child_process", () => ({ execFile }));

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", {
      harnessId: "claude",
      credentialRoot: "/credentials/provider-accounts/claude/acct_work",
      inCredentialCopy: () => Promise.reject(new Error("The Claude account's credentials could not be copied (ENOENT).")),
    });

    expect(result.name).toBeNull();
    expect(result.failure).toBe("The Claude account's credentials could not be copied (ENOENT).");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("falls back to the singleton root when no account root is given", async () => {
    let seenHome: string | undefined;
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenHome = opts.env?.HOME;
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", { harnessId: "claude" });

    expect(seenHome).toBe(process.env.HOME ?? "/root");
  });

  it("invokes the local Codex CLI when the session uses Codex", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          file: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          expect(file).toBe("codex");
          expect(args[0]).toBe("exec");
          expect(args).toContain("--skip-git-repo-check");
          expect(args).toContain("--json");
          expect(args).toContain("--ephemeral");
          expect(args[args.length - 1]).toContain("Add a login page");
          setImmediate(() => {
            cb(null, '{"slug": "add-login", "title": "Add Login Page"}\n', "");
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("Add a login page", { harnessId: "codex" });
    expect(result.name).toEqual({ slug: "add-login", title: "Add Login Page" });
  });

  it("returns null when the CLI exits with an error", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          setImmediate(() => {
            cb(new Error("claude: command failed"), "", "auth error");
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hello", { harnessId: "claude" });
    expect(result.name).toBeNull();
  });

  it("returns null when CLI output has no JSON", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          setImmediate(() => {
            cb(null, "I don't know what you want\n", "");
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hello", { harnessId: "claude" });
    expect(result.name).toBeNull();
  });

  it("trims slug to lowercase alphanumerics + hyphens, max 40 chars", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          setImmediate(() => {
            cb(
              null,
              '{"slug": "Add Login!!! With Special@Chars-And-A-Very-Long-Name-That-Exceeds-Forty-Characters", "title": "Login"}\n',
              "",
            );
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("x", { harnessId: "claude" });
    expect(result.name?.slug.length).toBeLessThanOrEqual(40);
    expect(result.name?.slug).toMatch(/^[a-z0-9-]+$/);
  });

  it("initializes a cold Codex config root before spawning the naming CLI", async () => {
    const order: string[] = [];
    vi.doMock("./agents/codex/home-init.js", () => ({
      ensureCodexHomeInitialized: (home: string) => {
        order.push(`gate:${home}`);
        return Promise.resolve();
      },
    }));
    vi.doMock("node:child_process", () => ({
      execFile: (
        file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        order.push(`spawn:${file}`);
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", {
      harnessId: "codex",
      credentialRoot: "/credentials/provider-accounts/codex/acct_work",
    });

    expect(order).toEqual([
      "gate:/credentials/provider-accounts/codex/acct_work/.codex",
      "spawn:codex",
    ]);
    vi.doUnmock("./agents/codex/home-init.js");
  });

  it("gives OpenCode naming a scratch XDG data root and leaves the home untouched", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");

    const savedHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "naming-home-"));
    process.env.HOME = home;

    let dataHome: string | undefined;
    let existedDuringSpawn = false;
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        dataHome = opts.env?.XDG_DATA_HOME;
        existedDuringSpawn = !!dataHome && fs.existsSync(dataHome);
        setImmediate(() => cb(null, "", ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", { harnessId: "opencode", model: "deepseek/x" });

    expect(dataHome).toBeTruthy();
    expect(existedDuringSpawn).toBe(true);
    expect(dataHome!.startsWith(home)).toBe(false);
    expect(fs.existsSync(path.join(home, ".local", "share", "opencode"))).toBe(false);
    expect(fs.existsSync(dataHome!)).toBe(false);

    fs.rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) Reflect.deleteProperty(process.env, "HOME");
    else process.env.HOME = savedHome;
  });

  it("initializes the process-global Codex root when naming resolves no account", async () => {
    const savedHome = process.env.HOME;
    process.env.HOME = "/workspace/.inner-shipit/agent-home";
    const order: string[] = [];
    vi.doMock("./agents/codex/home-init.js", () => ({
      ensureCodexHomeInitialized: (home: string) => {
        order.push(`gate:${home}`);
        return Promise.resolve();
      },
    }));
    vi.doMock("node:child_process", () => ({
      execFile: (
        file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        order.push(`spawn:${file}`);
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", { harnessId: "codex" });

    expect(order).toEqual([
      "gate:/workspace/.inner-shipit/agent-home/.codex",
      "spawn:codex",
    ]);
    vi.doUnmock("./agents/codex/home-init.js");
    if (savedHome === undefined) Reflect.deleteProperty(process.env, "HOME");
    else process.env.HOME = savedHome;
  });

  it("does not gate Claude naming on the Codex root", async () => {
    const gated: string[] = [];
    vi.doMock("./agents/codex/home-init.js", () => ({
      ensureCodexHomeInitialized: (home: string) => {
        gated.push(home);
        return Promise.resolve();
      },
    }));
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", {
      harnessId: "claude",
      credentialRoot: "/credentials/provider-accounts/claude/acct_work",
    });

    expect(gated).toEqual([]);
    vi.doUnmock("./agents/codex/home-init.js");
  });

  it("clamps title to 60 chars", async () => {
    vi.doMock("node:child_process", () => {
      return {
        execFile: (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          const longTitle = "A".repeat(120);
          setImmediate(() => {
            cb(null, `{"slug": "ok", "title": "${longTitle}"}\n`, "");
          });
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      };
    });

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("x", { harnessId: "claude" });
    expect(result.name?.title.length).toBeLessThanOrEqual(60);
  });
  it("skips naming for a harness this deployment did not install", async () => {
    let spawned = false;
    vi.doMock("../shared/installed-harnesses.js", () => ({
      isHarnessCliPresent: (id: string) => id !== "claude",
      readInstalledHarnesses: () => ["codex"],
    }));
    vi.doMock("node:child_process", () => ({
      execFile: () => {
        spawned = true;
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", { harnessId: "claude" });

    expect(result.name).toBeNull();
    expect(spawned).toBe(false);
    vi.doUnmock("../shared/installed-harnesses.js");
  });

  it("shapes the Claude spawn at the selected service and forwards the model", async () => {
    let seenArgs: string[] = [];
    let seenEnv: Record<string, string> = {};
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenArgs = args;
        seenEnv = opts.env ?? {};
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", {
      harnessId: "claude",
      model: "deepseek-flash",
      serviceRouting: {
        serviceId: "deepseek",
        serviceName: "DeepSeek",
        billingMode: "key",
        style: "anthropic-messages",
        baseUrl: "https://api.deepseek.com/anthropic",
        credentialSourceEnv: "DEEPSEEK_API_KEY",
        credentialTarget: { kind: "env", name: "ANTHROPIC_API_KEY" },
      },
      credentialSecret: "sk-deepseek",
    });

    expect(seenArgs).toContain("--model");
    expect(seenArgs).toContain("deepseek-flash");
    expect(seenEnv.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
    expect(seenEnv.ANTHROPIC_API_KEY).toBe("sk-deepseek");
  });

  it("names with the Haiku 4.5 row's vendor id, never Claude Code's `haiku` alias", async () => {
    let seenArgs: string[] = [];
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenArgs = args;
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", { harnessId: "claude", model: "haiku" });

    expect(seenArgs[seenArgs.indexOf("--model") + 1]).toBe("claude-haiku-4-5");
  });

  it("refuses to name when the selected service has no credential to deliver", async () => {
    let spawned = false;
    vi.doMock("node:child_process", () => ({
      execFile: () => {
        spawned = true;
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", {
      harnessId: "claude",
      serviceRouting: {
        serviceId: "deepseek",
        serviceName: "DeepSeek",
        billingMode: "key",
        style: "anthropic-messages",
        baseUrl: "https://api.deepseek.com/anthropic",
        credentialSourceEnv: "DEEPSEEK_API_KEY",
        credentialTarget: { kind: "env", name: "ANTHROPIC_API_KEY" },
      },
    });

    expect(spawned).toBe(false);
    expect(result.name).toBeNull();
    expect(result.failure).toContain("DeepSeek");
  });

  it("carries the JSON envelope's telemetry back to the caller", async () => {
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        setImmediate(() => cb(null, JSON.stringify({
          result: '{"slug": "s", "title": "T"}',
          total_cost_usd: 0.004,
          duration_ms: 2100,
          usage: {
            input_tokens: 900,
            output_tokens: 40,
            cache_read_input_tokens: 12,
            cache_creation_input_tokens: 3,
          },
        }), ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", { harnessId: "claude" });

    expect(result.name).toEqual({ slug: "s", title: "T" });
    expect(result.usage).toEqual({
      durationMs: 2100,
      costUsd: 0.004,
      inputTokens: 900,
      outputTokens: 40,
      cacheReadTokens: 12,
      cacheCreateTokens: 3,
    });
  });

  it("still names when the CLI returns bare text instead of the JSON envelope", async () => {
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        setImmediate(() => cb(null, '{"slug": "bare", "title": "Bare"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));

    const mod = await import("./session-namer.js");
    const result = await mod.generateSessionName("hi", { harnessId: "claude" });

    expect(result.name).toEqual({ slug: "bare", title: "Bare" });
  });

  describe("the reason for a failed run", () => {
    const mockFailure = (error: Partial<Error & { killed: boolean; code: number | string | null }>, stdout: string, stderr: string): string[] => {
      const seenArgs: string[] = [];
      vi.doMock("node:child_process", () => ({
        execFile: (
          _file: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          seenArgs.push(...args);
          setImmediate(() => cb(Object.assign(new Error("Command failed: the whole prompt"), error), stdout, stderr));
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      }));
      vi.doMock("./agents/codex/home-init.js", () => ({ ensureCodexHomeInitialized: () => Promise.resolve() }));
      return seenArgs;
    };

    afterEach(() => {
      vi.doUnmock("./agents/codex/home-init.js");
    });

    it.each([
      ["codex", '{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"You’ve hit your usage limit."}}', "You’ve hit your usage limit."],
      ["claude", '{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}', "Not logged in · Please run /login"],
      ["opencode", '{"type":"error","error":{"name":"APIError","data":{"message":"Bad key"}}}', "Bad key"],
      ["opencode2", '{"type":"error","error":{"type":"provider.auth","message":"Bad key","status":401}}', "Bad key"],
    ] as const)("%s: is read from stdout before stderr", async (harnessId, stdout, reason) => {
      mockFailure({ code: 1 }, stdout, "WARNING: unrelated advice");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId })).failure).toBe(reason);
    });

    it.each(["codex", "claude"] as const)("%s: falls back to stderr when stdout carries no reason", async (harnessId) => {
      mockFailure({ code: 1 }, "", "error loading config.toml");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId })).failure).toBe("error loading config.toml");
    });

    it("says the run timed out instead of quoting what the CLI printed before the kill", async () => {
      mockFailure({ killed: true, code: null }, '{"type":"turn.started"}', "WARNING: unrelated advice");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId: "codex" })).failure).toBe("codex timed out after 15s.");
    });

    it("codex: reports a failed turn even after an assistant message", async () => {
      mockFailure({ code: 1 }, [
        '{"type":"item.completed","item":{"type":"agent_message","text":"Looking"}}',
        '{"type":"turn.failed","error":{"message":"usage limit"}}',
      ].join("\n"), "WARNING: unrelated advice");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId: "codex" })).failure).toBe("usage limit");
    });

    it("reports a buffer overflow and not an item from the partial output", async () => {
      mockFailure(
        { killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded" },
        '{"type":"item.completed","item":{"type":"error","message":"config warning"}}',
        "",
      );
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId: "codex" })).failure).toBe("stdout maxBuffer length exceeded");
    });

    it("removes a credential that the provider echoes back", async () => {
      const apiKey = `sk-ant-api03-${"a".repeat(40)}`;
      mockFailure({ code: 1 }, JSON.stringify({ type: "result", is_error: true, result: `Refused ${apiKey} and plain-secret` }), "");
      const mod = await import("./session-namer.js");
      const { failure } = await mod.generateSessionName("hi", { harnessId: "claude", credentialSecret: "plain-secret" });
      expect(failure).toContain("Refused");
      expect(failure).not.toContain(apiKey);
      expect(failure).not.toContain("plain-secret");
    });

    it("codex: prefers stderr to a warning item when the turn never reported a failure", async () => {
      mockFailure({ code: 1 }, '{"type":"item.completed","item":{"type":"error","message":"Model metadata not found."}}', "Service unavailable");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId: "codex" })).failure).toBe("Service unavailable");
    });

    it("removes a credential from stderr before it shortens the text", async () => {
      const secretPart = "a".repeat(40);
      mockFailure({ code: 1 }, "", `Refused sk-ant-api03-${secretPart} ${"x".repeat(155)}`);
      const mod = await import("./session-namer.js");
      const { failure } = await mod.generateSessionName("hi", { harnessId: "claude" });
      expect(failure).toContain("xxx");
      expect(failure).not.toContain("aaa");
    });

    it("survives an OpenCode error whose message is not text", async () => {
      mockFailure({ code: 1 }, '{"type":"error","error":{"message":{"detail":"unavailable"}}}', "stderr reason");
      const mod = await import("./session-namer.js");
      expect((await mod.generateSessionName("hi", { harnessId: "opencode" })).failure).toBe("stderr reason");
    });

    it("starts Codex without the account's connectors, plugins or approval prompts", async () => {
      const args = mockFailure({ code: 1 }, "", "x");
      const mod = await import("./session-namer.js");
      await mod.generateSessionName("hi", { harnessId: "codex" });
      expect(args.slice(4, 12)).toEqual([
        "--sandbox", "read-only",
        "-c", "features.apps=false",
        "-c", "features.plugins=false",
        "-c", 'approval_policy="never"',
      ]);
    });
  });

  // Fixtures follow codex-cli 0.146.0 output captured with a local Responses recorder.
  describe("codex exec --json telemetry", () => {
    const mockCodex = (stdout: string): void => {
      vi.doMock("node:child_process", () => ({
        execFile: (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          setImmediate(() => cb(null, stdout, ""));
          return { on: () => {}, stdin: { end: () => {} } } as unknown;
        },
      }));
    };

    it("parses the agent message and the turn's usage from the JSONL stream", async () => {
      mockCodex([
        '{"type":"thread.started","thread_id":"019fe844"}',
        '{"type":"turn.started"}',
        '{"type":"item.completed","item":{"id":"item_1","type":"agent_message",'
        + '"text":"{\\"slug\\": \\"add-login\\", \\"title\\": \\"Add Login Page\\"}"}}',
        '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,'
        + '"cache_write_input_tokens":5,"output_tokens":42,"reasoning_output_tokens":7}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("Add a login page", { harnessId: "codex" });

      expect(result.name).toEqual({ slug: "add-login", title: "Add Login Page" });
      expect(result.usage).toEqual({
        durationMs: expect.any(Number),
        inputTokens: 195,
        outputTokens: 42,
        cacheReadTokens: 800,
        cacheCreateTokens: 5,
      });
      expect(result.usage?.costUsd).toBeUndefined();
    });

    it("still reports the usage when the title does not parse", async () => {
      mockCodex([
        '{"type":"item.completed","item":{"type":"agent_message","text":"Sorry, I cannot."}}',
        '{"type":"turn.completed","usage":{"input_tokens":300,"output_tokens":9}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toBeNull();
      expect(result.usage).toMatchObject({ inputTokens: 300, outputTokens: 9 });
    });

    it("treats an error item as the failure detail only when no message arrived", async () => {
      mockCodex([
        '{"type":"item.completed","item":{"type":"error","message":"stream disconnected"}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toBeNull();
      expect(result.failure).toBe("stream disconnected");
      expect(result.usage?.inputTokens).toBeUndefined();
      expect(result.usage?.costUsd).toBeUndefined();
    });

    it("reports a failed turn without its credential when the run exits cleanly", async () => {
      const apiKey = `sk-proj-${"a".repeat(40)}`;
      mockCodex([
        '{"type":"item.completed","item":{"type":"agent_message","text":"Looking"}}',
        JSON.stringify({ type: "turn.failed", error: { message: `Refused ${apiKey}` } }),
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const { failure } = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(failure).toContain("Refused");
      expect(failure).not.toContain(apiKey);
    });

    it("names normally when a non-fatal error item precedes a completed turn", async () => {
      mockCodex([
        '{"type":"item.completed","item":{"type":"error","message":"Model metadata not found."}}',
        '{"type":"item.completed","item":{"type":"agent_message",'
        + '"text":"{\\"slug\\": \\"ok\\", \\"title\\": \\"Ok\\"}"}}',
        '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toEqual({ slug: "ok", title: "Ok" });
      expect(result.failure).toBeUndefined();
    });

    it("treats a present-but-empty usage block as no telemetry, not as free", async () => {
      mockCodex([
        '{"type":"item.completed","item":{"type":"agent_message",'
        + '"text":"{\\"slug\\": \\"s\\", \\"title\\": \\"T\\"}"}}',
        '{"type":"turn.completed","usage":{}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toEqual({ slug: "s", title: "T" });
      expect(result.usage?.inputTokens).toBeUndefined();
      expect(result.usage?.outputTokens).toBeUndefined();
    });

    it("falls back to raw stdout when the stream carries no agent message", async () => {
      mockCodex([
        '{"type":"thread.started","thread_id":"x"}',
        '{"slug": "mixed", "title": "Mixed"}',
        '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
      ].join("\n"));

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toEqual({ slug: "mixed", title: "Mixed" });
      expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
    });

    it("reports no tokens and no cost when the stream carries no usage at all", async () => {
      mockCodex('{"type":"item.completed","item":{"type":"agent_message",'
        + '"text":"{\\"slug\\": \\"s\\", \\"title\\": \\"T\\"}"}}');

      const mod = await import("./session-namer.js");
      const result = await mod.generateSessionName("hi", { harnessId: "codex" });

      expect(result.name).toEqual({ slug: "s", title: "T" });
      expect(result.usage?.inputTokens).toBeUndefined();
      expect(result.usage?.outputTokens).toBeUndefined();
      expect(result.usage?.costUsd).toBeUndefined();
    });
  });

  it("drops the orchestrator's ambient credentials for an account-scoped run", async () => {
    let seenEnv: Record<string, string> = {};
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenEnv = opts.env ?? {};
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tok-ambient");

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", {
      harnessId: "claude",
      credentialRoot: "/credentials/provider-accounts/claude/acct_work",
    });

    expect(seenEnv.HOME).toBe("/credentials/provider-accounts/claude/acct_work");
    expect(seenEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seenEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("keeps the environment credential when no account root applies", async () => {
    let seenEnv: Record<string, string> = {};
    vi.doMock("node:child_process", () => ({
      execFile: (
        _file: string,
        _args: string[],
        opts: { env?: Record<string, string> },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        seenEnv = opts.env ?? {};
        setImmediate(() => cb(null, '{"slug": "s", "title": "T"}\n', ""));
        return { on: () => {}, stdin: { end: () => {} } } as unknown;
      },
    }));
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");

    const mod = await import("./session-namer.js");
    await mod.generateSessionName("hi", { harnessId: "claude" });

    expect(seenEnv.ANTHROPIC_API_KEY).toBe("sk-ambient");
    vi.unstubAllEnvs();
  });
});
