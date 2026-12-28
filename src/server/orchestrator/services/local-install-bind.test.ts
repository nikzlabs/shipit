import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const LIB_SH = fileURLToPath(
  new URL("../../../../deployment/local/lib.sh", import.meta.url),
);
const SETUP_SH = fileURLToPath(
  new URL("../../../../deployment/local/setup.sh", import.meta.url),
);
const TAILSCALE_SH = fileURLToPath(
  new URL("../../../../deployment/local/tailscale.sh", import.meta.url),
);
const COMPOSE_YML = fileURLToPath(
  new URL("../../../../docker/local/prod/compose.yml", import.meta.url),
);
const UPDATE_SH = fileURLToPath(
  new URL("../../../../deployment/local/update.sh", import.meta.url),
);

const tsScript = (ip: string): string => `#!/bin/sh\ncase "$1" in ip) echo "${ip}" ;; esac\n`;

function writeExecutable(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

const git = (args: string[], cwd: string): string =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
    },
  }).toString();

describe("deployment/local/lib.sh — tailnet bind resolution (docs/254)", () => {
  let root: string;
  let home: string;
  let binDir: string;
  let envFile: string;
  let overlay: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-bind-"));
    home = path.join(root, "home");
    binDir = path.join(root, "bin");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    envFile = path.join(home, ".shipit.env");
    overlay = path.join(home, ".shipit-tailnet.compose.yml");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function stubTailscale(ip: string | null, opts: { stopped?: boolean } = {}): void {
    const script =
      ip === null
        ? "#!/bin/sh\nexit 1\n"
        : opts.stopped
          ? `#!/bin/sh\ncase "$1" in ip) echo "${ip}" ;; *) exit 1 ;; esac\n`
          : tsScript(ip);
    writeExecutable(path.join(binDir, "tailscale"), script);
  }

  function refresh(opts: { withTailscale: boolean; env?: NodeJS.ProcessEnv }): { args: string; stderr: string } {
    const stderrFile = path.join(root, "stderr.txt");
    const pathEnv = opts.withTailscale
      ? `${binDir}:${process.env.PATH ?? ""}`
      : (process.env.PATH ?? "");
    const script = `
      set -euo pipefail
      SHIPIT_HOME=${JSON.stringify(home)}
      . ${JSON.stringify(LIB_SH)}
      shipit_load_env_file
      shipit_refresh_tailnet_bind
      shipit_compose_files
    `;
    const out = execFileSync("bash", ["-c", script], {
      env: { ...process.env, PATH: pathEnv, HOME: home, ...opts.env },
      stdio: ["pipe", "pipe", fs.openSync(stderrFile, "w")],
    }).toString();
    return { args: out, stderr: fs.readFileSync(stderrFile, "utf8") };
  }

  it("leaves a non-opted-in install completely alone, even with Tailscale running (req 3)", () => {
    stubTailscale("100.83.12.47");
    const { args } = refresh({ withTailscale: true });

    expect(fs.existsSync(overlay)).toBe(false);
    expect(args.trim().split("\n")).toEqual([
      "-f",
      path.join(home, "docker/local/prod/compose.yml"),
    ]);
  });

  it("adds a tailnet binding alongside loopback when opted in (req 4)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");

    const { args } = refresh({ withTailscale: true });

    expect(fs.existsSync(overlay)).toBe(true);
    const yml = fs.readFileSync(overlay, "utf8");
    expect(yml).toContain('"100.83.12.47:4123:4123"');
    expect(yml).not.toContain("127.0.0.1");
    const parts = args.trim().split("\n");
    expect(parts.filter((p) => p === "-f")).toHaveLength(2);
    expect(parts[parts.length - 1]).toBe(overlay);
  });

  it("still starts, on loopback only, when Tailscale is not installed (req 5)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");

    const { args, stderr } = refresh({ withTailscale: false });

    expect(fs.existsSync(overlay)).toBe(false);
    expect(args.trim().split("\n").filter((p) => p === "-f")).toHaveLength(1);
    expect(stderr).toContain("localhost only");
  });

  it("still starts, on loopback only, when Tailscale is installed but disconnected (req 5)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale(null);

    const { args, stderr } = refresh({ withTailscale: true });

    expect(fs.existsSync(overlay)).toBe(false);
    expect(args.trim().split("\n").filter((p) => p === "-f")).toHaveLength(1);
    expect(stderr).toContain("localhost only");
  });

  it("still starts, on loopback only, when Tailscale is stopped but still reports its last address (req 5)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");
    refresh({ withTailscale: true });
    stubTailscale("100.83.12.47", { stopped: true });

    const { args, stderr } = refresh({ withTailscale: true });

    expect(fs.existsSync(overlay)).toBe(false);
    expect(args.trim().split("\n").filter((p) => p === "-f")).toHaveLength(1);
    expect(stderr).toContain("localhost only");
  });

  it("re-derives a changed tailnet address instead of reusing the old one (req 6)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");
    refresh({ withTailscale: true });
    expect(fs.readFileSync(overlay, "utf8")).toContain("100.83.12.47");

    stubTailscale("100.99.1.2");
    refresh({ withTailscale: true });

    const yml = fs.readFileSync(overlay, "utf8");
    expect(yml).toContain('"100.99.1.2:4123:4123"');
    expect(yml).not.toContain("100.83.12.47");
  });

  it("finds the CLI inside the macOS app bundle, absent from PATH (req 4)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    const prefix = path.join(root, "prefix");
    writeExecutable(
      path.join(prefix, "Applications", "Tailscale.app", "Contents", "MacOS", "Tailscale"),
      tsScript("100.76.154.41"),
    );

    const { args } = refresh({ withTailscale: false, env: { SHIPIT_TAILSCALE_PREFIX: prefix } });

    expect(fs.existsSync(overlay)).toBe(true);
    expect(fs.readFileSync(overlay, "utf8")).toContain('"100.76.154.41:4123:4123"');
    expect(args.trim().split("\n").filter((p) => p === "-f")).toHaveLength(2);
  });

  it("honours SHIPIT_TAILSCALE_BIN for an install in a nonstandard place", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    const custom = path.join(root, "somewhere", "ts");
    writeExecutable(custom, tsScript("100.5.5.5"));
    stubTailscale("100.99.99.99");

    refresh({ withTailscale: true, env: { SHIPIT_TAILSCALE_BIN: custom } });

    expect(fs.readFileSync(overlay, "utf8")).toContain('"100.5.5.5:4123:4123"');
  });

  it("still starts when the overlay cannot be written at all (req 5)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");
    fs.chmodSync(home, 0o555);
    try {
      const { args, stderr } = refresh({ withTailscale: true });
      expect(args.trim().split("\n").filter((p) => p === "-f")).toHaveLength(1);
      expect(stderr).toContain("localhost only");
    } finally {
      fs.chmodSync(home, 0o755);
    }
  });

  it("warns rather than silently binding on when a stale overlay cannot be removed", () => {
    fs.writeFileSync(envFile, "");
    fs.writeFileSync(overlay, "services: {}\n");
    const dir = path.dirname(overlay);
    fs.chmodSync(dir, 0o555);
    try {
      const { stderr } = refresh({ withTailscale: false });
      expect(stderr).toContain("could not remove");
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it("survives a SHIPIT_HOME containing spaces", () => {
    const spaced = path.join(root, "My Home Dir");
    fs.mkdirSync(spaced, { recursive: true });
    fs.writeFileSync(path.join(spaced, ".shipit.env"), "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");

    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
         SHIPIT_HOME=${JSON.stringify(spaced)}
         . ${JSON.stringify(LIB_SH)}
         shipit_load_env_file
         shipit_refresh_tailnet_bind
         files=()
         while IFS= read -r a; do files+=("$a"); done < <(shipit_compose_files)
         printf '%s\\n' "\${#files[@]}"`,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: spaced } },
    ).toString();

    expect(out.trim()).toBe("4");
  });

  it("drops a stale overlay when the user opts back out", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    stubTailscale("100.83.12.47");
    refresh({ withTailscale: true });
    expect(fs.existsSync(overlay)).toBe(true);

    fs.writeFileSync(envFile, "");
    refresh({ withTailscale: true });

    expect(fs.existsSync(overlay)).toBe(false);
  });
});

describe("deployment/local/lib.sh — loopback only without the local block (docs/319-api-reach-through-host req 6)", () => {
  let root: string;
  let home: string;
  let binDir: string;
  let envFile: string;
  let overlay: string;
  let dockerLog: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-block-"));
    home = path.join(root, "home");
    binDir = path.join(root, "bin");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    envFile = path.join(home, ".shipit.env");
    overlay = path.join(home, ".shipit-tailnet.compose.yml");
    dockerLog = path.join(root, "docker.log");
    const tailscale = path.join(binDir, "tailscale");
    fs.writeFileSync(tailscale, tsScript("100.83.12.47"));
    fs.chmodSync(tailscale, 0o755);
    // Records each call with the bind address Compose would read; `run` is the probe.
    const docker = path.join(binDir, "docker");
    fs.writeFileSync(
      docker,
      '#!/bin/sh\necho "$* | bind=$SHIPIT_BIND_ADDR" >> "$DOCKER_LOG"\n[ "$1" = "run" ] && exit "$PROBE_EXIT"\nexit 0\n',
    );
    fs.chmodSync(docker, 0o755);
  });

  afterEach(() => {
    fs.chmodSync(home, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function start(
    probe: "pass" | "fail",
    snippet = `shipit_load_env_file
      shipit_apply_local_block
      shipit_refresh_tailnet_bind
      shipit_compose_files
      printf 'block=%s bind=%s\\n' "$SHIPIT_LOCAL_BLOCK" "\${SHIPIT_BIND_ADDR:-}"`,
  ): { stdout: string; stderr: string } {
    const stderrFile = path.join(root, "stderr.txt");
    const stdout = execFileSync(
      "bash",
      ["-c", `set -euo pipefail\nSHIPIT_HOME=${JSON.stringify(home)}\n. ${JSON.stringify(LIB_SH)}\n${snippet}`],
      {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: home,
          DOCKER_LOG: dockerLog,
          PROBE_EXIT: probe === "pass" ? "0" : "1",
        },
        stdio: ["pipe", "pipe", fs.openSync(stderrFile, "w")],
      },
    ).toString();
    return { stdout, stderr: fs.readFileSync(stderrFile, "utf8") };
  }

  function composeFiles(stdout: string): string[] {
    return stdout.trim().split("\n").filter((l) => !l.startsWith("block="));
  }

  it("probes with the sidecar image in a namespace of its own", () => {
    start("pass");
    expect(fs.readFileSync(dockerLog, "utf8")).toContain(
      "run --rm --network none --cap-add NET_ADMIN --entrypoint /usr/local/bin/probe-firewall.sh shipit-egress-sidecar:prod",
    );
  });

  it("uses the tailnet overlay and the configured bind address when the probe passes", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\nSHIPIT_BIND_ADDR=0.0.0.0\n");

    const { stdout, stderr } = start("pass");

    expect(composeFiles(stdout)).toEqual(["-f", path.join(home, "docker/local/prod/compose.yml"), "-f", overlay]);
    expect(stdout).toContain("block=active bind=0.0.0.0");
    expect(stderr).not.toContain("loopback only");
  });

  it("leaves the overlay out, even one it cannot delete, and binds loopback when the probe fails", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\nSHIPIT_BIND_ADDR=0.0.0.0\n");
    fs.writeFileSync(overlay, 'services:\n  shipit:\n    ports:\n      - "100.83.12.47:4123:4123"\n');
    fs.chmodSync(home, 0o555);

    const { stdout, stderr } = start("fail");

    expect(fs.existsSync(overlay)).toBe(true);
    expect(composeFiles(stdout)).toEqual(["-f", path.join(home, "docker/local/prod/compose.yml")]);
    expect(stdout).toContain("block=unavailable bind=127.0.0.1");
    expect(stderr).toContain("Starting ShipIt on loopback only");
    expect(stderr).toContain("cannot keep");
    expect(stderr).toContain("the tailnet binding");
    expect(stderr).toContain("SHIPIT_BIND_ADDR=0.0.0.0");
    expect(stderr).toContain("Rootless Docker");
    expect(stderr).not.toContain("keep using the tailnet binding");
  });

  it("removes a deletable overlay when the probe fails", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\n");
    fs.writeFileSync(overlay, "services: {}\n");

    start("fail");

    expect(fs.existsSync(overlay)).toBe(false);
  });

  it.each(["127.0.0.1", "127.0.0.2", "::1"])("keeps a loopback bind address (%s) when the probe fails", (addr) => {
    fs.writeFileSync(envFile, `SHIPIT_BIND_ADDR=${addr}\n`);

    const { stdout, stderr } = start("fail");

    expect(stdout).toContain(`block=unavailable bind=${addr}`);
    expect(stderr).not.toContain("SHIPIT_BIND_ADDR=");
  });

  it.each(["0.0.0.0", "192.168.1.20", "127.0.0.1.example", "::"])(
    "replaces a non-loopback bind address (%s) when the probe fails",
    (addr) => {
      fs.writeFileSync(envFile, `SHIPIT_BIND_ADDR=${addr}\n`);

      const { stdout } = start("fail");

      expect(stdout).toContain("block=unavailable bind=127.0.0.1");
    },
  );

  it("builds, then probes, then starts on loopback without the overlay (shipit_build_and_up)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\nSHIPIT_BIND_ADDR=0.0.0.0\n");

    const { stderr } = start("fail", "shipit_build_and_up");

    const calls = fs.readFileSync(dockerLog, "utf8").trim().split("\n");
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatch(/^compose -f \S+ build --pull /);
    // No registry has its base image, so this build must not pull (docs/128).
    expect(calls[1]).toMatch(/^compose -f \S+ build session-worker-docker( |$)/);
    expect(calls[2]).toMatch(/^run .*probe-firewall\.sh/);
    expect(calls[3]).toBe(
      `compose -f ${path.join(home, "docker/local/prod/compose.yml")} up -d --no-build --force-recreate shipit | bind=127.0.0.1`,
    );
    expect(fs.existsSync(overlay)).toBe(false);
    expect(stderr).toContain("Starting ShipIt on loopback only");
  });

  it("starts with the overlay and the configured bind address when the probe passes (shipit_build_and_up)", () => {
    fs.writeFileSync(envFile, "SHIPIT_TAILNET_BIND=1\nSHIPIT_BIND_ADDR=0.0.0.0\n");

    start("pass", "shipit_build_and_up");

    const calls = fs.readFileSync(dockerLog, "utf8").trim().split("\n");
    expect(calls[3]).toBe(
      `compose -f ${path.join(home, "docker/local/prod/compose.yml")} -f ${overlay} up -d --no-build --force-recreate shipit | bind=0.0.0.0`,
    );
  });
});

describe("deployment/local/tailscale.sh — recording the opt-in", () => {
  let root: string;
  let home: string;
  let envFile: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-tailscale-"));
    home = path.join(root, "home");
    fs.mkdirSync(home);
    envFile = path.join(home, ".shipit.env");
    writeExecutable(path.join(root, "bin", "tailscale"), tsScript("100.83.12.47"));
    writeExecutable(path.join(root, "bin", "docker"), "#!/bin/sh\nexit 0\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["creates the file", null, ["SHIPIT_TAILNET_BIND=1"]],
    ["appends to the file", "OTHER=kept\n", ["OTHER=kept", "SHIPIT_TAILNET_BIND=1"]],
    ["replaces an opt-out", "SHIPIT_TAILNET_BIND=0\nOTHER=kept\n", ["OTHER=kept", "SHIPIT_TAILNET_BIND=1"]],
  ])("%s, readable by its owner only", (_name, before, after) => {
    if (before !== null) {
      fs.writeFileSync(envFile, before);
      fs.chmodSync(envFile, 0o644);
    }
    const out = spawnSync("bash", ["-c", 'umask 022; exec bash "$0"', TAILSCALE_SH], {
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
        HOME: home,
        SHIPIT_HOME: home,
        SHIPIT_ENV_FILE: "",
        TAILNET_COMPOSE_FILE: "",
        SHIPIT_TAILSCALE_BIN: "",
      },
      encoding: "utf8",
    });
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(fs.readFileSync(envFile, "utf8").trim().split("\n").sort()).toEqual(after);
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
  });
});

describe("deployment/local/lib.sh — shipit_persist_env (docs/276 req 3)", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-persist-"));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  function run(snippet: string): string {
    return execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
         SHIPIT_HOME=${JSON.stringify(home)}
         . ${JSON.stringify(LIB_SH)}
         ${snippet}`,
      ],
      { env: { ...process.env, HOME: home }, encoding: "utf8" },
    );
  }

  it("writes the harness answer where every later build reads it", () => {
    run('shipit_persist_env SHIPIT_HARNESSES "codex"');
    const out = run('shipit_load_env_file; printf "%s" "$SHIPIT_HARNESSES"');
    expect(out).toBe("codex");
    expect(fs.readFileSync(path.join(home, ".shipit.env"), "utf8")).toContain("SHIPIT_HARNESSES=codex");
  });

  it("replaces an earlier answer instead of appending a second line", () => {
    run('shipit_persist_env SHIPIT_HARNESSES "codex"');
    run('shipit_persist_env SHIPIT_HARNESSES "claude,codex"');
    const lines = fs
      .readFileSync(path.join(home, ".shipit.env"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("SHIPIT_HARNESSES="));
    expect(lines).toEqual(["SHIPIT_HARNESSES=claude,codex"]);
  });

  it("leaves the other operator settings alone", () => {
    run("shipit_persist_env SESSION_EGRESS_ENFORCE 0");
    run('shipit_persist_env SHIPIT_HARNESSES "claude"');
    const body = fs.readFileSync(path.join(home, ".shipit.env"), "utf8");
    expect(body).toContain("SESSION_EGRESS_ENFORCE=0");
    expect(body).toContain("SHIPIT_HARNESSES=claude");
    expect(fs.statSync(path.join(home, ".shipit.env")).mode & 0o777).toBe(0o600);
  });
});

describe("deployment/local/lib.sh — shipit_sync_checkout untracked files (docs/254-local-bind-and-tailnet-access req 9)", () => {
  let root: string;
  let home: string;
  let bare: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-sync-"));
    bare = path.join(root, "origin.git");
    home = path.join(root, "home");
    fs.mkdirSync(bare, { recursive: true });
    git(["init", "--bare", "-b", "main", "."], bare);
    git(["clone", bare, home], root);
    fs.writeFileSync(path.join(home, "tracked.txt"), "v1\n");
    // The sync loads the synced checkout's lib.sh.
    fs.mkdirSync(path.join(home, "deployment/local"), { recursive: true });
    fs.copyFileSync(LIB_SH, path.join(home, "deployment/local/lib.sh"));
    git(["add", "-A"], home);
    git(["commit", "-m", "first"], home);
    git(["push", "-u", "origin", "main"], home);
    // Skip the stable-channel remote probe.
    fs.writeFileSync(path.join(home, ".release-channel"), "edge\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function sync(prelude = ""): { ok: boolean; stderr: string } {
    const stderrFile = path.join(root, "err.txt");
    const script = `
      set -uo pipefail
      ${prelude}
      SHIPIT_HOME=${JSON.stringify(home)}
      . ${JSON.stringify(LIB_SH)}
      shipit_sync_checkout
    `;
    try {
      execFileSync("bash", ["-c", script], {
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", fs.openSync(stderrFile, "w")],
      });
      return { ok: true, stderr: fs.readFileSync(stderrFile, "utf8") };
    } catch {
      return { ok: false, stderr: fs.readFileSync(stderrFile, "utf8") };
    }
  }

  it("syncs despite untracked operator files, which reset --hard never touches", () => {
    fs.writeFileSync(path.join(home, ".shipit.env"), "SESSION_EGRESS_ENFORCE=0\n");
    fs.writeFileSync(path.join(home, "some-other-untracked.txt"), "x\n");

    const { ok } = sync();

    expect(ok).toBe(true);
    expect(fs.existsSync(path.join(home, ".shipit.env"))).toBe(true);
  });

  it("puts stable on the latest final release, and refuses when there is none", () => {
    fs.writeFileSync(path.join(home, ".release-channel"), "stable\n");
    const seed = path.join(root, "seed");
    git(["clone", "-q", bare, seed], root);
    const release = (file: string, ...tags: string[]): string => {
      fs.writeFileSync(path.join(seed, "tracked.txt"), file);
      git(["commit", "-qam", file], seed);
      for (const tag of tags) git(["tag", tag], seed);
      git(["push", "-q", "origin", "HEAD:stable", "--tags"], seed);
      return git(["rev-parse", "HEAD"], seed);
    };
    const before = git(["rev-parse", "HEAD"], home);
    release("candidate", "v2.0.0-rc.1");
    const none = sync();
    expect(none.ok).toBe(false);
    expect(none.stderr).toContain("No final release tag");
    expect(git(["rev-parse", "HEAD"], home)).toBe(before);

    const released = release("released", "v1.10.0");
    release("merged, not published", "v1.9.0");
    git(["checkout", "-q", "-B", "main", "origin/main"], seed);
    git(["commit", "-q", "--allow-empty", "-m", "next"], seed);
    git(["tag", "v9.0.0"], seed);
    git(["push", "-q", "origin", "main", "--tags"], seed);
    expect(sync().ok).toBe(true);
    expect(git(["rev-parse", "HEAD"], home)).toBe(released);

    const unreachable = sync('git() { case " $* " in *" ls-remote "*) return 128 ;; esac; command git "$@"; }');
    expect(unreachable.ok).toBe(false);
    expect(unreachable.stderr).toContain("Could not ask origin");
    expect(git(["rev-parse", "HEAD"], home)).toBe(released);
  });

  it("still refuses when tracked files are modified, which reset --hard WOULD discard", () => {
    fs.writeFileSync(path.join(home, "tracked.txt"), "local edit\n");

    const { ok, stderr } = sync();

    expect(ok).toBe(false);
    expect(stderr).toContain("uncommitted changes to tracked files");
    expect(fs.readFileSync(path.join(home, "tracked.txt"), "utf8")).toBe("local edit\n");
  });
});

describe("docker/local/prod/compose.yml — default bind address (docs/254-local-bind-and-tailnet-access req 2)", () => {
  it("defaults to loopback, so a laptop on untrusted wifi exposes nothing", () => {
    const yml = fs.readFileSync(COMPOSE_YML, "utf8");
    const ports = yml
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- "${SHIPIT_BIND_ADDR'));

    expect(ports.length).toBeGreaterThan(0);
    for (const line of ports) {
      expect(line).toMatch(/\$\{SHIPIT_BIND_ADDR:-127\.0\.0\.1\}/);
    }
    expect(yml).not.toMatch(/^\s*- "\d+:\d+"\s*$/m);
  });
});

describe("deployment/local/update.sh — one run completes an update (planning#626)", () => {
  let root: string;
  let bare: string;
  let seed: string;
  let home: string;
  let mark: string;

  // Stands in for lib.sh: the real sync is covered above, and the build is what differs by version.
  const fakeLib = (version: string): string => `
shipit_sync_checkout() {
  echo sync >> "$MARK"
  git -C "$SHIPIT_HOME" fetch -q origin
  git -C "$SHIPIT_HOME" reset -q --hard origin/main
}
shipit_build_and_up() { echo "build ${version}" >> "$MARK"; }
`;

  const commitScripts = (version: string): void => {
    const dir = path.join(seed, "deployment/local");
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(UPDATE_SH, path.join(dir, "update.sh"));
    fs.writeFileSync(path.join(dir, "lib.sh"), fakeLib(version));
    git(["add", "-A"], seed);
    git(["commit", "-qm", version], seed);
    git(["push", "-q", "origin", "main"], seed);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-update-"));
    bare = path.join(root, "origin.git");
    seed = path.join(root, "seed");
    home = path.join(root, "home");
    mark = path.join(root, "mark");
    fs.mkdirSync(bare);
    git(["init", "-q", "--bare", "-b", "main", "."], bare);
    git(["clone", "-q", bare, seed], root);
    commitScripts("old");
    git(["clone", "-q", bare, home], root);
    commitScripts("new");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("builds with the scripts the sync brought in, and syncs once", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, MARK: mark };
    delete env.SHIPIT_HOME;
    delete env.SHIPIT_UPDATE_SYNCED;
    execFileSync("bash", [path.join(home, "deployment/local/update.sh")], { env, stdio: "pipe" });

    expect(fs.readFileSync(mark, "utf8")).toBe("sync\nbuild new\n");
  });
});

describe("deployment/local/setup.sh — a fresh install builds with the synced lib.sh (planning#628)", () => {
  const SOURCE_LIB = '. "$SHIPIT_HOME/deployment/local/lib.sh"';
  let root: string;
  let bare: string;
  let home: string;
  let bin: string;
  let mark: string;
  let dockerLog: string;

  const stub = (name: string, body: string): void => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}`);
    fs.chmodSync(path.join(bin, name), 0o755);
  };

  // The setup.sh that stable serves sources lib.sh only once, before its sync.
  const stableShape = (): string => {
    const src = fs.readFileSync(SETUP_SH, "utf8");
    const sync = src.indexOf("\nshipit_sync_checkout\n");
    expect(sync).toBeGreaterThan(0);
    const tail = src
      .slice(sync)
      .split("\n")
      .filter((line) => line !== SOURCE_LIB)
      .join("\n");
    const shaped = src.slice(0, sync) + tail;
    expect(shaped.split(SOURCE_LIB)).toHaveLength(2);
    const file = path.join(root, "stable-setup.sh");
    fs.writeFileSync(file, shaped);
    return file;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-setup-"));
    bare = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    home = path.join(root, "home");
    bin = path.join(root, "bin");
    mark = path.join(root, "mark");
    dockerLog = path.join(root, "docker.log");
    fs.mkdirSync(bare);
    fs.mkdirSync(bin);
    git(["init", "-q", "--bare", "-b", "main", "."], bare);
    git(["clone", "-q", bare, seed], root);

    // main carries the lib.sh under test; its build names a service stable's Compose file lacks.
    const libDir = path.join(seed, "deployment/local");
    fs.mkdirSync(libDir, { recursive: true });
    fs.copyFileSync(LIB_SH, path.join(libDir, "lib.sh"));
    git(["add", "-A"], seed);
    git(["commit", "-qm", "main"], seed);
    git(["push", "-q", "origin", "main"], seed);
    git(["checkout", "-qb", "stable"], seed);
    fs.writeFileSync(
      path.join(libDir, "lib.sh"),
      `shipit_persist_env() { echo "persist $1" >> "$MARK"; }\nshipit_build_and_up() { echo "build stable" >> "$MARK"; }\n`,
    );
    git(["add", "-A"], seed);
    git(["commit", "-qm", "stable"], seed);
    git(["tag", "v1.0.0"], seed);
    git(["push", "-q", "origin", "stable", "--tags"], seed);

    stub(
      "docker",
      `echo "$*" >> "$DOCKER_LOG"
case "$*" in
  "version --format"*) echo 1.51 ;;
  "compose version --short") echo 2.39.1 ;;
esac
`,
    );
    // Darwin skips the inotify step, which writes /etc/sysctl.d through sudo.
    stub("uname", "echo Darwin\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function install(script: string) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHIPIT_HOME: home,
      SHIPIT_REPO_URL: bare,
      SHIPIT_HARNESSES: "claude",
      MARK: mark,
      DOCKER_LOG: dockerLog,
    };
    delete env.SHIPIT_ENV_FILE;
    delete env.TAILNET_COMPOSE_FILE;
    delete env.SHIPIT_EGRESS;
    delete env.SHIPIT_DESCRIBE;
    delete env.SHIPIT_DRY_RUN;
    const r = spawnSync("bash", [script], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
    return { status: r.status, stderr: r.stderr, mark: read(mark), docker: read(dockerLog) };
  }

  for (const [name, script] of [
    ["stable's setup.sh", stableShape],
    ["main's setup.sh", () => SETUP_SH],
  ] as const) {
    it(`${name}: clones main, syncs to stable, and runs stable's lib.sh from then on`, () => {
      const r = install(script());

      expect(r.status, r.stderr).toBe(0);
      expect(git(["rev-parse", "HEAD"], home)).toBe(git(["rev-parse", "stable"], bare));
      expect(r.mark).toBe("persist SHIPIT_HARNESSES\nbuild stable\n");
      expect(r.docker).not.toMatch(/^compose .*\bbuild\b/m);
    });
  }

  it("shows Docker's own message when `docker compose version` fails, and installs nothing", () => {
    stub(
      "docker",
      `case "$*" in
  "compose version") echo "The command 'docker' could not be found in this WSL 2 distro."; exit 1 ;;
esac
`,
    );

    const r = install(SETUP_SH);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain("    The command 'docker' could not be found in this WSL 2 distro.");
    expect(fs.existsSync(home)).toBe(false);
  });
});
