import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PreviewRelayCredentials } from "./preview-relay-credentials.js";

describe("PreviewRelayCredentials", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-key-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("gives each session its own password, and the same one after a restart", () => {
    const credentials = new PreviewRelayCredentials(dir);
    const a = credentials.password("a");
    expect(a).toMatch(/^[\w-]{43}$/);
    expect(credentials.password("b")).not.toBe(a);
    expect(new PreviewRelayCredentials(dir).password("a")).toBe(a);
  });

  it("differs between installations", () => {
    const other = fs.mkdtempSync(path.join(dir, "other-"));
    expect(new PreviewRelayCredentials(other).password("a")).not.toBe(new PreviewRelayCredentials(dir).password("a"));
  });

  it("keeps the key readable by ShipIt only, and replaces a damaged one", () => {
    const file = path.join(dir, ".preview-relay-key");
    fs.writeFileSync(file, "short");
    const password = new PreviewRelayCredentials(dir).password("a");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(new PreviewRelayCredentials(dir).password("a")).toBe(password);
  });
});
