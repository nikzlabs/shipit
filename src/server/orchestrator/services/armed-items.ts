import type { ArmedItem, ArmedItemKind } from "../../shared/types.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { SessionMergeWatch } from "../../shared/types.js";
import { emitNoticeInTurn, persistNoticeUnattached } from "../chat-card-persistence.js";
import { forgetMergeRequest } from "./agent-merge-executor.js";
import { cancelSelfMergeWatch, type SelfMergeWatchDeps } from "./self-merge-watch.js";
import { disarmSessionTimer, timerTitle, type SessionTimersDeps } from "./session-timers.js";
import { ownerRepoFromRepoId, parseGitHubRemote } from "../git-utils.js";
import { ServiceError } from "./types.js";

export interface ArmedItemsDeps extends SessionTimersDeps {
  claims: AgentMergeClaimStore;
  runnerRegistry: SessionRunnerRegistry;
  mergeWatchManager?: SelfMergeWatchDeps["mergeWatchManager"];
}

const KINDS: readonly ArmedItemKind[] = ["timer", "self-merge", "child-merge", "auto-merge"];

// A watch armed by older code has no id.
const watchItemId = (watch: SessionMergeWatch): string => watch.watchId ?? watch.registeredAt;

/**
 * docs/354-session-timers — what the agent armed in a session (reqs 3 to 7), read from each
 * source and never stored. The stores report their writes to `changed`; no caller has to.
 */
export class ArmedItems {
  private readonly dirty = new Set<string>();
  private flushing: ReturnType<typeof setImmediate> | null = null;

  constructor(private readonly deps: ArmedItemsDeps) {}

  /** Timers first, the next due one on top (docs/354-session-timers → The box). */
  list(sessionId: string): ArmedItem[] {
    const { timers, sessionManager, claims } = this.deps;
    const items: ArmedItem[] = timers.armed(sessionId).map((timer) => ({
      id: timer.id,
      kind: "timer",
      title: timerTitle(timer.note),
      armedAt: timer.createdAt,
      dueAt: timer.dueAt,
      note: timer.note,
    }));
    const own = sessionManager.getSelfMergeWatch(sessionId);
    if (own?.state === "armed" && own.prNumber !== undefined) {
      items.push({
        id: watchItemId(own),
        kind: "self-merge",
        title: `PR #${own.prNumber} merges`,
        detail: "then this session continues",
        armedAt: own.registeredAt,
        pr: this.prOf(sessionId, own.prNumber),
      });
    }
    for (const { childId, childTitle, watch } of sessionManager.armedChildWatches(sessionId)) {
      const pr = sessionManager.getPrStatus(childId);
      const open = pr?.prState === "open" && pr.prNumber ? pr.prNumber : undefined;
      items.push({
        id: watchItemId(watch),
        kind: "child-merge",
        armedAt: watch.registeredAt,
        session: { id: childId, title: childTitle },
        ...(open
          ? { title: `PR #${open} of “${childTitle}”`, detail: "merges or closes", pr: this.prOf(childId, open) }
          : { title: `Next PR of “${childTitle}”`, detail: "no PR yet", nextPr: true }),
      });
    }
    const claim = claims.get(sessionId);
    if (claim?.state === "pending" && claim.origin === "auto") {
      items.push({
        id: claim.armId,
        kind: "auto-merge",
        title: `Merge PR #${claim.prNumber}`,
        detail: "when its checks pass",
        armedAt: claim.createdAt,
        pr: this.prOf(sessionId, claim.prNumber, ownerRepoFromRepoId(claim.repoId)),
      });
    }
    return items;
  }

  /** The user's click (req 7). It acts on that one arming, and only while it is still armed. */
  disarm(sessionId: string, kind: string, itemId: string): { disarmed: boolean } {
    if (!this.deps.sessionManager.get(sessionId)) throw new ServiceError(404, "Session not found");
    const known = KINDS.find((k) => k === kind);
    if (!known) throw new ServiceError(400, `Unknown kind "${kind}".`);
    const disarmed = this.disarmOne(sessionId, known, itemId);
    if (disarmed) console.log(`[armed] the user disarmed ${kind} ${itemId} in ${sessionId}`);
    return { disarmed };
  }

  /** The list of `sessionId` can have changed. Sent after the current transaction, once for all its writes. */
  changed(sessionId: string): void {
    this.dirty.add(sessionId);
    this.flushing ??= setImmediate(() => {
      this.flushing = null;
      this.flush();
    });
  }

  flush(): void {
    const sessions = [...this.dirty];
    this.dirty.clear();
    for (const sessionId of sessions) {
      const runner = this.deps.runnerRegistry.get(sessionId);
      if (!runner) continue;
      try {
        runner.emitMessage({ type: "armed_items", sessionId, items: this.list(sessionId) });
      } catch (err) {
        console.error(`[armed] sending the armed list of ${sessionId} failed:`, err);
      }
    }
  }

  private disarmOne(sessionId: string, kind: ArmedItemKind, itemId: string): boolean {
    switch (kind) {
      case "timer":
        return disarmSessionTimer(this.deps, sessionId, itemId);
      case "self-merge":
        return this.disarmSelfWatch(sessionId, itemId);
      case "child-merge":
        return this.disarmChildWatch(sessionId, itemId);
      case "auto-merge":
        return this.disarmMerge(sessionId, itemId);
    }
  }

  private disarmSelfWatch(sessionId: string, itemId: string): boolean {
    const watch = this.deps.sessionManager.getSelfMergeWatch(sessionId);
    if (watch?.state !== "armed" || watchItemId(watch) !== itemId) return false;
    return cancelSelfMergeWatch(this.deps, sessionId, watch.watchId, () => {
      this.deps.disarmNotices.add(
        sessionId,
        `the watch on this session's own pull request #${watch.prNumber ?? "?"} (\`shipit session notify-on-merge --self\`)`,
      );
    }).cancelled;
  }

  private disarmChildWatch(sessionId: string, itemId: string): boolean {
    const { sessionManager, disarmNotices } = this.deps;
    const armed = sessionManager.armedChildWatches(sessionId).find(({ watch }) => watchItemId(watch) === itemId);
    if (!armed) return false;
    const { childId, childTitle, watch } = armed;
    // Not null: a later arm reads from it which pull request the parent was already told about.
    const { unreportedPrs: _owed, ...rest } = watch;
    sessionManager.database.db.transaction(() => {
      sessionManager.setMergeWatch(childId, { ...rest, state: "cancelled" });
      disarmNotices.add(
        sessionId,
        `the watch on the pull request of the child session "${childTitle}" (\`shipit session notify-on-merge ${childId}\`)`,
      );
    })();
    return true;
  }

  private disarmMerge(sessionId: string, itemId: string): boolean {
    const { claims, disarmNotices, chatHistoryManager, runnerRegistry } = this.deps;
    const claim = claims.disarm(sessionId, itemId, ({ prNumber }) => {
      disarmNotices.add(sessionId, `the merge of pull request #${prNumber} (\`gh pr merge ${prNumber} --auto\`); nothing was merged`);
    });
    if (!claim) return false;
    forgetMergeRequest(claim);
    // docs/343-agent-merge-cancel-notice req 4 — the transcript says so, as for every other end.
    const text = `You disarmed the merge of pull request #${claim.prNumber}. Nothing was merged.`;
    try {
      const runner = runnerRegistry.get(sessionId);
      if (runner) emitNoticeInTurn(runner, sessionId, text, chatHistoryManager);
      else persistNoticeUnattached(chatHistoryManager, sessionId, text);
    } catch (err) {
      console.error(`[armed] the notice about the disarmed merge in ${sessionId} failed:`, err);
    }
    return true;
  }

  /** `claimed` is the repository of a merge request, which the session can have left since. */
  private prOf(
    sessionId: string, number: number, claimed?: { owner: string; repo: string } | null,
  ): NonNullable<ArmedItem["pr"]> {
    const { sessionManager } = this.deps;
    const status = sessionManager.getPrStatus(sessionId);
    const repo = claimed ?? parseGitHubRemote(sessionManager.get(sessionId)?.remoteUrl ?? "");
    const url = repo ? `https://github.com/${repo.owner}/${repo.repo}/pull/${number}` : undefined;
    if (status?.prNumber === number && (!claimed || status.prUrl.toLowerCase() === url?.toLowerCase())) {
      return { number, url: status.prUrl, ...(status.prTitle ? { title: status.prTitle } : {}) };
    }
    return { number, ...(url ? { url } : {}) };
  }
}
