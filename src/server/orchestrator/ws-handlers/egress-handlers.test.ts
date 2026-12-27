import { describe, it, expect, beforeEach, vi } from "vitest";
import { handleEgressDecision } from "./egress-handlers.js";
import { DatabaseManager } from "../../shared/database.js";
import { EgressAllowlistStore, EGRESS_GLOBAL_SCOPE } from "../egress-allowlist-store.js";
import { isEgressHostAllowed, _resetEgressPolicies, setEgressDurableSource } from "../egress-policy.js";
import type { WsEgressDecision } from "../../shared/types/ws-client-messages.js";

function makeCtx(store: EgressAllowlistStore, reloadEgress: ReturnType<typeof vi.fn>) {
  const emitted: unknown[] = [];
  const updates: unknown[] = [];
  const runner = { emitMessage: (m: unknown) => emitted.push(m) };
  const ctx = {
    getActiveAppSessionId: () => "s1",
    getRunnerRegistry: () => ({ get: () => runner }),
    getRunner: () => runner,
    send: vi.fn(),
    sseBroadcast: vi.fn(),
    // As the route registry's: it sends the line to the viewers itself.
    broadcastLog: (source: string, text: string) => emitted.push({ type: "log_append", source, text }),
    chatHistoryManager: {
      updateEgressPromptCard: (_sid: string, _cardId: string, patch: unknown) => updates.push(patch),
    },
    egressAllowlistStore: store,
    containerManager: { reloadEgress },
  } as never;
  return { ctx, emitted, updates };
}

describe("handleEgressDecision", () => {
  let db: DatabaseManager;
  let store: EgressAllowlistStore;
  let reloadEgress: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    _resetEgressPolicies();
    setEgressDurableSource(null);
    db = new DatabaseManager(":memory:");
    store = new EgressAllowlistStore(db);
    reloadEgress = vi.fn(async () => true);
  });

  it("'add' grants live, writes the host to the durable global allowlist, and reloads the session", async () => {
    const { ctx, updates } = makeCtx(store, reloadEgress);
    const msg: WsEgressDecision = { type: "egress_decision", action: "add", host: "cdn.example.com", cardId: "egress-s1-cdn.example.com" };
    await handleEgressDecision(ctx, msg);

    expect(isEgressHostAllowed("s1", "cdn.example.com")).toBe(true);
    expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual(["cdn.example.com"]);
    expect(reloadEgress).toHaveBeenCalledWith("s1");
    expect(updates).toContainEqual({ phase: "added" });
  });

  it.each([true, false])("reports a failed reload once, and says what was saved (saved: %s)", async (saved) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (!saved) vi.spyOn(store, "addHost").mockImplementation(() => { throw new Error("disk full"); });
    reloadEgress.mockRejectedValue(new Error("sidecar gone"));
    const { ctx, emitted } = makeCtx(store, reloadEgress);
    await handleEgressDecision(ctx, { type: "egress_decision", action: "add", host: "cdn.example.com", cardId: "c1" });
    await new Promise((r) => setImmediate(r));

    const lines = emitted.filter((m) => (m as { type: string }).type === "log_append") as { text: string }[];
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toContain("sidecar gone");
    expect(lines[0].text.includes("Allowlist saved")).toBe(saved);
    expect(lines[0].text).not.toContain("were stopped");
    vi.restoreAllMocks();
  });

  it("'allow-once' grants live but does NOT persist or reload", async () => {
    const { ctx, updates } = makeCtx(store, reloadEgress);
    await handleEgressDecision(ctx, { type: "egress_decision", action: "allow-once", host: "cdn.example.com", cardId: "c1" });

    expect(isEgressHostAllowed("s1", "cdn.example.com")).toBe(true);
    expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([]);
    expect(reloadEgress).not.toHaveBeenCalled();
    expect(updates).toContainEqual({ phase: "allowed-once" });
  });

  it("'deny' grants nothing and marks the card denied", async () => {
    const { ctx, updates } = makeCtx(store, reloadEgress);
    await handleEgressDecision(ctx, { type: "egress_decision", action: "deny", host: "cdn.example.com", cardId: "c1" });

    expect(isEgressHostAllowed("s1", "cdn.example.com")).toBe(false);
    expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([]);
    expect(reloadEgress).not.toHaveBeenCalled();
    expect(updates).toContainEqual({ phase: "denied" });
  });

  it("patches the recorded card in place (not the DB row) when the proposing turn is still in flight", async () => {
    const dbUpdates: unknown[] = [];
    const flushed: unknown[] = [];
    const runner = {
      running: true,
      emitMessage: vi.fn(),
      recordedCards: [
        { afterGroupIndex: 0, message: { role: "assistant", text: "", egressPrompt: { cardId: "c1", host: "cdn.example.com", phase: "pending" } } },
      ],
      chatMessageGroups: [{ text: "fetching a dependency", toolUse: [{}] }],
      steeredMessages: [],
    };
    const ctx = {
      getActiveAppSessionId: () => "s1",
      getRunnerRegistry: () => ({ get: () => runner }),
      getRunner: () => runner,
      send: vi.fn(),
      chatHistoryManager: {
        updateEgressPromptCard: (_s: string, _c: string, patch: unknown) => dbUpdates.push(patch),
        replaceInProgress: (_s: string, m: unknown) => flushed.push(m),
      },
      egressAllowlistStore: store,
      containerManager: { reloadEgress },
    } as never;

    await handleEgressDecision(ctx, { type: "egress_decision", action: "allow-once", host: "cdn.example.com", cardId: "c1" });

    expect((runner.recordedCards[0].message as { egressPrompt?: { phase?: string } }).egressPrompt?.phase).toBe("allowed-once");
    expect(dbUpdates).toHaveLength(0);
    expect(flushed.length).toBeGreaterThan(0);
  });
});
