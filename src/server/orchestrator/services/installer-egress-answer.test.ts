import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

// Only the containment step runs, against a stubbed `docker`: the rest of an installer changes the host.
const INSTALLERS = [
  { name: "local", script: "deployment/local/setup.sh", from: "# Persist an explicit egress opt-out", to: "\nresolve_harnesses\n" },
  { name: "vps", script: "deployment/vps/setup.sh", from: "# Probe NET_ADMIN inside", to: "\npersist_shipit_env() {" },
];

describe.each(INSTALLERS)("$name setup.sh — a saved containment opt-out", ({ script, from, to }) => {
  let dir: string;
  let envFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "installer-egress-"));
    envFile = path.join(dir, "shipit.env");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function containmentStep(opts: { capable: boolean; answer?: "on" | "off"; saved?: string; inherited?: string }) {
    const source = fs.readFileSync(path.join(REPO_ROOT, script), "utf8");
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    expect(start, "start of the containment step").toBeGreaterThan(0);
    expect(end, "end of the containment step").toBeGreaterThan(start);
    if (opts.saved !== undefined) fs.writeFileSync(envFile, opts.saved);
    const step = [
      "set -euo pipefail",
      `docker() { return ${opts.capable ? 0 : 1}; }`,
      `. "${path.join(REPO_ROOT, "deployment/local/lib.sh")}"`,
      `EGRESS_ANSWER="${opts.answer ?? ""}"`,
      source.slice(start, end),
    ].join("\n");
    const env: NodeJS.ProcessEnv = { ...process.env, SHIPIT_HOME: dir, SHIPIT_ENV_FILE: envFile };
    delete env.SESSION_EGRESS_ENFORCE;
    if (opts.inherited !== undefined) env.SESSION_EGRESS_ENFORCE = opts.inherited;
    const r = spawnSync("bash", ["-c", step], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const next = spawnSync("bash", ["-c", '[ ! -f "$SHIPIT_ENV_FILE" ] || . "$SHIPIT_ENV_FILE"; echo "enforce=$SESSION_EGRESS_ENFORCE"'], { env, encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr, enforced: next.stdout !== "enforce=0\n" };
  }

  it.each(["SESSION_EGRESS_ENFORCE=0\n", 'SESSION_EGRESS_ENFORCE="0"\n'])("is kept and reported on a host that can contain (%j)", (saved) => {
    const r = containmentStep({ capable: true, saved });
    expect(r.status, r.out).toBe(0);
    expect(r.enforced).toBe(false);
    expect(r.out).toContain("DISABLED");
    expect(r.out).toContain("SHIPIT_EGRESS=on");
    expect(r.out).not.toContain("containment: enabled");
  });

  it("ends when the operator answers on", () => {
    const r = containmentStep({ capable: true, answer: "on", saved: "SHIPIT_HARNESSES=claude\nSESSION_EGRESS_ENFORCE=0\n" });
    expect(r.status, r.out).toBe(0);
    expect(r.enforced).toBe(true);
    expect(r.out).toContain("containment: enabled");
    expect(fs.readFileSync(envFile, "utf8")).toContain("SHIPIT_HARNESSES=claude\n");
  });

  it("changes nothing where none is saved", () => {
    for (const answer of [undefined, "on"] as const) {
      const r = containmentStep({ capable: true, ...(answer ? { answer } : {}) });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("containment: enabled");
      expect(fs.existsSync(envFile)).toBe(false);
    }
  });

  it("is used without a terminal on a host that cannot contain", () => {
    const saved = containmentStep({ capable: false, saved: "SESSION_EGRESS_ENFORCE=0\n" });
    expect(saved.status, saved.out).toBe(0);
    expect(saved.enforced).toBe(false);
    expect(saved.out).toContain("using the answer saved");
    fs.rmSync(envFile);
    const inherited = containmentStep({ capable: false, inherited: "0" });
    expect(inherited.out, "a variable of the shell is no answer").not.toContain("using the answer saved");
  });

  if (script.includes("vps")) {
    it("is not reported as on where the host cannot contain", () => {
      const kept = containmentStep({ capable: false, saved: "SESSION_EGRESS_ENFORCE=0\n" });
      expect(kept.enforced).toBe(false);
      expect(kept.out).not.toContain("containment ON");
      fs.rmSync(envFile);
      const inherited = containmentStep({ capable: false, inherited: "0" });
      expect(inherited.enforced, "a variable of the shell is no answer").toBe(true);
      fs.rmSync(envFile);
      const on = containmentStep({ capable: false, answer: "on" });
      expect(on.enforced).toBe(true);
      expect(on.out).toContain("Keeping egress containment ON");
    });
  }
});
