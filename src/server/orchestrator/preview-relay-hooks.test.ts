import { afterEach, describe, expect, it, vi } from "vitest";
import { isRelayNetworkHeld, notePreviewRelayChange, registerPreviewRelay, withoutPreviewRelay } from "./preview-relay-hooks.js";
import { releaseSessionNetwork } from "./session-network-release.js";
import { fakeNetworkDocker } from "./session-network-test-helpers.js";

const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const NETWORK = `shipit-session-${SESSION}`;

describe("preview relay hooks", () => {
  let unregister: (() => void) | undefined;
  afterEach(() => {
    unregister?.();
    unregister = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs the work at once when there is no relay", async () => {
    expect(await withoutPreviewRelay(SESSION, async () => isRelayNetworkHeld(SESSION))).toBe(false);
    expect(() => notePreviewRelayChange()).not.toThrow();
  });

  it("takes the relay off the network first, keeps it off, and tells it afterwards", async () => {
    const order: string[] = [];
    unregister = registerPreviewRelay(
      async (id) => { order.push(`leave:${id}:${isRelayNetworkHeld(id)}`); },
      () => { order.push("changed"); },
    );
    await withoutPreviewRelay(SESSION, async () => { order.push(`work:${isRelayNetworkHeld(SESSION)}`); });
    expect(order).toEqual([`leave:${SESSION}:true`, "work:true", "changed"]);
    expect(isRelayNetworkHeld(SESSION)).toBe(false);
  });

  it("holds until the last of two overlapping users is done, also when one fails", async () => {
    unregister = registerPreviewRelay(async () => undefined, () => undefined);
    let finish = (): void => undefined;
    const slow = withoutPreviewRelay(SESSION, () => new Promise<void>((resolve) => { finish = resolve; }));
    await expect(withoutPreviewRelay(SESSION, async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(isRelayNetworkHeld(SESSION)).toBe(true);
    finish();
    await slow;
    expect(isRelayNetworkHeld(SESSION)).toBe(false);
  });

  it("does not let a relay that hangs or fails stop the work", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    unregister = registerPreviewRelay(async () => { throw new Error("docker is gone"); }, () => undefined);
    expect(await withoutPreviewRelay(SESSION, async () => "done")).toBe("done");
    unregister();
    vi.useFakeTimers();
    unregister = registerPreviewRelay(() => new Promise(() => undefined), () => undefined);
    const work = withoutPreviewRelay(SESSION, async () => "done");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await work).toBe("done");
  });

  it("lets a stopped session's network go although the relay was on it", async () => {
    const h = fakeNetworkDocker();
    h.seed(NETWORK, ["0123456789ab", "relay"]);
    unregister = registerPreviewRelay(
      async () => { await h.docker.getNetwork(NETWORK).disconnect({ Container: "relay", Force: true }); },
      () => undefined,
    );
    expect(await releaseSessionNetwork(h.docker, NETWORK, { orchestratorId: "0123456789ab" })).toBe("removed");
    expect(await releaseSessionNetwork(h.docker, "other", { orchestratorId: "0123456789ab" })).toBe("absent");
  });
});
