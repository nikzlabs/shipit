import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerUpdateRoutes } from "../api-routes-updates.js";
import { versionAnchor } from "./update-notice.js";
import { proposalFixture, type ProposalFixture } from "./settings-proposal-test-helpers.js";
import { proposeSettingChange } from "./settings-propose.js";
import { resolveSettingsProposal } from "./settings-decision.js";
import type * as UpdatesModule from "./updates.js";
import { ServiceError } from "./types.js";

// The channel write lands before `checkForUpdates` runs, so a failed check must not read as a refused
// change (docs/299-agent-settings-access req 4, plan.md → "Saved" has to mean saved). Separate file:
// only these tests mock updates.js.

const updates = vi.hoisted(() => ({
  writeReleaseChannel: vi.fn<(channel: string) => Promise<void>>(),
  checkForUpdates: vi.fn(),
}));

vi.mock("./updates.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdatesModule>()),
  writeReleaseChannel: updates.writeReleaseChannel,
  checkForUpdates: updates.checkForUpdates,
}));

let fx: ProposalFixture;

beforeEach(() => {
  fx = proposalFixture();
  // The real pair is a file written and then read back, so the mocked write
  // moves what the fixture's reader answers. Without that the apply's read-back
  // sees the old channel and reports the change as `partial` — correctly, since
  // a write that stores nothing is exactly what it is there to catch.
  updates.writeReleaseChannel.mockReset().mockImplementation(async (channel: string) => {
    fx.setReleaseChannel(channel);
  });
  updates.checkForUpdates.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fx.close();
});

async function decideChannel(): Promise<{ phase: string; outcome?: string; outcomeDetail?: string }> {
  const card = await proposeSettingChange(fx.deps, fx.sessionId, {
    key: "advanced.releaseChannel",
    valueText: "edge",
    reason: "the user asked to follow edge",
  });
  const { card: resolved } = await resolveSettingsProposal(fx.deps, fx.sessionId, card.cardId, "apply");
  return resolved;
}

describe("switching the release channel", () => {
  it("reports the change as applied when the update check after it fails", async () => {
    updates.checkForUpdates.mockRejectedValue(
      new ServiceError(503, "Failed to fetch updates: could not resolve github.com"),
    );

    const card = await decideChannel();

    expect(updates.writeReleaseChannel).toHaveBeenCalledWith("edge");
    expect(card.phase).toBe("applied");
    expect(card.outcome).toContain("edge");
    expect(card.outcomeDetail).toMatch(/could not check for updates/i);
  });

  it("refuses when the write itself is refused, and nothing is claimed", async () => {
    updates.writeReleaseChannel.mockRejectedValue(
      new ServiceError(503, "Host repo not available at /host-repo"),
    );

    const card = await decideChannel();

    expect(card.phase).toBe("refused");
    expect(card.outcome).toContain("Host repo not available");
    expect(updates.checkForUpdates).not.toHaveBeenCalled();
  });

  it("reports applied with no reservation when the check succeeds", async () => {
    updates.checkForUpdates.mockResolvedValue({ available: false });

    const card = await decideChannel();

    expect(card.phase).toBe("applied");
    expect(card.outcomeDetail).toBeUndefined();
  });
});

describe("POST /api/updates/channel, which answers with an update status", () => {
  it("reports the write as done when the check that follows it fails, and records no result", async () => {
    updates.checkForUpdates.mockRejectedValue(
      new ServiceError(503, "Failed to fetch updates: could not resolve github.com"),
    );
    const app = Fastify();
    await registerUpdateRoutes(app, { sseBroadcast: () => {}, credentialStore: fx.credentialStore });

    const res = await app.inject({
      method: "POST",
      url: "/api/updates/channel",
      payload: { channel: "edge" },
    });
    await app.close();

    // The settings row reads the status code as "did the write land" (docs/308-data-driven-settings).
    expect(res.statusCode).toBe(200);
    expect(res.json().channel).toBe("edge");
    expect(res.json().checkError).toContain("Failed to fetch updates");
    expect(updates.writeReleaseChannel).toHaveBeenCalledWith("edge");
    // A check that did not run records nothing: the banner keeps saying nothing
    // is known until the next one succeeds.
    expect(fx.credentialStore.getUpdateNotice(versionAnchor(undefined))?.result).toBeUndefined();
  });
});
