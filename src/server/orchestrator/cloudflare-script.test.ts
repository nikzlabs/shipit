import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../deployment/vps/cloudflare.sh", import.meta.url));

// Every command that would leave the test directory is a stub that logs its arguments.
const STUBS: Record<string, string> = {
  id: "echo 0",
  curl: `
case "$*" in *" -o "*) while [ "$1" != "-o" ]; do shift; done; : > "$2" ;; *) echo '{}' ;; esac`,
  jq: `cat > /dev/null; [ -n "$STUB_API_FAILS" ] || echo stub-id`,
  cloudflared: `
case "$*" in
  "tunnel info"*) echo 11111111-2222-3333-4444-555555555555 ;;
  "tunnel route dns shipit "*"$STUB_DNS_FAILS_FOR") [ -z "$STUB_DNS_ERROR" ] || { echo "Failed to add route: $STUB_DNS_ERROR" >&2; exit 1; } ;;
esac`,
  ufw: 'echo "Status: active"',
  "apt-get": "",
  systemctl: "",
  docker: "",
};

describe("deployment/vps/cloudflare.sh on a host that finished setup", () => {
  let dir: string;
  let script: string;
  const conf = () => path.join(dir, "etc/shipit/setup.conf");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudflare-"));
    for (const d of ["bin", "etc/shipit", "etc/apt/sources.list.d", "root/.cloudflared", "usr/share/keyrings"]) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, "root/.cloudflared/cert.pem"), "");
    fs.writeFileSync(conf(), 'DOMAIN="a.example.com"\nREPO_URL=""\nZERO_TRUST_DONE="true"\n');
    for (const [name, body] of Object.entries(STUBS)) {
      const log = `printf '%s\\n' "${name} $(printf '%s' "$*" | tr '\\n' ' ')" >> "${dir}/calls"`;
      fs.writeFileSync(path.join(dir, "bin", name), `#!/bin/bash\n${log}\n${body}\n`, { mode: 0o755 });
    }
    script = path.join(dir, "cloudflare.sh");
    fs.writeFileSync(
      script,
      fs.readFileSync(SCRIPT, "utf8").replace(/(?<![\w/.])\/(etc|root|usr\/share|opt)\//g, `${dir}/$1/`),
    );
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function run(env: Record<string, string>) {
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`, ...env },
    });
    const calls = fs.existsSync(path.join(dir, "calls"))
      ? fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n")
      : [];
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls,
      access: calls.filter((c) => c.startsWith("curl") && c.includes("/access/apps")),
      routed: calls.filter((c) => c.startsWith("cloudflared tunnel route")),
    };
  }

  const TOKEN = {
    SHIPIT_CF_API_TOKEN: "stub", SHIPIT_CF_ACCOUNT_ID: "stub", SHIPIT_CF_ALLOWED_EMAIL: "example.com",
  };

  it("sets up Zero Trust for a changed domain before it routes it", () => {
    const { status, output, calls, access, routed } = run({ SHIPIT_CF_DOMAIN: "b.example.com", ...TOKEN });
    expect(status, output).toBe(0);
    expect(access[0]).toContain('"self_hosted_domains": ["b.example.com", "*.b.example.com"]');
    expect(access[1]).toContain("/policies");
    expect(routed).toHaveLength(2);
    expect(calls.indexOf(access[1])).toBeLessThan(calls.indexOf(routed[0]));
    expect(fs.readFileSync(conf(), "utf8")).toContain('DOMAIN="b.example.com"\nREPO_URL=""\nZERO_TRUST_DONE="true"');
  });

  it.each<[string, Record<string, string>]>([
    ["there is no API token", {}],
    ["the API refuses", { ...TOKEN, STUB_API_FAILS: "1" }],
  ])("keeps the old domain, and does not route the new one, when %s", (_why, env) => {
    const before = fs.readFileSync(conf(), "utf8");
    const { status, calls, routed } = run({ SHIPIT_CF_DOMAIN: "b.example.com", ...env });
    expect(status).not.toBe(0);
    expect(routed).toEqual([]);
    expect(calls).not.toContain("systemctl stop cloudflared");
    expect(fs.readFileSync(conf(), "utf8")).toBe(before);
  });

  const tunnelConfig = () => path.join(dir, "etc/cloudflared/config.yml");

  it.each<[string, Record<string, string>]>([
    ["a changed domain", { SHIPIT_CF_DOMAIN: "b.example.com", ...TOKEN }],
    ["a changed domain without Zero Trust", { SHIPIT_CF_DOMAIN: "b.example.com", SHIPIT_ALLOW_PUBLIC_UNAUTHENTICATED: "1" }],
    ["the same domain", {}],
    ["the wildcard only", { SHIPIT_CF_DOMAIN: "b.example.com", ...TOKEN, STUB_DNS_FAILS_FOR: "*.b.example.com" }],
    ["a changed domain that was public", { SHIPIT_CF_DOMAIN: "b.example.com", ...TOKEN, WAS_PUBLIC: "1" }],
  ])("leaves the running tunnel as it is when DNS cannot be set for %s", (_which, env) => {
    if (env.WAS_PUBLIC) fs.writeFileSync(conf(), 'DOMAIN="a.example.com"\nREPO_URL=""\nZERO_TRUST_DONE=""\n');
    fs.mkdirSync(path.dirname(tunnelConfig()), { recursive: true });
    fs.writeFileSync(tunnelConfig(), "running");
    const before = fs.readFileSync(conf(), "utf8");
    const { status, output, calls } = run({ ...env, STUB_DNS_ERROR: "code: 10000, reason: Authentication error" });
    expect(status).not.toBe(0);
    expect(output).toContain("Authentication error");
    expect(fs.readFileSync(tunnelConfig(), "utf8")).toBe("running");
    expect(calls.filter((c) => /^systemctl (restart|stop)/.test(c))).toEqual([]);
    expect(fs.readFileSync(conf(), "utf8")).toBe(before);
  });

  it.each<[string, Record<string, string>, string]>([
    ["the first setup", { ...TOKEN }, "true"],
    ["a change to a public domain", { SHIPIT_ALLOW_PUBLIC_UNAUTHENTICATED: "1" }, ""],
  ])("finishes %s on a rerun after DNS failed", (which, extra, done) => {
    if (which === "the first setup") fs.rmSync(conf());
    const env = { SHIPIT_CF_DOMAIN: "b.example.com", ...extra };
    expect(run({ ...env, STUB_DNS_ERROR: "code: 10000, reason: Authentication error" }).status).not.toBe(0);
    const { status, output } = run(env);
    expect(status, output).toBe(0);
    expect(fs.readFileSync(conf(), "utf8")).toBe(`DOMAIN="b.example.com"\nREPO_URL=""\nZERO_TRUST_DONE="${done}"\n`);
    expect(fs.readFileSync(tunnelConfig(), "utf8")).toContain('hostname: "b.example.com"');
  });

  it("goes on, with a warning, when the domain has a DNS record of its own", () => {
    const { status, output } = run({
      STUB_DNS_ERROR: "code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.",
    });
    expect(status, output).toBe(0);
    expect(output).toContain("WARNING: a.example.com already has a DNS record");
    expect(fs.readFileSync(tunnelConfig(), "utf8")).toContain('hostname: "a.example.com"');
  });

  it.each(["b.example.com", "*.b.example.com"])("keeps the old domain when %s has a DNS record of its own", (taken) => {
    const before = fs.readFileSync(conf(), "utf8");
    const { status, output } = run({
      SHIPIT_CF_DOMAIN: "b.example.com", ...TOKEN, STUB_DNS_FAILS_FOR: taken,
      STUB_DNS_ERROR: "code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.",
    });
    expect(status).not.toBe(0);
    expect(output).toContain(`${taken} already has a DNS record`);
    expect(fs.existsSync(tunnelConfig())).toBe(false);
    expect(fs.readFileSync(conf(), "utf8")).toBe(before);
  });

  it("stops the tunnel when setup fails and no domain was protected before", () => {
    fs.writeFileSync(conf(), 'DOMAIN="a.example.com"\nREPO_URL=""\nZERO_TRUST_DONE=""\n');
    const { status, calls } = run({ SHIPIT_CF_DOMAIN: "b.example.com" });
    expect(status).not.toBe(0);
    expect(calls).toContain("systemctl stop cloudflared");
  });

  it.each<Record<string, string>>([{}, { SHIPIT_CF_DOMAIN: "a.example.com" }])("keeps the existing setup for the same domain (%j)", (env) => {
    const { status, output, access, routed } = run(env);
    expect(status, output).toBe(0);
    expect(output).toContain("already configured, skipping");
    expect(access).toEqual([]);
    expect(routed).toHaveLength(2);
  });
});
