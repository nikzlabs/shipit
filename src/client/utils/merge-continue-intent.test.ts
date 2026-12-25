import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { usePrStore } from "../stores/pr-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { saveMergeContinueOptOut } from "./local-storage.js";
import {
  consumeMergeContinueIntent,
  mergeContinueFrameFields,
  syncMergeContinueOptOutAcrossTabs,
} from "./merge-continue-intent.js";

/** The server's saved choice, as `session_details` delivers it. */
const savedCompactOff = (sessionId: string) =>
  useSessionStore.setState({
    sessionDetails: { [sessionId]: { sessionStatus: null, agentGoal: null, compactAfterMergeOff: true } },
  });

beforeEach(() => {
  usePrStore.setState({ mergeContinueOptOutBySession: {} });
  useSessionStore.setState({ sessionDetails: {}, pendingCompactAfterMerge: {} });
  localStorage.clear();
});

describe("mergeContinueFrameFields (docs/218 + docs/295)", () => {
  it("carries nothing when the user has unticked nothing", () => {
    // Absent and `true` both mean "do it", and the server's own eligibility
    // gates still apply — so a ticked control needs no field on the wire.
    expect(mergeContinueFrameFields("s1")).toEqual({});
  });

  it("carries `false` for a control the user unticked", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    expect(mergeContinueFrameFields("s1")).toEqual({ resetMergedBranch: false });
  });

  it("leaves a saved compaction choice to the server, which reads it itself (docs/295 req 5)", () => {
    savedCompactOff("s1");
    expect(mergeContinueFrameFields("s1")).toEqual({});
  });

  it("carries a compaction click that is not saved yet, in either direction", () => {
    savedCompactOff("s1");
    useSessionStore.setState({ pendingCompactAfterMerge: { s1: true } });
    expect(mergeContinueFrameFields("s1")).toEqual({ compactContext: true });
    useSessionStore.setState({ pendingCompactAfterMerge: { s1: false } });
    expect(mergeContinueFrameFields("s1")).toEqual({ compactContext: false });
  });

  it("reads the durable mirror when the store has nothing (after a reload)", () => {
    saveMergeContinueOptOut("s1", { reset: true });
    expect(mergeContinueFrameFields("s1")).toEqual({ resetMergedBranch: false });
  });

  it("drops a compaction untick saved in the per-message mirror by an older build", () => {
    localStorage.setItem("shipit-merge-continue-optout:s1", JSON.stringify(["reset", "compact"]));
    expect(mergeContinueFrameFields("s1")).toEqual({ resetMergedBranch: false });
  });

  it("keeps sessions apart", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    useSessionStore.setState({ pendingCompactAfterMerge: { s1: false } });
    expect(mergeContinueFrameFields("s2")).toEqual({});
  });

  it("carries nothing with no session", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    expect(mergeContinueFrameFields(undefined)).toEqual({});
  });

  it("has one authority — the store — and no second opinion to disagree with it", () => {
    // The composer used to pass its own `true` here. With the control shown and
    // ticked that says exactly what an omitted field says, so it was a second
    // reader of shared state and nothing more.
    expect(mergeContinueFrameFields.length).toBe(1);
  });
});

describe("consumeMergeContinueIntent", () => {
  it("spends the reset untick and leaves the compaction choice alone (docs/295 req 5)", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    useSessionStore.setState({ pendingCompactAfterMerge: { s1: false } });
    consumeMergeContinueIntent("s1", mergeContinueFrameFields("s1"));
    expect(mergeContinueFrameFields("s1")).toEqual({ compactContext: false });
  });
});

describe("cross-tab sync", () => {
  /**
   * The composer memoises what it read while a send reads afresh, so without
   * this another tab could DISPLAY an unticked box and send nothing, or display
   * a ticked one and send `false`. A control that disagrees with what it sends
   * is the defect class this whole feature keeps hitting.
   */
  it("pulls another tab's write into the store, so display and wire agree", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    const stop = syncMergeContinueOptOutAcrossTabs();
    // The other tab sent, which cleared the shared key.
    saveMergeContinueOptOut("s1", {});
    window.dispatchEvent(new StorageEvent("storage", {
      key: "shipit-merge-continue-optout:s1",
    }));
    expect(usePrStore.getState().mergeContinueOptOutBySession.s1).toEqual({});
    expect(mergeContinueFrameFields("s1")).toEqual({});
    stop();
  });

  it("ignores storage keys that are not ours", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    const stop = syncMergeContinueOptOutAcrossTabs();
    window.dispatchEvent(new StorageEvent("storage", { key: "shipit-draft-message:s1" }));
    expect(usePrStore.getState().mergeContinueOptOutBySession.s1).toMatchObject({ reset: true });
    stop();
  });

  it("stops listening when disposed", () => {
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    syncMergeContinueOptOutAcrossTabs()();
    saveMergeContinueOptOut("s1", {});
    window.dispatchEvent(new StorageEvent("storage", {
      key: "shipit-merge-continue-optout:s1",
    }));
    expect(usePrStore.getState().mergeContinueOptOutBySession.s1).toMatchObject({ reset: true });
  });
});

/**
 * Only send-user-turn.ts may build a `send_message` frame, so that no producer can omit the
 * post-merge intent. A frame that starts no turn goes through its `sendGoalControlFrame`. A
 * frame built through a variable escapes this check.
 */
const FRAME_OWNER = "utils/send-user-turn.ts";

describe("only one file builds a `send_message` frame", () => {
  const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) sources.push(full);
    }
  };
  walk(clientDir);

  /** Strip comments, so prose describing the frame is not mistaken for one. */
  const code = (file: string) =>
    fs.readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("finds the owner, so a rename cannot silently empty this guard", () => {
    const owner = sources.find((f) => path.relative(clientDir, f) === FRAME_OWNER);
    expect(owner, `${FRAME_OWNER} not found — update FRAME_OWNER`).toBeDefined();
    expect(code(owner!)).toContain("send_message");
  });

  it("has no other file building one", () => {
    // Construction only (`type:`): a comparison reads a frame and is allowed.
    const builders = sources
      .filter((f) => /type\s*:\s*["'`]send_message["'`]/.test(code(f)))
      .map((f) => path.relative(clientDir, f))
      .filter((rel) => rel !== FRAME_OWNER);
    expect(
      builders,
      `A \`send_message\` frame may only be built in ${FRAME_OWNER}, which applies the `
      + "post-merge per-send intent and spends it on delivery. Call `sendUserTurn` (a turn) "
      + `or \`sendGoalControlFrame\` (starts no turn) instead. Offending files: ${builders.join(", ")}`,
    ).toEqual([]);
  });
});
