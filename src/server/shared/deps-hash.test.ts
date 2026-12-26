import { afterEach, beforeEach, describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeDepsHash,
  computeInstallDepsHash,
  depInputsForCommand,
  hasInstallLifecycleScript,
  resolveDepsHashInputs,
} from "./deps-hash.js";

describe("depInputsForCommand — allowlist", () => {
  it("recognizes bare npm install / ci / i", () => {
    expect(depInputsForCommand("npm install")).toEqual(["package.json", "package-lock.json"]);
    expect(depInputsForCommand("npm ci")).toEqual(["package.json", "package-lock.json"]);
    expect(depInputsForCommand("npm i")).toEqual(["package.json", "package-lock.json"]);
  });

  it("tolerates common npm flags", () => {
    expect(depInputsForCommand("npm ci --no-audit --no-fund --prefer-offline")).toEqual([
      "package.json",
      "package-lock.json",
    ]);
  });

  it("recognizes pnpm / yarn / uv pure installs", () => {
    expect(depInputsForCommand("pnpm install --frozen-lockfile")).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(depInputsForCommand("yarn install --immutable")).toEqual(["package.json", "yarn.lock"]);
    expect(depInputsForCommand("yarn")).toEqual(["package.json", "yarn.lock"]);
    expect(depInputsForCommand("uv sync --frozen")).toEqual(["pyproject.toml", "uv.lock"]);
  });

  it("recognizes pip install -r in its several spellings", () => {
    expect(depInputsForCommand("pip install -r requirements.txt")).toEqual(["requirements.txt"]);
    expect(depInputsForCommand("pip3 install --requirement reqs/base.txt --no-cache-dir")).toEqual([
      "reqs/base.txt",
    ]);
    expect(depInputsForCommand("pip install -rrequirements.txt")).toEqual(["requirements.txt"]);
    expect(depInputsForCommand("pip install -r a.txt -r b.txt")).toEqual(["a.txt", "b.txt"]);
  });

  it("recognizes uv venv / python3 -m venv as input-free (→ [], does not disable content path)", () => {
    expect(depInputsForCommand("uv venv")).toEqual([]);
    expect(depInputsForCommand("uv venv .venv")).toEqual([]);
    expect(depInputsForCommand("python3 -m venv .venv")).toEqual([]);
    expect(depInputsForCommand("python -m venv")).toEqual([]);
  });

  it("recognizes uv pip install -r and uv pip sync <file>", () => {
    expect(depInputsForCommand("uv pip install -r requirements.txt")).toEqual(["requirements.txt"]);
    expect(depInputsForCommand("uv pip install -r requirements.txt --no-cache-dir")).toEqual([
      "requirements.txt",
    ]);
    expect(depInputsForCommand("uv pip sync requirements.txt")).toEqual(["requirements.txt"]);
  });

  it.each([
    "npm ci --prefix=frontend",
    "npm --prefix=frontend ci",
    "npm ci -C=frontend",
    "npm ci -prefix=frontend",
    "npm ci --prefi=frontend",
    "pnpm install --config.lockfile-dir=frontend",
    "pnpm install --config.lockfileDir=frontend",
    "npm ci --C=frontend",
    "pnpm install --dir=pkg",
    "pnpm install -Cpkg",
    "pnpm install --lockfile-dir=pkg",
    "yarn --cwd=pkg",
    "yarn install --cwd=pkg",
    "uv sync --project=api",
    "uv sync --directory=api",
    "uv pip install --directory=api -r requirements.txt",
    "pip install -r requirements.txt --editable=.",
    "pip install -r requirements.txt -e.",
    "uv pip sync --directory requirements base.txt",
  ])("rejects an install of another directory in the --flag=value form: %s", (command) => {
    expect(depInputsForCommand(command)).toBeNull();
  });

  it("keeps the --flag=value forms that leave the inputs as they are", () => {
    for (const flag of ["--prefix=.", "--prefix=./", "-C=.", "-cache=./npm-cache", "-color=false"]) {
      expect(depInputsForCommand(`npm ci ${flag}`), flag).toEqual(["package.json", "package-lock.json"]);
    }
    expect(depInputsForCommand("uv sync --project=.")).toEqual(["pyproject.toml", "uv.lock"]);
    expect(depInputsForCommand("npm ci --loglevel=error")).toEqual(["package.json", "package-lock.json"]);
    expect(depInputsForCommand("pip install --prefix=/usr/local -r requirements.txt")).toEqual(["requirements.txt"]);
  });

  it.each([
    "pip install -r requirements.txt --constraint=pins.txt",
    "pip install -r requirements.txt -cpins.txt",
    "uv pip sync requirements.txt --constraints=pins.txt",
    "uv pip install -r requirements.txt --overrides=pins.txt",
    "uv pip install -r requirements.txt --excludes=exclude.txt",
    "uv pip install --group=dev -r requirements.txt",
    "uv pip install -r=requirements.txt",
    "uv pip install -r requirements.txt -bpins.txt",
    "pip install -r requirements.txt --const=pins.txt",
  ])("rejects an option that names another input, as its spaced form is: %s", (command) => {
    expect(depInputsForCommand(command)).toBeNull();
  });

  it("rejects non-pure / unrecognized commands (→ null, commit-only)", () => {
    expect(depInputsForCommand("npm install lodash")).toBeNull();
    expect(depInputsForCommand("npm run build")).toBeNull();
    expect(depInputsForCommand("yarn add react")).toBeNull();
    expect(depInputsForCommand("pip install flask")).toBeNull();
    expect(depInputsForCommand("pip install")).toBeNull();
    expect(depInputsForCommand("uv pip install foo")).toBeNull();
    expect(depInputsForCommand("uv pip install")).toBeNull();
    expect(depInputsForCommand("python3 app.py")).toBeNull();
    expect(depInputsForCommand("npx prisma generate")).toBeNull();
    expect(depInputsForCommand("./build.sh")).toBeNull();
    expect(depInputsForCommand("")).toBeNull();
  });
});

describe("resolveDepsHashInputs — override vs default vs fallback", () => {
  it("uses the command-derived union when no override is set", () => {
    expect(resolveDepsHashInputs(["npm ci"], null)).toEqual(["package.json", "package-lock.json"]);
  });

  it("returns null when ANY command is not a recognized pure install", () => {
    expect(resolveDepsHashInputs(["npm ci", "npx prisma generate"], null)).toBeNull();
  });

  it("keeps content-keying when a venv-creation step precedes a recognized install (live canary)", () => {
    expect(
      resolveDepsHashInputs(["uv venv .venv", "uv pip install -r requirements.txt"], null),
    ).toEqual(["requirements.txt"]);
  });

  it("returns null when the command list is empty", () => {
    expect(resolveDepsHashInputs([], null)).toBeNull();
  });

  it("an explicit install-inputs override replaces the default and opts back in", () => {
    expect(resolveDepsHashInputs(["npm run setup"], ["package.json", "prisma/schema.prisma"])).toEqual([
      "package.json",
      "prisma/schema.prisma",
    ]);
  });

  it("an explicit empty override yields [] (content-keying effectively off)", () => {
    expect(resolveDepsHashInputs(["npm ci"], [])).toEqual([]);
  });
});

describe("resolveDepsHashInputs — pnpm-workspace.yaml is never droppable (docs/276 section 5)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "depshash-pnpm-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function pnpmRepo(): void {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@12.4.1" }));
  }

  it("adds it to a custom install-inputs list that omitted it", () => {
    pnpmRepo();
    expect(resolveDepsHashInputs(["pnpm run setup"], ["package.json"], dir)).toEqual([
      "package.json",
      "pnpm-workspace.yaml",
    ]);
  });

  it("does not duplicate it when the list already names it", () => {
    pnpmRepo();
    const inputs = ["package.json", "pnpm-workspace.yaml"];
    expect(resolveDepsHashInputs(["pnpm run setup"], inputs, dir)).toEqual(inputs);
  });

  it("respects an explicit empty install-inputs, rather than making it approvals-only", () => {
    pnpmRepo();
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "onlyBuiltDependencies: []\n");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    expect(resolveDepsHashInputs(["pnpm run setup"], [], dir)).toEqual([]);
    // Content-keying stays off, so the marker cannot skip on a hash at all.
    expect(computeInstallDepsHash(dir, ["pnpm run setup"], [])).toBeNull();
  });

  it("leaves a non-pnpm repo's custom list untouched", () => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: "npm@11.0.0" }));
    expect(resolveDepsHashInputs(["npm run setup"], ["package.json"], dir)).toEqual(["package.json"]);
  });

  it("changes the install hash when a custom-input pnpm repo edits its build approvals", () => {
    pnpmRepo();
    const custom = ["package.json"];
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "onlyBuiltDependencies: []\n");
    const before = computeInstallDepsHash(dir, ["pnpm run setup"], custom);
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "onlyBuiltDependencies:\n  - esbuild\n");
    const after = computeInstallDepsHash(dir, ["pnpm run setup"], custom);
    expect(before).not.toBeNull();
    expect(after).not.toBe(before);
  });
});

describe("computeDepsHash + computeInstallDepsHash", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "depshash-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is deterministic and order-independent across input ordering", () => {
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
    fs.writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3}');
    const a = computeDepsHash(dir, ["package.json", "package-lock.json"]);
    const b = computeDepsHash(dir, ["package-lock.json", "package.json"]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("changes when a dep file's content changes (busts the skip)", () => {
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
    const before = computeDepsHash(dir, ["package.json"]);
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x","dependencies":{"left-pad":"1"}}');
    const after = computeDepsHash(dir, ["package.json"]);
    expect(after).not.toBe(before);
  });

  it("changes when a previously-absent lockfile appears", () => {
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
    const before = computeDepsHash(dir, ["package.json", "package-lock.json"]);
    fs.writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3}');
    const after = computeDepsHash(dir, ["package.json", "package-lock.json"]);
    expect(after).not.toBe(before);
  });

  it("returns null when NONE of the input files exist", () => {
    expect(computeDepsHash(dir, ["package.json", "package-lock.json"])).toBeNull();
  });

  it("computeInstallDepsHash gates on the command allowlist", () => {
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
    expect(computeInstallDepsHash(dir, ["npm install"], null)).not.toBeNull();
    expect(computeInstallDepsHash(dir, ["npm run build"], null)).toBeNull();
    expect(computeInstallDepsHash(dir, ["npm run build"], ["package.json"])).not.toBeNull();
  });
});

describe("requirement files that a requirements file includes", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "depshash-pip-"));
    fs.mkdirSync(path.join(dir, "requirements"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (rel: string, text: string): void => fs.writeFileSync(path.join(dir, rel), text);

  it.each([
    ["pip install -r requirements/dev.txt", "-r base.txt"],
    ["pip3 install -r requirements/dev.txt", "-rbase.txt  # shared"],
    ["uv pip install -r requirements/dev.txt", "--requirement=base.txt"],
    ["uv pip sync requirements/dev.txt", "--requirement ./base.txt"],
    ["uv pip install -r requirements/dev.txt", "-r=base.txt"],
    ["pip install -r requirements/dev.txt", "-r base.txt  # shared\r"],
    ["pip install -r requirements/dev.txt", "--no-index -r base.txt"],
    ["pip install -r requirements/dev.txt", "# pip install \\\n-r base.txt"],
    ["pip install -r requirements/dev.txt", "--requirem=base.txt"],
    ["pip install -r requirements/dev.txt", "-c \\\n  base.txt"],
    ["pip install -r requirements/dev.txt", "--constraint 'base.txt'"],
  ])("%s: %s changes the hash with the included file", (command, include) => {
    write("requirements/dev.txt", `pytest\n${include}\n`);
    write("requirements/base.txt", "flask==1\n");
    const before = computeInstallDepsHash(dir, [command], null);
    write("requirements/base.txt", "flask==2\n");
    const after = computeInstallDepsHash(dir, [command], null);
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("follows includes of includes once each, and leaves out a URL", () => {
    write("requirements/dev.txt", "-r base.txt\n-r https://example.test/r.txt\n# -r commented.txt\n");
    write("requirements/base.txt", "-r dev.txt\n-r ../pins.txt\n");
    write("pins.txt", "flask==1\n");
    expect(resolveDepsHashInputs(["pip install -r requirements/dev.txt"], null, dir))
      .toEqual(["requirements/dev.txt", "requirements/base.txt", "pins.txt"]);
  });

  it.each([`-r $\{DEP}.txt`, "-r /workspace/base.txt", "-c ../../outside.txt", "-r base.txt --no-index", "-r file:///r.txt", "\0\n-r base.txt"])(
    "has no key for an include it cannot read: %s", (include) => {
      write("requirements/base.txt", "flask==1\n");
      write("requirements/dev.txt", `${include}\n`);
      expect(computeInstallDepsHash(dir, ["pip install -r requirements/dev.txt"], null)).toBeNull();
    },
  );

  it("lists a file the command names before it exists", () => {
    expect(resolveDepsHashInputs(["pip install -r requirements.txt"], null, dir)).toEqual(["requirements.txt"]);
  });

  it("counts the metadata of an editable project, and nothing for one from a URL", () => {
    // pip takes these paths from the working directory, not from the file's.
    write("requirements/dev.txt", "-e .[dev]\n--editable ./lib\n-e git+https://example.test/x.git#egg=x\n");
    expect(resolveDepsHashInputs(["pip install -r requirements/dev.txt"], null, dir)).toEqual([
      "requirements/dev.txt",
      "pyproject.toml", "setup.py", "setup.cfg",
      "lib/pyproject.toml", "lib/setup.py", "lib/setup.cfg",
    ]);
  });
});

describe("hasInstallLifecycleScript", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (pkg: unknown): void =>
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));

  it.each(["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish"])(
    "detects %s — an install RUNS it, so its output is not a function of the hashed inputs",
    (script) => {
      write({ name: "x", scripts: { [script]: "node scripts/build.js" } });
      expect(hasInstallLifecycleScript(dir)).toBe(true);
    },
  );

  it("ignores scripts an install does NOT run", () => {
    write({ name: "x", scripts: { build: "tsc", test: "vitest", start: "node ." } });
    expect(hasInstallLifecycleScript(dir)).toBe(false);
  });

  it("an empty script value is not a lifecycle script", () => {
    write({ name: "x", scripts: { postinstall: "" } });
    expect(hasInstallLifecycleScript(dir)).toBe(false);
  });

  it.each([
    ["no package.json at all", null],
    ["no scripts block", { name: "x" } as unknown],
    ["a non-object scripts value", { name: "x", scripts: "nope" } as unknown],
  ])("reads %s as no — there is then no npm install to have a lifecycle", (_label, pkg) => {
    if (pkg !== null) write(pkg);
    expect(hasInstallLifecycleScript(dir)).toBe(false);
  });

  it("unparseable JSON reads as no rather than throwing", () => {
    fs.writeFileSync(path.join(dir, "package.json"), "{not json");
    expect(hasInstallLifecycleScript(dir)).toBe(false);
  });
});
