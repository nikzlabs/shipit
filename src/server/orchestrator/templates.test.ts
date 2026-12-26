import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { listTemplates, getTemplate, applyTemplate, generatePackageLock, OPS_TEMPLATE_ID } from "./templates.js";
import { parseComposeContent, validateResolvedModel, TRUSTED_OPS_PROXY_IMAGE } from "./compose-generator.js";
import { fakeResolvedModel } from "./compose-test-helpers.js";

interface ComposeShape {
  services?: Record<
    string,
    {
      command?: string | string[];
      ports?: unknown[];
      "x-shipit-preview"?: string;
      "x-shipit-depends-on-install"?: boolean;
    }
  >;
}
interface ShipitYamlShape {
  agent?: { install?: string[] };
}

describe("listTemplates", () => {
  it("returns all 17 templates", () => {
    const templates = listTemplates();
    expect(templates).toHaveLength(17);
  });

  it("returns templates without file contents", () => {
    const templates = listTemplates();
    for (const t of templates) {
      expect(t).not.toHaveProperty("files");
      expect(t).toHaveProperty("id");
      expect(t).toHaveProperty("name");
      expect(t).toHaveProperty("description");
      expect(t).toHaveProperty("category");
      expect(t).toHaveProperty("icon");
    }
  });

  it("includes templates from every category", () => {
    const templates = listTemplates();
    const categories = new Set(templates.map((t) => t.category));
    expect(categories).toContain("frontend");
    expect(categories).toContain("fullstack");
    expect(categories).toContain("backend");
    expect(categories).toContain("utility");
  });

  it("has unique IDs for all templates", () => {
    const templates = listTemplates();
    const ids = templates.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("empty template", () => {
  it("is listed in the utility category", () => {
    const meta = listTemplates().find((t) => t.id === "empty");
    expect(meta).toBeDefined();
    expect(meta!.category).toBe("utility");
  });

  it("ships only a README and nothing else", () => {
    const t = getTemplate("empty")!;
    expect(Object.keys(t.files)).toEqual(["README.md"]);
    expect(t.files["README.md"]).toContain("# My Project");
    expect(t.files["package.json"]).toBeUndefined();
    expect(t.files["shipit.yaml"]).toBeUndefined();
    expect(t.files["docker-compose.yml"]).toBeUndefined();
  });
});

describe("getTemplate", () => {
  it("returns a template by ID", () => {
    const t = getTemplate("react-vite-ts");
    expect(t).toBeDefined();
    expect(t!.name).toBe("React + Vite");
    expect(t!.files).toBeDefined();
    expect(Object.keys(t!.files).length).toBeGreaterThan(0);
  });

  it("returns undefined for unknown ID", () => {
    expect(getTemplate("nonexistent")).toBeUndefined();
  });

  it("every template's compose file passes the raw gate and the resolved validation", () => {
    const workspaceDir = "/workspace/sessions/s1/workspace";
    const project = "shipit-s1";
    for (const id of [...listTemplates().map((t) => t.id), OPS_TEMPLATE_ID]) {
      const compose = getTemplate(id)!.files["docker-compose.yml"];
      if (!compose) continue;
      const ops = id === OPS_TEMPLATE_ID;
      const opts = { dockerSocket: ops, trustedOpsProxy: ops };
      expect(() => parseComposeContent(compose, opts), id).not.toThrow();
      const model = fakeResolvedModel(compose, { workspaceDir, project });
      expect(() => validateResolvedModel(model, { ...opts, project, workspaceDir }), id).not.toThrow();
    }
  });

  it("resolves the ops template by id but hides it from listTemplates()", () => {
    const ops = getTemplate(OPS_TEMPLATE_ID);
    expect(ops).toBeDefined();
    expect(ops!.category).toBe("utility");
    expect(listTemplates().some((t) => t.id === OPS_TEMPLATE_ID)).toBe(false);
  });

  it("ops template embeds the proxy compose + allow-listed journal host mounts", () => {
    const ops = getTemplate(OPS_TEMPLATE_ID)!;
    expect(Object.keys(ops.files)).toEqual(
      expect.arrayContaining([
        "README.md",
        "shipit.yaml",
        "docker-compose.yml",
        "prompts/investigate-loop.md",
        "prompts/diagnose-stuck-session.md",
        "prompts/daily-health.md",
        "prompts/verify-ops-access.md",
        "prompts/remediate-shipit-bug.md",
        "prompts/read-session-logs.md",
        "prompts/read-session-transcript.md",
      ]),
    );
    expect(ops.files["prompts/remediate-shipit-bug.md"]).toContain("shipit source status");
    expect(ops.files["prompts/remediate-shipit-bug.md"]).toContain("--shipit-source");
    expect(ops.files["prompts/read-session-logs.md"]).toContain("shipit session logs");
    expect(ops.files["prompts/read-session-logs.md"]).toContain("broadcastLog");
    expect(ops.files["prompts/diagnose-stuck-session.md"]).toContain("shipit session logs");
    expect(ops.files["prompts/trace-a-pr.md"]).toContain("shipit session logs");
    expect(ops.files["README.md"]).toContain("shipit session logs");
    const pointToTranscriptRecipe = ["README.md", "prompts/trace-a-pr.md", "prompts/read-session-logs.md"];
    for (const file of [...pointToTranscriptRecipe, "prompts/read-session-transcript.md"]) {
      expect(ops.files[file], file).toContain("shipit session transcript");
    }
    for (const file of pointToTranscriptRecipe) {
      expect(ops.files[file], file).toContain("prompts/read-session-transcript.md");
    }
    expect(ops.files["docker-compose.yml"]).toContain("docker-socket-proxy");
    expect(ops.files["docker-compose.yml"]).toContain(`image: ${TRUSTED_OPS_PROXY_IMAGE}\n`);
    expect(ops.files["docker-compose.yml"]).toContain("x-shipit-preview: auto");
    expect(ops.files["docker-compose.yml"]).toContain("x-shipit-depends-on-install: false");
    expect(ops.files["docker-compose.yml"]).toContain("/var/run/docker.sock:/var/run/docker.sock:ro");
    expect(ops.files["docker-compose.yml"]).toContain("POST: 0");
    expect(ops.files["shipit.yaml"]).toContain("docker-socket: true");
    expect(ops.files["shipit.yaml"]).toContain("x-shipit-host-mounts");
    expect(ops.files["shipit.yaml"]).toContain("/var/log/journal");
    expect(ops.files["shipit.yaml"]).not.toContain("docker.sock");
  });

  it("returns template with files for every known template", () => {
    const templates = listTemplates();
    for (const meta of templates) {
      const full = getTemplate(meta.id);
      expect(full).toBeDefined();
      expect(Object.keys(full!.files).length).toBeGreaterThan(0);
    }
  });

  // Native watching works across the session and service containers (planning#634).
  it("ships no polling file watcher in any template", () => {
    const polling = listTemplates().flatMap((meta) =>
      Object.entries(getTemplate(meta.id)!.files)
        .filter(([, content]) => /usePolling|WATCHPACK_POLLING|CHOKIDAR_USEPOLLING/.test(content))
        .map(([file]) => `${meta.id}/${file}`),
    );

    expect(polling).toEqual([]);
  });

  it("gives the Next.js template what `next dev` would otherwise install or rewrite on its first start (planning#638)", () => {
    const files = getTemplate("nextjs")!.files;
    const pkg = JSON.parse(files["package.json"]!) as { devDependencies: Record<string, string> };
    const tsconfig = JSON.parse(files["tsconfig.json"]!) as { include: string[] };

    expect(Object.keys(pkg.devDependencies)).toEqual(
      expect.arrayContaining(["typescript", "@types/react", "@types/node"]),
    );
    expect(tsconfig.include).toContain(".next/types/**/*.ts");
  });
});

// Each of these passed review and then misled an agent on a real host (docs/128).
describe("ops recipes run as written on any install", () => {
  const texts: Record<string, string> = {
    ...getTemplate(OPS_TEMPLATE_ID)!.files,
    "shipit-docs/ops-session.md": fs.readFileSync(new URL("../shipit-docs/ops-session.md", import.meta.url), "utf-8"),
    "prompts/ops-session.md": fs.readFileSync(new URL("./prompts/ops-session.md", import.meta.url), "utf-8"),
  };

  it("names no orchestrator container, because the name comes from the install's Compose project", () => {
    for (const [file, text] of Object.entries(texts)) expect(text, file).not.toMatch(/\bshipit(-\w+)?-shipit-1\b/);
  });

  // The orchestrator's output is in the journal only with Docker's journald logging driver, which
  // no stack sets, and its warnings and errors are on stderr.
  it("reads ShipIt's own lines from the orchestrator's log, with stderr, and not from the journal", () => {
    const greps = Object.entries(texts).flatMap(([file, text]) =>
      text.split("\n").filter((line) => /\|\s*grep\b/.test(line)).map((line) => ({ file, line })));
    const journal = greps.filter(({ line }) => /\bjournalctl\b/.test(line));
    const logs = greps.filter(({ line }) => /\bdocker logs\b/.test(line));
    expect(journal.length).toBeGreaterThan(0);
    expect(logs.length).toBeGreaterThan(0);
    for (const { file, line } of journal) expect(line, file).not.toMatch(/LOOP DETECTED|<session-id>/);
    for (const { file, line } of logs) expect(line, file).toMatch(/\s2>&1\s*\|/);
  });

  it("gives every `docker events` call a window that ends and is not empty", () => {
    // Docker reads a bare duration as that long before now.
    const secondsAgo = (value: string | undefined): number | undefined => {
      const m = /^(\d+)([smh])$/.exec(value ?? "");
      return m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"] : undefined;
    };
    // Up to the end of the command: a pipe, a closing backtick or a trailing comment.
    const calls = Object.entries(texts).flatMap(([file, text]) =>
      [...text.matchAll(/docker events\b[^\n`|#]*/g)].map(([call]) => ({ file, call })));
    const windowed = calls.filter(({ call }) => /--(since|until)\b/.test(call));
    expect(windowed.length).toBeGreaterThan(0);
    for (const { file, call } of windowed) {
      const since = secondsAgo(/--since\s+(\S+)/.exec(call)?.[1]);
      const until = secondsAgo(/--until\s+(\S+)/.exec(call)?.[1]);
      expect(until, `${file}: \`${call}\` never returns`).toBeDefined();
      expect(since, `${file}: \`${call}\` covers no time`).toBeGreaterThan(until!);
    }
  });

  // docs/305-ssh-hosts req 6: an ops session can hold SSH grants, so a "no SSH" line contradicts them.
  it("never tells the agent it has no SSH, because an ops session can be granted destinations", () => {
    for (const [file, text] of Object.entries(texts)) expect(text, file).not.toMatch(/\bno SSH\b/i);
  });

  it("checks for leaked host directories by mount point, not by any text on the line", () => {
    const awk = /mount \| awk '([^']+)'/.exec(texts["prompts/verify-ops-access.md"])?.[1];
    expect(awk, "the leak check of verify-ops-access.md").toBeDefined();
    const leaked = [
      "/dev/sda1 on /root type ext4 (ro)",
      "/dev/sda1 on /home/operator type ext4 (ro)",
      "/dev/sda1 on /var/lib/docker type ext4 (ro)",
    ];
    const harmless = [
      // Docker Desktop: the unanchored pattern matched /run/rootfs.upper.
      "overlay on /usr/sbin/docker-init type overlay (ro,lowerdir=/tmp/docker-desktop-root-ro,upperdir=/run/rootfs.upper)",
      "overlay on / type overlay (rw,lowerdir=/var/lib/docker/overlay2/l/ABC,upperdir=/var/lib/docker/overlay2/x/diff)",
      "/dev/sdb on /var/log/journal type ext4 (ro)",
    ];
    const out = execFileSync("awk", [awk!], { input: [...leaked, ...harmless].join("\n"), encoding: "utf-8" });
    expect(out.trim().split("\n")).toEqual(leaked);
  });
});

describe("applyTemplate", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes template files to the target directory", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-template-test-"));
    const template = getTemplate("react-vite-ts")!;

    const written = await applyTemplate(template, tmpDir);

    expect(written).toContain("package.json");
    expect(written).toContain("src/App.tsx");
    expect(written).toContain("index.html");

    const pkg = fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8");
    expect(pkg).toContain("react");

    const app = fs.readFileSync(path.join(tmpDir, "src/App.tsx"), "utf-8");
    expect(app).toContain("App");
  });

  it("creates nested directories as needed", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-template-test-"));
    const template = getTemplate("nextjs")!;

    await applyTemplate(template, tmpDir);

    expect(fs.existsSync(path.join(tmpDir, "src/app/layout.tsx"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "src/app/page.tsx"))).toBe(true);
  });

  it("returns all written file paths", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-template-test-"));
    const template = getTemplate("vanilla-vite")!;

    const written = await applyTemplate(template, tmpDir);

    expect(written).toEqual(expect.arrayContaining(Object.keys(template.files)));
    expect(written.length).toBe(Object.keys(template.files).length);
  });

  it("writes correct content for static-html template (no package.json)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-template-test-"));
    const template = getTemplate("static-html")!;

    await applyTemplate(template, tmpDir);

    expect(fs.existsSync(path.join(tmpDir, "package.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "index.html"))).toBe(true);

    const html = fs.readFileSync(path.join(tmpDir, "index.html"), "utf-8");
    expect(html).toContain("<!DOCTYPE html>");
  });

  it("applies every template without error", async () => {
    const templates = listTemplates();
    for (const meta of templates) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-template-all-"));
      const template = getTemplate(meta.id)!;
      const written = await applyTemplate(template, tmpDir);
      expect(written.length).toBeGreaterThan(0);

      for (const filePath of written) {
        expect(fs.existsSync(path.join(tmpDir, filePath))).toBe(true);
      }

      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Python templates (docs/168)", () => {
  const PY_IDS = ["streamlit", "fastapi", "gradio", "dash"] as const;

  it("registers all four Python starters", () => {
    const ids = new Set(listTemplates().map((t) => t.id));
    for (const id of PY_IDS) expect(ids.has(id)).toBe(true);
  });

  it("has no package.json (so generatePackageLock is skipped at call sites)", () => {
    for (const id of PY_IDS) {
      const t = getTemplate(id)!;
      expect(t.files["package.json"]).toBeUndefined();
      expect(t.files["requirements.txt"]).toBeDefined();
    }
  });

  it("scaffolds a self-installing preview service, not an agent.install pip step", () => {
    for (const id of PY_IDS) {
      const t = getTemplate(id)!;
      const compose = t.files["docker-compose.yml"];
      expect(compose).toContain("python -m venv .venv");
      expect(compose).toContain(".venv/bin/pip install");
      const bindsAllInterfaces = [compose, t.files["app.py"], t.files["streamlit_app.py"]]
        .filter(Boolean)
        .some((src) => src!.includes("0.0.0.0"));
      expect(bindsAllInterfaces).toBe(true);
      expect(compose).toContain("x-shipit-depends-on-install: false");
      expect(t.files["shipit.yaml"]).not.toContain("install:");
    }
  });

  it("Streamlit runs headless on its default port", () => {
    const compose = getTemplate("streamlit")!.files["docker-compose.yml"];
    expect(compose).toContain("--server.headless true");
    expect(compose).toContain("8501:8501");
    expect(compose).toContain("--server.enableCORS false");
    expect(compose).toContain("--server.enableXsrfProtection false");
  });
});

describe("Node templates keep dependency installs single-writer", () => {
  const nodeServiceTemplates = [...listTemplates().map((t) => t.id), OPS_TEMPLATE_ID]
    .map((id) => getTemplate(id)!)
    .filter((t) => t.files["package.json"] && t.files["docker-compose.yml"]);

  it("covers every Node template that ships a compose service", () => {
    expect(nodeServiceTemplates.map((t) => t.id).sort()).toEqual([
      "astro",
      "express-ts",
      "fastify-ts",
      "hono-ts",
      "nextjs",
      "react-tailwind-vite-ts",
      "react-vite-ts",
      "svelte-vite-ts",
      "vanilla-vite",
      "vue-vite-ts",
    ]);
  });

  for (const t of nodeServiceTemplates) {
    it(`${t.id}: installs from agent.install only, never the compose command`, () => {
      const services = (parseYaml(t.files["docker-compose.yml"]!) as ComposeShape).services ?? {};
      expect(Object.keys(services).length).toBeGreaterThan(0);

      for (const [name, svc] of Object.entries(services)) {
        expect({ [name]: svc.command }).toEqual({ [name]: "npm run dev" });

        const preview = svc["x-shipit-preview"] ?? (svc.ports?.length ? "auto" : "manual");
        expect({ [name]: preview }).toEqual({ [name]: "auto" });
        expect({ [name]: svc["x-shipit-depends-on-install"] ?? true }).toEqual({ [name]: true });
      }

      const shipitYaml = parseYaml(t.files["shipit.yaml"]!) as ShipitYamlShape;
      expect(shipitYaml.agent?.install).toContain("npm install");
    });
  }
});

describe("templates that build with tsc", () => {
  const REPO_TYPES = path.resolve(import.meta.dirname, "../../../node_modules/@types/node");
  const tscTemplates = listTemplates().map((t) => getTemplate(t.id)!).filter((t) => {
    const manifest = t.files["package.json"];
    return manifest && (JSON.parse(manifest) as { scripts?: { build?: string } }).scripts?.build === "tsc";
  });
  let dir: string;
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it.each(tscTemplates)("$id compiles with only the packages it declares", (t) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "template-build-"));
    for (const [name, content] of Object.entries(t.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    const { devDependencies } = JSON.parse(t.files["package.json"]!) as { devDependencies: Record<string, string> };
    // @types/express depends on @types/node.
    if (devDependencies["@types/node"] || devDependencies["@types/express"]) {
      fs.mkdirSync(path.join(dir, "node_modules/@types"), { recursive: true });
      fs.symlinkSync(REPO_TYPES, path.join(dir, "node_modules/@types/node"));
    }
    const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, "tsconfig.json"), { noEmit: true }, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {},
    })!;
    const program = ts.createProgram(config.fileNames, config.options, {
      ...ts.createCompilerHost(config.options), getCurrentDirectory: () => dir,
    });
    // The frameworks are not installed here: an unresolved import, and the implicit `any`s it leaves.
    const errors = ts.getPreEmitDiagnostics(program).filter((d) => d.code !== 2307 && d.code !== 7006);
    expect(errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
  });
});

describe("generatePackageLock", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("respects an existing lockfile (no regeneration)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lockfile-test-"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "x" }));
    const lock = path.join(tmpDir, "package-lock.json");
    fs.writeFileSync(lock, '{"sentinel":true}');

    await generatePackageLock(tmpDir);
    expect(JSON.parse(fs.readFileSync(lock, "utf-8"))).toEqual({ sentinel: true });
  });
});
