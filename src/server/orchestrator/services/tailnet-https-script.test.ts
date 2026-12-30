import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../../shared/kill-child.js";
import { createFakeDesec, FULL_TOKEN, listen, type FakeDesec } from "./tailnet-https-fake-desec.js";

const SCRIPT = fileURLToPath(new URL("../../../../deployment/vps/tailnet-https.sh", import.meta.url));
const UNIT = fileURLToPath(new URL("../../../../deployment/vps/shipit-tailnet-https.service", import.meta.url));
const LEGO = `lego-${/^LEGO_VERSION="(.+)"$/m.exec(fs.readFileSync(SCRIPT, "utf8"))?.[1]}`;

const ALICE = "alice.yourteam.dedyn.io";
const HERE = "100.64.0.1";
const ELSEWHERE = "100.64.0.9";
const curlPath = spawnSync("which", ["curl"]).stdout.toString().trim();
const hasTools = ["jq", "openssl", "curl"].every((t) => spawnSync("which", [t]).status === 0);

// The server has jq (deployment/vps/setup.sh installs it); a session container has not.
describe.skipIf(!hasTools)("deployment/vps/tailnet-https.sh", () => {
  let root: string;
  let desec: FakeDesec;
  let api: http.Server;
  let port: number;
  let running: ChildProcess[];

  const at = (...parts: string[]) => path.join(root, ...parts);
  const read = (...parts: string[]) =>
    fs.existsSync(at(...parts)) ? fs.readFileSync(at(...parts), "utf8") : "";
  const stub = (name: string, body: string) =>
    { fs.writeFileSync(at("bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 }); };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tailnet-https-"));
    running = [];
    for (const dir of ["bin", "tools", "units", "shipit/deployment/vps"]) fs.mkdirSync(at(dir), { recursive: true });
    fs.copyFileSync(UNIT, at("shipit/deployment/vps/shipit-tailnet-https.service"));
    fs.writeFileSync(at("shipit/deployment/vps/restart.sh"), `echo restarted >> "${at("log")}"\n`);
    fs.writeFileSync(at("ip"), HERE);

    desec = createFakeDesec(["yourteam.dedyn.io"]);
    api = http.createServer(desec.handler);
    port = await listen(api);

    const curl = curlPath;
    const openssl = spawnSync("which", ["openssl"]).stdout.toString().trim();
    const sleep = spawnSync("which", ["sleep"]).stdout.toString().trim();
    stub("id", "echo 0");
    stub("docker", `[ ! -f "${at("no-sidecar")}" ]`);
    stub("tailscale", `cat "${at("ip")}"`);
    stub("systemctl", `echo "systemctl $*" >> "${at("log")}"
[ "$1" != is-active ] && ! { [ "$1" = enable ] && [ -f "${at("no-enable")}" ]; }`);
    stub("ss", `cat "${at("listeners")}" 2>/dev/null`);
    // HAProxy serves what it loaded, at its start and on USR2; `openssl s_client` reads that.
    stub("haproxy", `echo "haproxy $*" >> "${at("log")}"
load() { [ -f "${at("no-reload")}" ] || cp "${at("state/haproxy.pem")}" "${at("served.pem")}"; }
trap load USR2; trap 'exit 0' TERM; load; while :; do ${sleep} 0.05; done`);
    stub("openssl", `[ "$1" != s_client ] || { [ ! -f "${at("port-taken")}" ] && cat "${at("served.pem")}"; exit; }
exec ${openssl} "$@"`);
    // Only the waits of the service are cut short; the one for deSEC's limit is real.
    stub("sleep", `[ "$1" = 2 ] && exec ${sleep} 1.1; exec ${sleep} 0.05`);
    // ShipIt itself answers once it was restarted; everything else is deSEC.
    stub("curl", `args=()
for a in "$@"; do
  case "$a" in */api/bootstrap) grep -q restarted "${at("log")}"; exit ;; esac
  args+=("\${a/https:\\/\\/desec.io/http://127.0.0.1:${port}}")
done
exec ${curl} "\${args[@]}"`);
    fs.writeFileSync(at("tools", LEGO), `#!/bin/bash
echo "lego $DESEC_TOKEN $*" >> "${at("log")}"
[ -f "${at("no-certificate")}" ] && { echo '2026-12-23T00:00:00Z ERROR Error error="desec: no answer"'; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = --path ] && dir="$2"; [ "$1" = --cert.name ] && name="$2"; shift; done
[ -f "$dir/certificates/$name.crt" ] && [ ! -f "${at("due")}" ] && exit 0
rm -f "${at("due")}"
mkdir -p "$dir/certificates"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 90 -subj /CN=x \\
  -keyout "$dir/certificates/$name.key" -out "$dir/certificates/$name.crt" 2>/dev/null
echo '{}' > "$dir/certificates/$name.json"
[ ! -f "${at("on-certificate")}" ] || bash "${at("on-certificate")}"
`, { mode: 0o755 });
  });

  afterEach(async () => {
    for (const child of running) killProcessTree(child, "SIGTERM");
    await new Promise<void>((resolve) => { api.close(() => resolve()); });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const start = (args: string[], env: Record<string, string> = {}) => {
    const child = spawn("bash", [SCRIPT, ...args], {
      env: {
        ...process.env,
        PATH: `${at("bin")}:${process.env.PATH}`,
        SHIPIT_DIR: at("shipit"),
        SHIPIT_HTTPS_STATE_DIR: at("state"),
        SHIPIT_HTTPS_TOOLS_DIR: at("tools"),
        SHIPIT_SYSTEMD_UNIT_DIR: at("units"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    running.push(child);
    return child;
  };

  const run = async (args: string[], env: Record<string, string> = {}) => {
    const child = start(args, env);
    let output = "";
    child.stdout.on("data", (d: Buffer) => { output += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { output += d.toString(); });
    const code = await new Promise<number | null>((resolve) => { child.on("close", resolve); });
    return { code, output };
  };
  const setup = (name: string, token: string, env: Record<string, string> = {}) =>
    run([], { SHIPIT_HTTPS_NAME: name, SHIPIT_DESEC_TOKEN: token, ...env });

  const until = async (check: () => boolean, what: string) => {
    const end = Date.now() + 45_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out: ${what}\n${read("log")}`);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
  };
  const status = () => JSON.parse(read("shipit/.tailnet-https-status.json") || "{}") as Record<string, string>;

  it("turns a full token into one for this name and keeps only that", async () => {
    const { code, output } = await setup(ALICE, FULL_TOKEN);

    expect(output).toContain(`https://${ALICE}`);
    expect(code).toBe(0);
    expect(desec.records(ALICE, "A")).toEqual([HERE]);
    expect(desec.records(`*.${ALICE}`, "A")).toEqual([HERE]);

    const kept = read("state/token").trim();
    expect(fs.statSync(at("state/token")).mode & 0o077).toBe(0);
    const made = desec.tokens.find((t) => t.token === kept);
    expect(made?.manage).toBe(false);
    expect(made?.policies.filter((p) => p.perm_write).map((p) => `${p.type} ${p.subname}`).sort())
      .toEqual(["A *.alice", "A alice", "TXT _acme-challenge.alice"]);
    expect(made?.policies[0]).toEqual({ domain: null, subname: null, type: null, perm_write: false });
    const everything = spawnSync("grep", ["-r", FULL_TOKEN, root]);
    expect(everything.stdout.toString()).toBe("");
    expect(read("log")).toContain(`lego ${kept} `);
  });

  it("prints the records that hand an owned domain to deSEC, and finishes on the next run", async () => {
    const first = await setup("alice.ship.example.com", FULL_TOKEN);
    expect(first.code).toBe(0);
    expect(first.output).toContain("ship.example.com   NS   ns1.desec.io.");
    expect(fs.existsSync(at("state"))).toBe(false);

    expect((await setup("alice.ship.example.com", FULL_TOKEN)).code).toBe(0);
    expect(desec.records("*.alice.ship.example.com", "A")).toEqual([HERE]);
  });

  it("uses the deSEC domain itself as the name, and hands over nothing above it", async () => {
    const name = "ship.example.com";
    const first = await setup(name, FULL_TOKEN);
    expect(first.code).toBe(0);
    expect(first.output).toContain(`${name}   NS   ns1.desec.io.`);
    expect([...desec.zones.keys()]).toEqual(["yourteam.dedyn.io", name]);

    const second = await setup(name, FULL_TOKEN);
    expect(second.output).toContain(`https://${name}`);
    expect(second.code).toBe(0);
    expect(desec.zones.get(name)!.filter((s) => s.type === "A").map((s) => s.subname).sort()).toEqual(["", "*"]);
    expect(desec.records(name, "A")).toEqual([HERE]);
    const made = desec.tokens.find((t) => t.token === read("state/token").trim());
    expect(made?.policies.filter((p) => p.perm_write).map((p) => `${p.type} ${p.subname}`).sort())
      .toEqual(["A ", "A *", "TXT _acme-challenge"]);

    start(["serve"]);
    await until(() => read("state/haproxy.cfg").includes(`bind ${HERE}:443`), "first bind");
    fs.writeFileSync(at("ip"), "100.64.0.2");
    await until(() => desec.records(`*.${name}`, "A")[0] === "100.64.0.2", "record moved");
    expect(desec.records(name, "A")).toEqual(["100.64.0.2"]);
  });

  it("says how to hand over only the name when it hands over the one above it", async () => {
    const name = "ship.example.co.uk";
    expect((await setup(name, FULL_TOKEN)).output).toContain(`To hand over only ${name} instead`);
    expect((await setup("ship.example.com", FULL_TOKEN)).output).not.toContain("To hand over only");

    // Other servers may use the domain by now, so a failed certificate must not suggest to delete it.
    fs.writeFileSync(at("no-certificate"), "");
    const failed = await setup(name, FULL_TOKEN);
    expect(failed.output).toContain("example.co.uk   NS   ns1.desec.io.");
    expect(failed.output).not.toContain("To hand over only");
  });

  it("takes a limited token for the deSEC domain itself, and refuses a plain one", async () => {
    const name = "yourteam.dedyn.io";
    desec.tokens.push({ id: "plain", name: "plain", token: "plain-token", manage: false, policies: [] });
    expect((await setup(name, "plain-token")).output).toContain("can change more than");
    const { output } = await run(["token", name], { SHIPIT_DESEC_TOKEN: FULL_TOKEN });
    const token = /limited-\d+/.exec(output)?.[0] ?? "";
    expect((await setup(name, token)).code).toBe(0);
    expect(desec.records(`*.${name}`, "A")).toEqual([HERE]);
  });

  it("points to an owned domain when deSEC gives out no new free name", async () => {
    desec.zones.clear();
    const { code, output } = await setup(ALICE, FULL_TOKEN);
    expect(code).toBe(1);
    expect(output).toContain("currently suspended");
    expect(output).toContain("domain you own");
    expect(desec.tokens).toHaveLength(1);
  });

  it("gives a teammate a token that works for their name and for no other", async () => {
    const { output } = await run(["token", "bob.yourteam.dedyn.io"], { SHIPIT_DESEC_TOKEN: FULL_TOKEN });
    const token = /limited-\d+/.exec(output)?.[0] ?? "";
    expect(token).not.toBe("");

    const wrong = await setup(ALICE, token);
    expect(wrong.code).toBe(1);
    expect(wrong.output).toContain(`this token cannot change ${ALICE}`);
    expect(desec.records(ALICE, "A")).toEqual([]);
    expect(fs.existsSync(at("state/token"))).toBe(false);

    expect((await setup("bob.yourteam.dedyn.io", token)).code).toBe(0);
    expect(read("state/token").trim()).toBe(token);
  });

  it("does not keep a token that can change more than this name", async () => {
    // What deSEC's website makes by default: no right to manage tokens, and no rules.
    desec.tokens.push({ id: "plain", name: "plain", token: "plain-token", manage: false, policies: [] });
    const { code, output } = await setup(ALICE, "plain-token");
    expect(code).toBe(1);
    expect(output).toContain("can change more than");
    expect(fs.existsSync(at("state"))).toBe(false);
    expect(desec.zones.get("yourteam.dedyn.io")).toHaveLength(1);
  });

  it("removes the earlier token only when the new one is in use", async () => {
    await setup(ALICE, FULL_TOKEN);
    const first = read("state/token").trim();
    fs.writeFileSync(at("no-certificate"), "");
    await setup(ALICE, FULL_TOKEN);
    expect(desec.tokens.map((t) => t.token)).toContain(first);

    fs.rmSync(at("no-certificate"));
    expect((await setup(ALICE, FULL_TOKEN)).code).toBe(0);
    expect(desec.tokens.map((t) => t.token)).toEqual([FULL_TOKEN, read("state/token").trim()]);
  });

  it("refuses a name with an IPv6 address, which devices would prefer", async () => {
    desec.zones.get("yourteam.dedyn.io")!.push({ subname: "alice", type: "AAAA", ttl: 900, records: ["2001:db8::1"] });
    const { code, output } = await setup(ALICE, FULL_TOKEN);
    expect(code).toBe(1);
    expect(output).toContain("2001:db8::1");
    expect(desec.tokens).toHaveLength(1);
  });

  it.each([
    ["the key belongs to another certificate", "key", () =>
      spawnSync("openssl", ["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1"]).stdout],
    ["lego's own record is cut off", "json", () => "{"],
  ])("gets a new certificate when %s", async (_what, extension, content) => {
    await setup(ALICE, FULL_TOKEN);
    const before = read("state/haproxy.pem");
    fs.writeFileSync(at(`state/acme/certificates/${ALICE}.${extension}`), content());
    expect((await run([], { SHIPIT_HTTPS_NAME: ALICE })).code).toBe(0);
    expect(read("state/haproxy.pem")).not.toBe(before);
  });

  it("does not take a name that another server took while the certificate was on its way", async () => {
    // The stub runs this once it has the certificate.
    fs.writeFileSync(at("on-certificate"), `${curlPath} -s -X PATCH http://127.0.0.1:${port}/api/v1/domains/yourteam.dedyn.io/rrsets/ \\
  -H "Authorization: Token ${FULL_TOKEN}" -d '[{"subname":"alice","type":"A","ttl":900,"records":["${ELSEWHERE}"]}]' >/dev/null`);
    const { code, output } = await setup(ALICE, FULL_TOKEN);
    expect(code).toBe(1);
    expect(output).toContain(ELSEWHERE);
    expect(desec.records(ALICE, "A")).toEqual([ELSEWHERE]);
  });

  it("says so on a server whose token another one replaced", async () => {
    await setup(ALICE, FULL_TOKEN);
    desec.tokens.splice(1);
    start(["serve"]);
    await until(() => (status().accessError ?? "").includes("does not accept"), "replaced");
  });

  it("keeps a teammate's token working unless the user replaces it", async () => {
    const env = { SHIPIT_DESEC_TOKEN: FULL_TOKEN };
    await run(["token", "bob.yourteam.dedyn.io"], env);
    const again = await run(["token", "bob.yourteam.dedyn.io"], env);
    expect(again.code).toBe(1);
    expect(again.output).toContain("nothing was changed");
    expect(desec.tokens.map((t) => t.token)).toEqual([FULL_TOKEN, "limited-1"]);
  });

  it("does not take a name that points to another server, unless told to", async () => {
    desec.zones.get("yourteam.dedyn.io")!.push(
      { subname: "alice", type: "A", ttl: 900, records: [ELSEWHERE] },
    );
    desec.tokens.push({ id: "old", name: `ShipIt ${ALICE}`, token: "old-server", manage: false, policies: [] });

    const refused = await setup(ALICE, FULL_TOKEN);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain(ELSEWHERE);
    expect(desec.records(ALICE, "A")).toEqual([ELSEWHERE]);
    expect(desec.tokens).toHaveLength(2);
    expect(fs.existsSync(at("state"))).toBe(false);

    expect((await setup(ALICE, FULL_TOKEN, { SHIPIT_HTTPS_REPLACE: "1" })).code).toBe(0);
    expect(desec.records(ALICE, "A")).toEqual([HERE]);
    expect(desec.tokens.map((t) => t.token)).not.toContain("old-server");
  });

  it("asks before it replaces a second address, or one of the previews' name alone", async () => {
    const sets = desec.zones.get("yourteam.dedyn.io")!;
    sets.push({ subname: "alice", type: "A", ttl: 900, records: [HERE, ELSEWHERE] });
    expect((await setup(ALICE, FULL_TOKEN)).output).toContain(`already points to ${ELSEWHERE}`);
    sets.pop();
    sets.push({ subname: "*.alice", type: "A", ttl: 900, records: [ELSEWHERE] });
    expect((await setup(ALICE, FULL_TOKEN)).output).toContain(`already points to ${ELSEWHERE}`);
    expect(desec.records(`*.${ALICE}`, "A")).toEqual([ELSEWHERE]);
  });

  it("takes a name whose token label is longer than deSEC allows", async () => {
    const long = `${"a".repeat(50)}.yourteam.dedyn.io`;
    expect((await setup(long, FULL_TOKEN)).code).toBe(0);
  });

  it("does not report success when the service would not come back after a reboot", async () => {
    fs.writeFileSync(at("no-enable"), "");
    const { code, output } = await setup(ALICE, FULL_TOKEN);
    expect(code).toBe(1);
    expect(output).not.toContain("Open ShipIt at");
  });

  it("leaves the running name alone when a change to another name fails", async () => {
    await setup(ALICE, FULL_TOKEN);
    const before = [read("state/config"), read("state/token"), read("state/haproxy.pem")];
    fs.writeFileSync(at("no-certificate"), "");
    expect((await setup("bob.yourteam.dedyn.io", FULL_TOKEN)).code).toBe(1);
    expect([read("state/config"), read("state/token"), read("state/haproxy.pem")]).toEqual(before);

    // The unfinished name neither inherits the running one's address nor its port.
    const bob = desec.zones.get("yourteam.dedyn.io")!;
    bob.push({ subname: "bob", type: "A", ttl: 900, records: [HERE] });
    fs.writeFileSync(at("ip"), "100.64.0.2");
    expect((await run([], { SHIPIT_HTTPS_NAME: "bob.yourteam.dedyn.io" })).output).toContain(`already points to ${HERE}`);
    fs.writeFileSync(at("ip"), HERE);
    bob.pop();

    fs.rmSync(at("no-certificate"));
    expect((await run([], { SHIPIT_HTTPS_NAME: "bob.yourteam.dedyn.io" })).code).toBe(0);
    expect(read("state/config")).toContain("NAME=bob.yourteam.dedyn.io");
  });

  it("adds nothing on a host that cannot keep sessions away from itself", async () => {
    fs.writeFileSync(at("no-sidecar"), "");
    expect((await setup(ALICE, FULL_TOKEN)).code).toBe(1);
    expect(desec.records(ALICE, "A")).toEqual([]);
    expect(fs.readdirSync(at("units"))).toEqual([]);
  });

  it("stops before any change when the port is taken", async () => {
    fs.writeFileSync(at("listeners"), `LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=7,fd=6))\n`);
    const { code, output } = await setup(ALICE, FULL_TOKEN);
    expect(code).toBe(1);
    expect(output).toContain("nginx");
    expect(desec.tokens).toHaveLength(1);
  });

  it("says how to get a token only when it has none", async () => {
    const without = await run([], { SHIPIT_HTTPS_NAME: ALICE, SHIPIT_DESEC_TOKEN: "" });
    expect(without.code).toBe(1);
    expect(without.output).toContain("https://desec.io/tokens");
    expect((await setup(ALICE, FULL_TOKEN)).output).not.toContain("https://desec.io/tokens");
  });

  it("refuses a port that is none", async () => {
    expect((await setup(ALICE, FULL_TOKEN, { SHIPIT_HTTPS_PORT: "70000" })).code).toBe(1);
    expect(desec.tokens).toHaveLength(1);
  });

  it.each(["example.com", "alice", "https://alice.example.com/x", "alice.your team.io", "$(id).a.b"])(
    "refuses %s as a name",
    async (name) => {
      expect((await setup(name, FULL_TOKEN)).code).toBe(1);
      expect(desec.tokens).toHaveLength(1);
    },
  );

  it("continues a setup that failed at the certificate, without the token", async () => {
    fs.writeFileSync(at("no-certificate"), "");
    const failed = await setup(ALICE, FULL_TOKEN);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("desec: no answer");
    fs.rmSync(at("no-certificate"));

    expect((await run([], { SHIPIT_HTTPS_NAME: ALICE })).code).toBe(0);
    expect(read("log")).toContain("restarted");
  });

  it("follows a changed tailnet address", async () => {
    await setup(ALICE, FULL_TOKEN);
    start(["serve"]);
    await until(() => read("state/haproxy.cfg").includes(`bind ${HERE}:443`), "first bind");
    fs.writeFileSync(at("ip"), "100.64.0.2");
    await until(() => desec.records(`*.${ALICE}`, "A")[0] === "100.64.0.2", "record moved");
    await until(() => read("state/haproxy.cfg").includes("bind 100.64.0.2:443"), "second bind");
    await until(() => status().accessError === "", "healthy");
  });

  it("leaves a name alone that another server took, and says so", async () => {
    await setup(ALICE, FULL_TOKEN);
    desec.zones.get("yourteam.dedyn.io")!.find((s) => s.subname === "alice")!.records = [ELSEWHERE];
    start(["serve"]);
    await until(() => (status().accessError ?? "").includes(ELSEWHERE), "address error");
    expect(desec.records(ALICE, "A")).toEqual([ELSEWHERE]);
  });

  it("loads a renewed certificate, and reports the served one until it is loaded", async () => {
    await setup(ALICE, FULL_TOKEN);
    fs.writeFileSync(at("due"), "");
    fs.writeFileSync(at("no-reload"), "");
    const old = read("state/haproxy.pem");
    fs.writeFileSync(at("served.pem"), old);
    start(["serve"]);
    await until(() => read("state/haproxy.pem") !== old, "renewed");
    expect(read("served.pem")).toBe(old);
    fs.rmSync(at("no-reload"));
    await until(() => read("served.pem") === read("state/haproxy.pem"), "loaded on a later try");
  }, 50_000);

  it("does not look healthy while it may not or cannot listen", async () => {
    await setup(ALICE, FULL_TOKEN, { SHIPIT_HTTPS_PORT: "8443" });
    fs.writeFileSync(at("no-sidecar"), "");
    start(["serve"]);
    await until(() => (status().accessError ?? "").includes("egress sidecar"), "sidecar error");
    expect(status().name).toBe(`${ALICE}:8443`);
    fs.writeFileSync(at("ip"), "");
    fs.rmSync(at("no-sidecar"));
    await until(() => (status().accessError ?? "").includes("no Tailscale address"), "address error");
    fs.writeFileSync(at("ip"), HERE);
    await until(() => status().accessError === "", "healthy");
  });

  it("says so when HAProxy does not answer", async () => {
    await setup(ALICE, FULL_TOKEN);
    fs.writeFileSync(at("port-taken"), "");
    start(["serve"]);
    await until(() => (status().accessError ?? "").includes("does not answer"), "access error");
  });

  it("reports a failed renewal and keeps serving", async () => {
    await setup(ALICE, FULL_TOKEN);
    fs.writeFileSync(at("no-certificate"), "");
    start(["serve"]);
    await until(() => (status().certificateError ?? "") !== "", "certificate error");
    expect(status()).toMatchObject({ name: ALICE, certificateError: "desec: no answer" });
    expect(Date.parse(status().notAfter ?? "")).toBeGreaterThan(Date.now());
    expect(read("log")).toContain("haproxy -W");
  });
});
