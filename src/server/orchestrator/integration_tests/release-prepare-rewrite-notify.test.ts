import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { buildApp } from "../index.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import type { DatabaseManager } from "../../shared/database.js";
import { expectInvalidShipitConfig } from "../../shared/shipit-config-test-guard.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import { RepoStore } from "../repo-store.js";
import type { CredentialStore } from "../credential-store.js";
import { PLUGIN_SKILL_MARKER, PLUGIN_SKILL_MARKER_ID } from "../../shared/plugin-skill-marker.js";

let tmpDir: string;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: TestClient;
let latestClaude: FakeClaudeProcess | null = null;
let dbManager: DatabaseManager;
let credentialStore: CredentialStore;
let githubAuth: StubGitHubAuthManager;
const REPO_URL = "https://github.com/owner/repo";

beforeEach(async () => {
  dbManager = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync("/tmp/shipit-release-rewrite-test-");
  latestClaude = null;
  credentialStore = createTestCredentialStore(tmpDir);
  githubAuth = new StubGitHubAuthManager();
  await githubAuth.setToken("test-token");
  const repoStore = new RepoStore(dbManager);
  repoStore.add(REPO_URL);
  repoStore.setTrusted(REPO_URL, true);

  app = await buildApp({
    credentialStore,
    credentialsDir: path.join(tmpDir, "credentials"),
    workspaceDir: tmpDir,
    agentFactory: () => {
      const c = new FakeClaudeProcess();
      latestClaude = c;
      return c as never;
    },
    authManager: new StubAuthManager() as never,
    githubAuthManager: githubAuth as never,
    sessionManager: new SessionManager(dbManager),
    repoStore,
    chatHistoryManager: new ChatHistoryManager(dbManager),
    usageManager: new UsageManager(dbManager),
    serveStatic: false,
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  client = await TestClient.connect(port);
  await client.receive();
});

afterEach(async () => {
  app.releaseStatusPoller?.destroy();
  dbManager.close();
  client.close();
  await app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createSession(): Promise<{ sessionId: string; sessionDir: string }> {
  client.send({ type: "send_message", text: "hello" });
  const claude = await waitForClaude(() => latestClaude);
  claude.emit("event", { type: "system", subtype: "init", session_id: "test-session-1" });
  claude.finish("test-session-1");

  await client.drain({ quietMs: 500 });

  const sessionsDir = path.join(tmpDir, "sessions");
  const sessionId = fs.readdirSync(sessionsDir)[0];
  return { sessionId, sessionDir: path.join(sessionsDir, sessionId, "workspace") };
}

function setupRemoteWithStable(sessionDir: string): void {
  const env = { ...process.env, HOME: tmpDir };
  const bareDir = path.join(tmpDir, "bare-remote.git");
  fs.mkdirSync(bareDir, { recursive: true });
  execSync("git init --bare -b main", { cwd: bareDir, env });
  execSync(`git remote add origin ${bareDir}`, { cwd: sessionDir, env });

  fs.writeFileSync(
    path.join(sessionDir, "package.json"),
    JSON.stringify({ name: "app", version: "0.2.0" }, null, 2),
  );
  execSync("git add -A && git commit -m 'Add package.json'", { cwd: sessionDir, env });
  execSync("git push -u origin main", { cwd: sessionDir, env });
  execSync("git push origin main:stable", { cwd: sessionDir, env });
}

async function postPrepare(
  sessionId: string,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; body: { error?: string } }> {
  const res = await app.inject({
    method: "POST",
    url: `/api/sessions/${sessionId}/release/prepare`,
    payload: { bump: "patch", ...extra },
  });
  return { status: res.statusCode, body: res.json() };
}

describe("Integration: release prepare tells the container its tree was rewritten", () => {
  it("notifies even when prepare fails AFTER rewriting the worktree", async () => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);

    const runner = app.runnerRegistry.get(sessionId);
    expect(runner).toBeDefined();
    const rewrites: string[] = [];
    (runner as { notifyWorkspaceRewritten?: (label: string) => void }).notifyWorkspaceRewritten = (label) => {
      rewrites.push(label);
    };

    const res = await postPrepare(sessionId);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no changes/i);

    expect(rewrites).toEqual(["release-prepare"]);

    const head = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: sessionDir,
      env: { ...process.env, HOME: tmpDir },
    }).toString().trim();
    expect(head).toBe("release/0.2.1");
  });

  it("does NOT notify when prepare fails before touching the worktree", async () => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);

    const runner = app.runnerRegistry.get(sessionId);
    const rewrites: string[] = [];
    (runner as { notifyWorkspaceRewritten?: (label: string) => void }).notifyWorkspaceRewritten = (label) => {
      rewrites.push(label);
    };

    const res = await postPrepare(sessionId, { releaseBranch: "nonexistent" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/doesn't exist on the remote/);

    expect(rewrites).toEqual([]);
    const head = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: sessionDir,
      env: { ...process.env, HOME: tmpDir },
    }).toString().trim();
    expect(head).not.toBe("release/0.2.1");
  });
});

describe("Integration: the warning that a merge will not publish", () => {
  it.each([
    { trigger: "branches: [stable]", warning: undefined },
    { trigger: "tags: ['v*']", warning: expect.stringContaining("that this release ships has no `push` trigger") as string },
  ])("judges the workflow that the prepared release brings ($trigger)", async ({ trigger, warning }) => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);
    const workflow = path.join(sessionDir, ".github/workflows/release.yml");
    fs.writeFileSync(path.join(sessionDir, "package-lock.json"), JSON.stringify({ name: "app", version: "0.2.0" }));
    fs.mkdirSync(path.dirname(workflow), { recursive: true });
    fs.writeFileSync(workflow, `on:\n  push:\n    ${trigger}\njobs: {}\n`);
    execSync("git add -A && git commit -m 'Publish on merge' && git push origin main", {
      cwd: sessionDir, env: { ...process.env, HOME: tmpDir }, stdio: "pipe",
    });
    execSync(`git config url.${path.join(tmpDir, "bare-remote.git")}.insteadOf ${REPO_URL}`, { cwd: sessionDir });
    // A decoy that an unqualified `release/0.2.1` would find first.
    execSync("git tag release/0.2.1 main~1", { cwd: sessionDir, stdio: "pipe" });
    app.sessionManager.setRemoteUrl(sessionId, REPO_URL);

    const res = await postPrepare(sessionId, { from: "main" });
    expect(res.status, res.body.error).toBe(200);
    expect(res.body).toMatchObject({ kind: "pr-opened" });
    expect((res.body as { warning?: string }).warning).toEqual(warning);
  });

  it.each([
    { picks: 1, warning: expect.stringContaining("this release has no `.github/workflows/release.yml`") as string },
    { picks: 2, warning: undefined },
  ])("judges what the picks ship, not the workflow on main or stable ($picks picked)", async ({ picks, warning }) => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);
    const opts = { cwd: sessionDir, env: { ...process.env, HOME: tmpDir }, stdio: "pipe" as const };
    fs.writeFileSync(path.join(sessionDir, "package-lock.json"), JSON.stringify({ name: "app", version: "0.2.0" }));
    execSync("git add -A && git commit -m 'Add lockfile' && git push origin main main:stable", opts);
    fs.writeFileSync(path.join(sessionDir, "fix.txt"), "fix\n");
    execSync("git add -A && git commit -m 'Hotfix'", opts);
    fs.mkdirSync(path.join(sessionDir, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, ".github/workflows/release.yml"), "on:\n  push:\n    branches: [stable]\njobs: {}\n");
    execSync("git add -A && git commit -m 'Publish on merge' && git push origin main", opts);
    execSync(`git config url.${path.join(tmpDir, "bare-remote.git")}.insteadOf ${REPO_URL}`, opts);
    app.sessionManager.setRemoteUrl(sessionId, REPO_URL);

    const commits = execSync("git rev-parse HEAD~1 HEAD", opts).toString().trim().split("\n");
    const res = await postPrepare(sessionId, { pick: commits.slice(0, picks) });
    expect(res.status, res.body.error).toBe(200);
    expect((res.body as { warning?: string }).warning).toEqual(warning);
  });
});

describe("Integration: release prepare and package-lock.json", () => {
  it.each([
    { lockfile: "is absent", ships: ["package.json"] },
    { lockfile: "is an ignored leftover", ships: ["package.json"] },
    { lockfile: "comes with --from", ships: ["package-lock.json", "package.json"] },
  ])("opens the release PR when the file $lockfile", async ({ lockfile, ships }) => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);
    const opts = { cwd: sessionDir, env: { ...process.env, HOME: tmpDir }, stdio: "pipe" as const };
    const lock = JSON.stringify({ name: "app", version: "0.2.0" });
    if (lockfile === "is an ignored leftover") {
      fs.appendFileSync(path.join(sessionDir, ".gitignore"), "\npackage-lock.json\n");
      execSync("git add -A && git commit -m 'Ignore the npm lockfile' && git push origin main main:stable", opts);
      fs.writeFileSync(path.join(sessionDir, "package-lock.json"), lock);
    }
    if (lockfile === "comes with --from") fs.writeFileSync(path.join(sessionDir, "package-lock.json"), lock);
    fs.writeFileSync(path.join(sessionDir, "fix.txt"), "fix\n");
    execSync("git add -A && git commit -m 'Fix' && git push origin main", opts);
    execSync(`git config url.${path.join(tmpDir, "bare-remote.git")}.insteadOf ${REPO_URL}`, opts);
    app.sessionManager.setRemoteUrl(sessionId, REPO_URL);

    const res = await postPrepare(sessionId, { from: "main" });
    expect(res.status, res.body.error).toBe(200);
    expect(res.body).toMatchObject({ kind: "pr-opened" });
    const remote = { ...opts, cwd: path.join(tmpDir, "bare-remote.git") };
    expect(execSync("git show --name-only --format= release/0.2.1", remote).toString().trim().split("\n")).toEqual(ships);
    for (const file of ships) {
      expect(JSON.parse(execSync(`git show release/0.2.1:${file}`, remote).toString())).toMatchObject({ version: "0.2.1" });
    }
  });
});

describe("Integration: a release command with an invalid shipit.yaml", () => {
  it.each(["plan", "prepare"])("%s stops, and does not fall back to the default release settings", async (command) => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);
    expectInvalidShipitConfig(() => {
      fs.writeFileSync(
        path.join(sessionDir, "shipit.yaml"),
        "release:\n  branch: production\n  mechanism: release-branch\nagent:\n  install: [5]\n",
      );
    });

    const res = await app.inject({
      method: "POST", url: `/api/sessions/${sessionId}/release/${command}`, payload: { bump: "patch" },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(/shipit\.yaml is not valid.*agent\.install/);
  });
});

describe("Integration: release prepare and ShipIt's plugin-skill copies", () => {
  const COPY = "plugins--tools--probe-0123456789ab";

  // `stable` has `.claude/skills` as a symlink; the session's `main` has it as the real directory.
  function setupRemoteWhoseStableSymlinksTheSkillsRoot(sessionDir: string): void {
    const env = { ...process.env, HOME: tmpDir };
    const bareDir = path.join(tmpDir, "bare-remote.git");
    fs.mkdirSync(bareDir, { recursive: true });
    execSync("git init --bare -b main", { cwd: bareDir, env, stdio: "pipe" });
    execSync(`git remote add origin ${bareDir}`, { cwd: sessionDir, env, stdio: "pipe" });

    fs.writeFileSync(
      path.join(sessionDir, "package.json"),
      JSON.stringify({ name: "app", version: "0.2.0" }, null, 2),
    );
    fs.mkdirSync(path.join(sessionDir, ".agents/skills/real"), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, ".agents/skills/real/SKILL.md"), "# real\n");
    fs.mkdirSync(path.join(sessionDir, ".claude"), { recursive: true });
    fs.symlinkSync("../.agents/skills", path.join(sessionDir, ".claude/skills"));
    execSync("git add -A && git commit -m 'Skills in .agents'", { cwd: sessionDir, env, stdio: "pipe" });
    execSync("git push -u origin main && git push origin main:stable", { cwd: sessionDir, env, stdio: "pipe" });

    execSync("git rm -q .claude/skills && mkdir -p .claude && git mv .agents/skills .claude/skills", { cwd: sessionDir, env, stdio: "pipe" });
    fs.mkdirSync(path.join(sessionDir, ".agents"), { recursive: true });
    fs.symlinkSync("../.claude/skills", path.join(sessionDir, ".agents/skills"));
    execSync("git add -A && git commit -m 'Move the skills root to .claude' && git push origin main", { cwd: sessionDir, env, stdio: "pipe" });
  }

  it("with this machine's own git, whichever way it treats the copies, has the worker prepare them again before it answers", async () => {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWhoseStableSymlinksTheSkillsRoot(sessionDir);
    const copy = path.join(sessionDir, ".claude/skills", COPY);
    fs.mkdirSync(copy);
    fs.writeFileSync(
      path.join(copy, PLUGIN_SKILL_MARKER),
      JSON.stringify({ marker: PLUGIN_SKILL_MARKER_ID, source: "/checkout/skills/probe", name: COPY }),
    );
    fs.appendFileSync(path.join(sessionDir, ".git/info/exclude"), `/.claude/skills/${COPY}/\n`);
    const prepare = vi.fn(() => Promise.resolve());
    Object.assign(app.runnerRegistry.get(sessionId)!, { preparePlugins: prepare });

    const res = await postPrepare(sessionId);

    // Past the checkout, which git 2.39 refuses over the copy; the release itself has no content.
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no changes/i);
    const head = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: sessionDir,
      env: { ...process.env, HOME: tmpDir },
    }).toString().trim();
    expect(head).toBe("release/0.2.1");
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

describe("Integration: a proposed prerelease waits for the user (docs/322 req 9)", () => {
  async function startRcTurn(): Promise<{ sessionId: string; claude: FakeClaudeProcess }> {
    const { sessionId, sessionDir } = await createSession();
    setupRemoteWithStable(sessionDir);
    const before = latestClaude!;
    client.send({ type: "send_message", text: "cut an rc", sessionId });
    const claude = await waitForClaude(() => latestClaude, before);
    claude.initSession("test-session-1");
    app.sessionManager.setRemoteUrl(sessionId, REPO_URL);
    return { sessionId, claude };
  }

  async function prepare(sessionId: string): Promise<void> {
    const res = await postPrepare(sessionId, { prerelease: true });
    expect(res.status, res.body.error).toBe(200);
  }

  async function settle(sessionId: string, claude: FakeClaudeProcess): Promise<void> {
    claude.finish("test-session-1");
    await vi.waitFor(() => expect(app.runnerRegistry.get(sessionId)!.agentBusy).toBe(false), 5000);
  }

  /** A message of the user's that the agent reads inside the running turn. */
  async function steer(sessionId: string, claude: FakeClaudeProcess, text: string): Promise<void> {
    const runner = app.runnerRegistry.get(sessionId)!;
    const index = runner.steeredMessages.length;
    client.send({ type: "send_message", text, sessionId });
    await vi.waitFor(() => expect(runner.steeredMessages).toHaveLength(index + 1), 5000);
    claude.emit("event", {
      type: "user",
      isReplay: true,
      message: { content: [{ type: "text", text: runner.steeredMessages[index].assembledPrompt }] },
    });
    expect(runner.steeredMessages[index].delivered).toBe(true);
  }

  const waiting = (sessionId: string) => app.sessionManager.isAwaitingAnswer(sessionId);

  it("marks the session when the command only proposed the rc", async () => {
    const { sessionId, claude } = await startRcTurn();
    await prepare(sessionId);
    expect(app.releaseStatusPoller?.getStatus(sessionId)?.phase).toBe("proposed");
    await settle(sessionId, claude);
    expect(waiting(sessionId)).toBe(true);
  });

  it("takes a reply the agent read in the same turn as the answer, and an earlier message not", async () => {
    credentialStore.setLiveSteering(true);
    const { sessionId, claude } = await startRcTurn();
    await steer(sessionId, claude, "use the next patch version");
    await prepare(sessionId);
    await settle(sessionId, claude);
    expect(waiting(sessionId)).toBe(true);

    client.send({ type: "send_message", text: "propose it again", sessionId });
    const second = await waitForClaude(() => latestClaude, claude);
    second.initSession("test-session-1");
    await prepare(sessionId);
    await steer(sessionId, second, "Cancel the rc release");
    await settle(sessionId, second);
    expect(waiting(sessionId)).toBe(false);
  });

  it("does not take a message sent before the card as the answer when ShipIt handles it after the card", async () => {
    credentialStore.setLiveSteering(true);
    const { sessionId, claude } = await startRcTurn();
    const runner = app.runnerRegistry.get(sessionId)!;
    let release = (): void => {};
    const verified = new Promise<boolean>((resolve) => { release = () => resolve(true); });
    const verify = vi.spyOn(runner, "verifyRunningState").mockReturnValue(verified);
    const steered = steer(sessionId, claude, "use the next patch version");
    await vi.waitFor(() => expect(verify).toHaveBeenCalled(), 5000);
    await prepare(sessionId);
    release();
    await steered;
    await settle(sessionId, claude);
    expect(waiting(sessionId)).toBe(true);
  });

  it("marks it when the card arrives after the turn ended", async () => {
    const { sessionId, claude } = await startRcTurn();
    await settle(sessionId, claude);
    const decide = vi.spyOn(app.scheduleRunner, "decideRunFinished");
    await prepare(sessionId);
    expect(waiting(sessionId)).toBe(true);
    expect(decide).toHaveBeenCalledWith(sessionId);
  });
});
