import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../shared/kill-child.js";

const SCRIPT = fileURLToPath(new URL("../../../docker/android-hot-reload.sh", import.meta.url));

/** Holds each build until `release-<n>` exists, and records the source that the build read. */
const GRADLEW = `#!/bin/sh
n=$(( $(ls "$CTL" | grep -c '^built-') + 1 ))
cp app/src/Main.kt "$CTL/built-$n"
while [ ! -e "$CTL/release-$n" ]; do sleep 0.02; done
`;

const ADB = `#!/bin/sh
case "$*" in
  connect*) echo connected ;;
  *getprop*) echo 1 ;;
esac
`;

describe("android-hot-reload.sh", () => {
  let dir: string;
  let ctl: string;
  let proc: ChildProcess;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "android-hot-reload-"));
    ctl = path.join(dir, "ctl");
    for (const sub of ["ctl", "bin", "app/src"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin/adb"), ADB, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "gradlew"), GRADLEW, { mode: 0o755 });
  });

  afterEach(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, "exit");
      killProcessTree(proc, "SIGKILL", { label: "android-hot-reload-test" });
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const edit = (text: string): void => fs.writeFileSync(path.join(dir, "app/src/Main.kt"), text);
  const built = (n: number): Promise<void> =>
    expect.poll(() => fs.existsSync(path.join(ctl, `built-${n}`)) && fs.readFileSync(path.join(ctl, `built-${n}`), "utf8"), { timeout: 10_000 })
      .toBe(`edit ${n}`);
  const release = (n: number): void => fs.writeFileSync(path.join(ctl, `release-${n}`), "");

  it("builds again for an edit made during a build, the first build included", async () => {
    edit("edit 1");
    proc = spawn("bash", [SCRIPT], {
      stdio: "ignore",
      env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, APP_DIR: dir, POLL_SECONDS: "0.05", CTL: ctl },
    });
    await built(1);
    edit("edit 2");
    release(1);
    await built(2);
    edit("edit 3");
    release(2);
    await built(3);
    release(3);
    // Many polls with no edit: nothing to build.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(fs.existsSync(path.join(ctl, "built-4"))).toBe(false);
  });
});
