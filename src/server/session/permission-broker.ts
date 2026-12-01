// ShipIt sets no deadline, but a request the agent stopped waiting for is broadcast as denied.
// The orchestrator persists cards from broker events.

import { randomUUID } from "node:crypto";
import { isCodeModeCallId } from "../shared/claude-code-mode.js";
import type { AgentEvent, PermissionDecision, PermissionRequestInput, PermissionSubagent } from "../shared/types.js";

interface PendingRequest {
  settle: (decision: PermissionDecision) => void;
  decision: Promise<PermissionDecision>;
  settled: boolean;
  result?: PermissionDecision;
  path?: string;
  toolUseId?: string;
  summary: string;
  /** `performance.now()`: a wall-clock change must not alter the measured wait. */
  openedAt: number;
}

export const DEFAULT_PERMISSION_POLL_MS = 25_000;

// These tools must reach tool_use so ShipIt's question/plan interrupt flow can run.
const HANDLED_INTERRUPT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

// Far above the time the orchestrator's interrupt needs.
export const HELD_CALL_TIMEOUT_MS = 30_000;

const PATH_KEYS = ["file_path", "notebook_path", "path"];

export function extractPermissionPath(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

export function describePermissionRequest(toolName: string, path: string | undefined, input: Record<string, unknown> | undefined): string {
  if (path) return `${toolName} ${path}`;
  const command = input?.command;
  if (typeof command === "string" && command.trim()) {
    const oneLine = command.trim().split("\n")[0];
    return `${toolName}: ${oneLine.length > 100 ? `${oneLine.slice(0, 97)}…` : oneLine}`;
  }
  return toolName;
}

export function toolResultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== "object" || block === null) continue;
    const { type, tool_use_id: id } = block as { type?: unknown; tool_use_id?: unknown };
    if (type === "tool_result" && typeof id === "string") ids.push(id);
  }
  return ids;
}

function toolUseIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== "object" || block === null) continue;
    const { type, id } = block as { type?: unknown; id?: unknown };
    if (type === "tool_use" && typeof id === "string") ids.push(id);
  }
  return ids;
}

/**
 * Whose call a gated tool_use is. A harness's permission request names the call and not its
 * caller, but the event stream gives each subagent call the id of the Agent call it runs under.
 */
export class SubagentCallTracker {
  private openMainCalls = new Set<string>();
  private subagentCalls = new Map<string, string>();
  private waiters = new Map<string, () => void>();

  opened(content: unknown, parentToolUseId: string | null | undefined): void {
    for (const id of toolUseIds(content)) {
      if (parentToolUseId) this.subagentCalls.set(id, parentToolUseId);
      else this.openMainCalls.add(id);
      this.waiters.get(id)?.();
    }
  }

  closed(toolUseId: string): void {
    this.openMainCalls.delete(toolUseId);
    this.subagentCalls.delete(toolUseId);
  }

  // The stream and the permission request travel apart, and a call with a large input can
  // reach the permission endpoint first. `callerOf` is right only once the stream showed it.
  async whenOpened(toolUseId: string, timeoutMs: number): Promise<void> {
    if (this.openMainCalls.has(toolUseId) || this.subagentCalls.has(toolUseId)) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(toolUseId);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.set(toolUseId, done);
    });
  }

  // A background Agent call returns when it starts its subagent; a foreground one stays open.
  callerOf(toolUseId: string): PermissionSubagent | undefined {
    const agentCall = this.subagentCalls.get(toolUseId);
    if (!agentCall) return undefined;
    return this.openMainCalls.has(agentCall) ? "foreground" : "background";
  }

  clear(): void {
    this.openMainCalls.clear();
    this.subagentCalls.clear();
    for (const done of [...this.waiters.values()]) done();
  }
}

export const PERMISSION_DETAILS_CHARS = 4_000;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

export function describePermissionDetails(
  input: Record<string, unknown> | undefined,
  shown: { summary?: string; path?: string } = {},
): string | undefined {
  if (!input) return undefined;
  const command = input.command;
  let body: string | undefined;
  if (typeof command === "string" && command.trim()) {
    body = command;
  } else {
    const rest = Object.entries(input).filter(
      ([key, value]) => !(PATH_KEYS.includes(key) && value === shown.path),
    );
    if (rest.length > 0) body = JSON.stringify(Object.fromEntries(rest), null, 2);
  }
  if (!body) return undefined;
  if (shown.summary && collapse(shown.summary).includes(collapse(body))) return undefined;
  return body.length > PERMISSION_DETAILS_CHARS
    ? `${body.slice(0, PERMISSION_DETAILS_CHARS)}…`
    : body;
}

export class PermissionBroker {
  private pending = new Map<string, PendingRequest>();
  private byToolUse = new Map<string, string>();
  private remembered = new Set<string>();
  private held = new Map<string, {
    decision: Promise<PermissionDecision>;
    timer: ReturnType<typeof setTimeout> | undefined;
    release: () => void;
  }>();
  private readonly broadcast: (event: AgentEvent) => void;
  private readonly interruptAgent: () => void;

  constructor(opts: { broadcast: (event: AgentEvent) => void; interruptAgent?: () => void }) {
    this.broadcast = opts.broadcast;
    this.interruptAgent = opts.interruptAgent ?? (() => undefined);
  }

  request(input: PermissionRequestInput): Promise<PermissionDecision> {
    const opened = this.openRequest(input);
    if (opened.immediate) return Promise.resolve(opened.immediate);
    const requestId = opened.requestId!;
    const entry = this.pending.get(requestId);
    if (!entry) return Promise.resolve({ behavior: "deny" });
    const { signal } = input;
    if (signal) {
      const onAbort = () => this.expire(requestId, true);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      void entry.decision.finally(() => signal.removeEventListener("abort", onAbort));
    }
    return entry.decision.finally(() => this.drop(requestId));
  }

  /**
   * docs/341-code-mode-setting req 10 — a Code Mode program goes on with its next line once a
   * question or plan call is answered, allowed or denied, so the call waits for the interrupt to
   * end it. Undefined for every other call. Without `interruptAfterMs` nothing here interrupts:
   * the call's turn is over, and an interrupt would hit another one.
   */
  holdCodeModeCall(
    toolName: string,
    toolUseId: string | undefined,
    interruptAfterMs?: number,
  ): Promise<PermissionDecision> | undefined {
    if (!toolUseId || !isCodeModeCallId(toolUseId) || !HANDLED_INTERRUPT_TOOLS.has(toolName)) return undefined;
    // Retried POSTs join the hold.
    const existing = this.held.get(toolUseId);
    if (existing) return existing.decision;
    let settle!: (decision: PermissionDecision) => void;
    const decision = new Promise<PermissionDecision>((resolve) => { settle = resolve; });
    // The orchestrator did not interrupt (it may be restarting), and an answer would not stop the program.
    const timer = interruptAfterMs === undefined
      ? undefined
      : setTimeout(() => { this.interruptAgent(); }, interruptAfterMs);
    this.held.set(toolUseId, {
      decision,
      timer,
      release: () => {
        clearTimeout(timer);
        this.held.delete(toolUseId);
        settle({ behavior: "deny", message: "The user has not answered. End your turn and wait for the user." });
      },
    });
    return decision;
  }

  openRequest(input: PermissionRequestInput): { requestId?: string; immediate?: PermissionDecision } {
    if (HANDLED_INTERRUPT_TOOLS.has(input.toolName)) {
      return { immediate: { behavior: "allow" } };
    }

    const path = input.path ?? extractPermissionPath(input.input);

    if (path && this.remembered.has(path)) {
      return { immediate: { behavior: "allow" } };
    }

    // Retried POSTs must reuse the pending card.
    if (input.toolUseId) {
      const existingId = this.byToolUse.get(input.toolUseId);
      const existing = existingId ? this.pending.get(existingId) : undefined;
      if (existingId && existing && !existing.settled) {
        return { requestId: existingId };
      }
    }

    const requestId = `perm_${randomUUID()}`;
    const summary = input.summary ?? describePermissionRequest(input.toolName, path, input.input);
    const details = describePermissionDetails(input.input, { summary, ...(path ? { path } : {}) });

    let settle!: (decision: PermissionDecision) => void;
    const decision = new Promise<PermissionDecision>((res) => {
      settle = res;
    });
    this.pending.set(requestId, {
      settle,
      decision,
      settled: false,
      ...(path ? { path } : {}),
      ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
      summary,
      openedAt: performance.now(),
    });
    if (input.toolUseId) this.byToolUse.set(input.toolUseId, requestId);

    this.broadcast({
      type: "agent_permission_request",
      requestId,
      toolName: input.toolName,
      ...(path ? { path } : {}),
      summary,
      ...(details ? { details } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.subagent ? { subagent: input.subagent } : {}),
    });

    return { requestId };
  }

  // Bound each HTTP hold, not the user's decision time. Unknown IDs fail closed.
  async poll(requestId: string, timeoutMs = DEFAULT_PERMISSION_POLL_MS): Promise<{ settled: boolean; decision?: PermissionDecision }> {
    const entry = this.pending.get(requestId);
    if (!entry) return { settled: true, decision: { behavior: "deny" } };
    if (entry.settled) return { settled: true, decision: this.consume(requestId, entry) };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((res) => {
      timer = setTimeout(() => res("timeout"), Math.max(0, timeoutMs));
    });
    try {
      // eslint-disable-next-line no-restricted-syntax -- Promise.race tag: map the decision settle to a discriminator
      const outcome = await Promise.race([entry.decision.then(() => "settled" as const), timedOut]);
      if (outcome === "settled") {
        return { settled: true, decision: this.consume(requestId, entry) };
      }
      return { settled: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private consume(requestId: string, entry: PendingRequest): PermissionDecision {
    const decision = entry.result ?? { behavior: "deny" };
    this.drop(requestId);
    return decision;
  }

  private drop(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    if (entry.toolUseId) this.byToolUse.delete(entry.toolUseId);
  }

  // Retain the decision until consumed so a poll after resolution still receives it.
  resolve(requestId: string, decision: PermissionDecision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) return false;

    const remembered = decision.behavior === "allow" && decision.remember === true && !!entry.path;
    if (remembered && entry.path) this.remembered.add(entry.path);

    entry.settled = true;
    entry.result = decision;
    entry.settle(decision);
    this.broadcast({
      type: "agent_permission_resolved",
      requestId,
      behavior: decision.behavior,
      ...(remembered ? { remembered: true } : {}),
    });
    return true;
  }

  // The gated call has a result, so the agent no longer waits: Claude's MCP idle timeout
  // ends the call without cancelling it, and the bridge would otherwise poll forever.
  endToolUse(toolUseId: string): void {
    this.held.get(toolUseId)?.release();
    const requestId = this.byToolUse.get(toolUseId);
    if (requestId) this.expire(requestId, true);
  }

  // A late interrupt would hit the next turn. The call stays held: its program may still run.
  endTurn(): void {
    for (const { timer } of this.held.values()) clearTimeout(timer);
  }

  // The agent exited, so no held call can be answered any more.
  clearPending(): void {
    for (const { release } of [...this.held.values()]) release();
    for (const requestId of [...this.pending.keys()]) this.expire(requestId);
    this.pending.clear();
    this.byToolUse.clear();
  }

  // An unanswered request the agent abandoned. A later poll for its id fails closed.
  private expire(requestId: string, callEnded = false): void {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.settle({ behavior: "deny" });
    this.drop(requestId);
    this.broadcast({
      type: "agent_permission_resolved",
      requestId,
      behavior: "deny",
      ...(callEnded ? { callEnded: { summary: entry.summary, waitedMs: Math.round(performance.now() - entry.openedAt) } } : {}),
    });
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  // Answered requests can wait here for their poll; only unanswered ones still need the user.
  get unansweredIds(): string[] {
    return [...this.pending].filter(([, entry]) => !entry.settled).map(([id]) => id);
  }
}
