import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerUpdateRoutes } from "./api-routes-updates.js";
import { findSetting } from "../shared/settings-catalogue/index.js";
import type * as ReleaseChannelModule from "./release-channel.js";

const channel = vi.hoisted(() => ({ readChannelOutcome: vi.fn() }));

vi.mock("./release-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ReleaseChannelModule>()),
  readChannelOutcome: channel.readChannelOutcome,
}));

const credentialStore = { getUpdateNotice: () => undefined } as never;

async function get() {
  const app = Fastify();
  await registerUpdateRoutes(app, { sseBroadcast: () => {}, credentialStore, version: undefined });
  const res = await app.inject({ method: "GET", url: "/api/updates/channel" });
  await app.close();
  return res;
}

beforeEach(() => {
  channel.readChannelOutcome.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => { vi.restoreAllMocks(); });

describe("GET /api/updates/channel", () => {
  it("answers the stored channel under the field the declaration names", async () => {
    channel.readChannelOutcome.mockResolvedValue({ ok: true, channel: "stable" });

    const res = await get();

    const store = findSetting("advanced.releaseChannel")!.store as { path: string; bodyField: string };
    expect(store.path).toBe("/api/updates/channel");
    expect(res.statusCode).toBe(200);
    expect(res.json()[store.bodyField]).toBe("stable");
  });

  it("refuses rather than answering the default when the channel cannot be read", async () => {
    channel.readChannelOutcome.mockResolvedValue({ ok: false, error: new Error("EACCES") });

    const res = await get();

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toContain("EACCES");
  });
});
