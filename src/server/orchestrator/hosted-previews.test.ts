import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectInvalidShipitConfig } from "../shared/shipit-config-test-guard.js";
import { hostedPreviewsMessage, offeredHostedPreviews } from "./hosted-previews.js";
import type { SessionManager } from "./sessions.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-previews-"));
  fs.writeFileSync(path.join(dir, "shipit.yaml"), "hosted-previews:\n  planning:\n    url: https://p.example\n");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function message(trusted: boolean, remoteUrl = "https://github.com/o/r.git") {
  return hostedPreviewsMessage({ sessionId: "s1", sessionDir: dir }, {
    sessionManager: { get: () => ({ workspaceDir: dir, remoteUrl }) } as unknown as SessionManager,
    repoStore: { isTrusted: () => trusted },
  });
}

describe("hostedPreviewsMessage", () => {
  it("lists the apps of a trusted repository", () => {
    expect(message(true)).toEqual({
      type: "hosted_previews", sessionId: "s1", previews: [{ name: "planning", url: "https://p.example/" }],
    });
  });

  it("offers nothing before the repository is trusted", () => {
    expect(message(false)).toMatchObject({ previews: [] });
  });

  it("offers nothing in a session without a Preview tab", () => {
    const previews = [{ name: "a", url: "https://a.example/" }];
    expect(offeredHostedPreviews({ kind: "sandbox" }, previews)).toEqual([]);
    expect(offeredHostedPreviews({ kind: "ops" }, previews)).toEqual([]);
    expect(offeredHostedPreviews(undefined, previews)).toEqual(previews);
  });

  it("sends nothing while shipit.yaml is invalid, so the viewer keeps its list", () => {
    expectInvalidShipitConfig(() => fs.writeFileSync(path.join(dir, "shipit.yaml"), "hosted-previews: [\n"));
    expect(message(true)).toBeNull();
  });
});
