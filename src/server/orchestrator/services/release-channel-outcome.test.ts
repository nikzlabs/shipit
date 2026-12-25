import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerUpdateRoutes } from "../api-routes-updates.js";
import { checkUpdatesAndRecord, updateNoticeDeps, versionAnchor } from "./update-notice.js";
import { FIXTURE_VERSION, proposalFixture, type ProposalFixture } from "./settings-proposal-test-helpers.js";
import { proposeSettingChange } from "./settings-propose.js";
import { resolveSettingsProposal } from "./settings-decision.js";
import type * as UpdatesModule from "./updates.js";
import { ServiceError } from "./types.js";

// The channel write lands before `checkForUpdates` runs, so a failed check must not read as a refused
// change (docs/299-agent-settings-access plan.md → "Saved" has to mean saved). Separate file:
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

  describe("the update notice of the old channel", () => {
    const anchor = versionAnchor(FIXTURE_VERSION);
    const notices = () => fx.broadcasts.filter((b) => b.event === "update_notice").map((b) => b.data);

    beforeEach(() => {
      fx.credentialStore.setUpdateNotice({
        anchor,
        lastCheckedAt: new Date().toISOString(),
        result: { available: true, latestVersion: "v9.9.9" },
      });
    });

    it("is replaced by what the check under the new channel found", async () => {
      updates.checkForUpdates.mockResolvedValue({ available: false, isDowngrade: false, latestVersion: "main @ abc" });

      await decideChannel();

      const result = { available: false, latestVersion: "main @ abc" };
      expect(notices()).toEqual([null, { ...result, dismissed: false }]);
      expect(fx.credentialStore.getUpdateNotice(anchor)?.result).toEqual(result);
    });

    it("is dropped when that check fails", async () => {
      updates.checkForUpdates.mockRejectedValue(new ServiceError(503, "Failed to fetch updates"));

      await decideChannel();

      expect(notices()).toEqual([null]);
      expect(fx.credentialStore.getUpdateNotice(anchor)?.result).toBeUndefined();
    });

    it("is dropped when a check of the old channel ends during the write", async () => {
      const old = { available: true, isDowngrade: false, latestVersion: "v9.9.9" } as UpdatesModule.UpdateStatus;
      updates.writeReleaseChannel.mockImplementation(async (channel: string) => {
        await checkUpdatesAndRecord({
          ...updateNoticeDeps({ ...fx.deps.operations, credentialStore: fx.credentialStore }),
          checkUpdates: () => Promise.resolve(old),
        });
        fx.setReleaseChannel(channel);
      });
      updates.checkForUpdates.mockRejectedValue(new ServiceError(503, "Failed to fetch updates"));

      await decideChannel();

      expect(notices().at(-1)).toBeNull();
      expect(fx.credentialStore.getUpdateNotice(anchor)?.result).toBeUndefined();
    });

    it("stays when the write is refused", async () => {
      updates.writeReleaseChannel.mockRejectedValue(new ServiceError(503, "Host repo not available"));

      await decideChannel();

      expect(notices()).toEqual([]);
      expect(fx.credentialStore.getUpdateNotice(anchor)?.result?.latestVersion).toBe("v9.9.9");
    });
  });
});

describe("POST /api/updates/channel, which answers with an update status", () => {
  it("reports the write as done when the check that follows it fails, and records no result", async () => {
    updates.checkForUpdates.mockRejectedValue(
      new ServiceError(503, "Failed to fetch updates: could not resolve github.com"),
    );
    const app = Fastify();
    await registerUpdateRoutes(app, {
      sseBroadcast: () => {}, credentialStore: fx.credentialStore, version: undefined,
    });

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
    expect(fx.credentialStore.getUpdateNotice(versionAnchor(undefined))?.result).toBeUndefined();
  });

  it("fetches once and records what it found", async () => {
    updates.checkForUpdates.mockResolvedValue({ available: true, isDowngrade: false, latestVersion: "v2.0.0" });
    const app = Fastify();
    await registerUpdateRoutes(app, {
      sseBroadcast: () => {}, credentialStore: fx.credentialStore, version: FIXTURE_VERSION,
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/updates/channel",
      payload: { channel: "edge" },
    });
    await app.close();

    expect(res.json().latestVersion).toBe("v2.0.0");
    expect(updates.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(fx.credentialStore.getUpdateNotice(versionAnchor(FIXTURE_VERSION))?.result)
      .toEqual({ available: true, latestVersion: "v2.0.0" });
  });
});
