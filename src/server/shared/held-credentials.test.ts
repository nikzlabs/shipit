import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentSpawnEnv,
  credentialLookupEnv,
  hideCredentialsFromShell,
  readCredential,
  replaceHeldCredentials,
  withHeldCredentials,
} from "./held-credentials.js";
import { applyServiceRouting, harnessSpawnEnv, hideHarnessCredentialsFromShell } from "./spawn-routing.js";
import type { AgentId, ServiceRouting } from "./types.js";

const HARNESSES: AgentId[] = ["claude", "codex", "opencode", "opencode2", "grok", "antigravity"];

const routing: ServiceRouting = {
  serviceId: "deepseek",
  serviceName: "DeepSeek",
  billingMode: "key",
  style: "anthropic-messages",
  baseUrl: "https://api.example.test",
  credentialSourceEnv: "SHIPIT_CREDENTIAL_CRED_1",
  credentialTarget: { kind: "env", name: "ANTHROPIC_AUTH_TOKEN" },
};

/** What `env` prints in the agent's shell, given its CLI's spawn environment. */
function shellEnv(env: Record<string, string>): string {
  const sourced = env.CLAUDE_ENV_FILE ? `. "$CLAUDE_ENV_FILE"; env` : "env";
  return execFileSync("bash", ["-c", sourced], { env, encoding: "utf8" });
}

describe("held credentials", () => {
  beforeEach(() => {
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "XAI_API_KEY"]) vi.stubEnv(name, undefined);
    replaceHeldCredentials({ SHIPIT_CREDENTIAL_CRED_1: "sk-stored-1", DEEPSEEK_API_KEY: "sk-stored-1", mcp__x__KEY: "sk-mcp" });
  });
  afterEach(() => {
    replaceHeldCredentials({});
    vi.unstubAllEnvs();
  });

  it("reads and resolves a held credential that process.env does not have", () => {
    expect(process.env.SHIPIT_CREDENTIAL_CRED_1).toBeUndefined();
    expect(readCredential("SHIPIT_CREDENTIAL_CRED_1")).toBe("sk-stored-1");
    expect(credentialLookupEnv().mcp__x__KEY).toBe("sk-mcp");
  });

  it("drops the previous set on replace, and a temporary one after its span", () => {
    withHeldCredentials({ TEMP: "t" }, () => {
      expect(readCredential("TEMP")).toBe("t");
      expect(readCredential("DEEPSEEK_API_KEY")).toBe("sk-stored-1");
    });
    expect(readCredential("TEMP")).toBeUndefined();
    replaceHeldCredentials({});
    expect(readCredential("SHIPIT_CREDENTIAL_CRED_1")).toBeUndefined();
  });

  // Local mode: the orchestrator's own process.env carries the same names.
  it("leaves out a held name and a per-route name that process.env does carry", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-stored-1");
    vi.stubEnv("SHIPIT_CREDENTIAL_OTHER", "sk-other");
    const env = agentSpawnEnv([]);
    expect(env).not.toHaveProperty("DEEPSEEK_API_KEY");
    expect(env).not.toHaveProperty("SHIPIT_CREDENTIAL_OTHER");
    expect(env.PATH).toBe(process.env.PATH);
  });

  it.each(HARNESSES)("shows no stored credential to a %s shell on a subscription", (harness) => {
    const env = harnessSpawnEnv(harness);
    hideHarnessCredentialsFromShell(env, harness);
    expect(shellEnv(env)).not.toMatch(/sk-stored|sk-mcp|SHIPIT_CREDENTIAL_/);
  });

  it.each(HARNESSES)("gives a routed %s CLI its key and keeps it out of its shell", (harness) => {
    const env = harnessSpawnEnv(harness);
    expect(applyServiceRouting(env, routing)).toEqual({ credentialDelivered: true });
    hideHarnessCredentialsFromShell(env, harness, routing);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-stored-1");
    const printed = shellEnv(env);
    expect(printed).not.toContain("sk-stored-1");
    expect(printed).toContain("ANTHROPIC_BASE_URL=");
  });

  it("keeps a value that the project put in the session's environment", () => {
    vi.stubEnv("XAI_API_KEY", "project-value");
    const env = harnessSpawnEnv("grok");
    hideHarnessCredentialsFromShell(env, "grok");
    expect(shellEnv(env)).toContain("XAI_API_KEY=project-value");
  });

  it.each(["claude", "codex"] as const)("still runs the project's own startup file in a %s shell", (harness) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-env-"));
    const own = path.join(dir, "own env.sh");
    fs.writeFileSync(own, 'greet() { echo hello; }\nexport OWN="$#"\n');
    try {
      const fileVar = harness === "claude" ? "CLAUDE_ENV_FILE" : "BASH_ENV";
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", KEY: "sk-routed", OWN_DIR: dir, [fileVar]: "$OWN_DIR/own env.sh" };
      hideCredentialsFromShell(env, harness, ["KEY"]);
      const source = harness === "claude" ? '. "$CLAUDE_ENV_FILE"; ' : "";
      const script = `${source}greet; echo "[$OWN][$KEY][$#][$1][$${fileVar}]"`;
      const out = execFileSync("bash", ["-c", script, "sh", "arg"], { env, encoding: "utf8" });
      expect(out.trim().split("\n")).toEqual(["hello", "[1][][1][arg][$OWN_DIR/own env.sh]"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides the key from a shell with a socket as stdin and no SHLVL", () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", KEY: "sk-routed" };
    hideCredentialsFromShell(env, "codex", ["KEY"]);
    // execFileSync's stdin is a socket pair, which is what makes bash skip BASH_ENV.
    expect(execFileSync("bash", ["-c", 'echo "[$KEY]"'], { env, encoding: "utf8" }).trim()).toBe("[]");
  });

  it("leaves a script's own value of a hidden name alone", () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", OPENAI_API_KEY: "sk-routed" };
    hideCredentialsFromShell(env, "codex", ["OPENAI_API_KEY"]);
    const out = execFileSync("bash", ["-c", "OPENAI_API_KEY=mine bash -c 'echo \"[$OPENAI_API_KEY]\"'"], { env, encoding: "utf8" });
    expect(out.trim()).toBe("[mine]");
  });
});
