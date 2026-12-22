import { create } from "zustand";
import type { IssueRuleView, IssueSessionLink } from "../../server/shared/types.js";
import { issueIdForKey, trackerKeyOf } from "../../server/shared/tracker-id.js";
import { useUiStore } from "./ui-store.js";

/**
 * docs/350-issue-event-triggers — the rules on issue comments and the session attached to each issue.
 * The `issue_rules` and `issue_sessions` browser events carry the whole list each time.
 */
interface IssueRuleState {
  rules: IssueRuleView[];
  links: IssueSessionLink[];
  /** False until the first read answers. */
  loaded: boolean;
  /** The rules are at the end of a long tab, so opening them from "needs you" scrolls there once. */
  scrollToRules: boolean;
  load: () => Promise<void>;
  setRules: (rules: IssueRuleView[]) => void;
  setLinks: (links: IssueSessionLink[]) => void;
  reset: () => void;
}

/** Raised by each event and each full read: an answer to an older request is dropped. */
let rulesVersion = 0;
let linksVersion = 0;

async function request<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const answer = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(answer.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const useIssueRuleStore = create<IssueRuleState>()((set) => ({
  rules: [],
  links: [],
  loaded: false,
  scrollToRules: false,
  load: async () => {
    const [rulesAt, linksAt] = [++rulesVersion, ++linksVersion];
    try {
      const [{ rules }, { links }] = await Promise.all([
        request<{ rules: IssueRuleView[] }>("/api/issue-rules"),
        request<{ links: IssueSessionLink[] }>("/api/issue-sessions"),
      ]);
      set({
        loaded: true,
        ...(rulesAt === rulesVersion ? { rules } : {}),
        ...(linksAt === linksVersion ? { links } : {}),
      });
    } catch (err) {
      console.error("[issue-rules] failed to read the rules:", err);
    }
  },
  setRules: (rules) => { rulesVersion += 1; set({ rules }); },
  setLinks: (links) => { linksVersion += 1; set({ links }); },
  reset: () => { rulesVersion += 1; linksVersion += 1; set({ rules: [], links: [], loaded: false, scrollToRules: false }); },
}));

export function linkOfIssue(
  links: readonly IssueSessionLink[],
  tracker: { id: string; binding?: { key: string } } | undefined,
  issue: { id: string; identifier: string },
): IssueSessionLink | undefined {
  const key = tracker ? trackerKeyOf(tracker.id, tracker.binding?.key) : null;
  if (!key) return undefined;
  const issueId = issueIdForKey(key, issue);
  return links.find((l) => l.trackerKey === key && l.issueId === issueId);
}

export async function changeIssueRule(action: "pause" | "resume" | "delete", repoUrl: string): Promise<void> {
  const at = rulesVersion;
  const { rules } = await request<{ rules: IssueRuleView[] }>(`/api/issue-rules/${action}`, { repoUrl });
  // The change's own event, or a newer one, can overtake this answer.
  if (at === rulesVersion) useIssueRuleStore.getState().setRules(rules);
}

export async function releaseIssueLink(link: IssueSessionLink): Promise<void> {
  const { trackerKey, issueId, sessionId } = link;
  const at = linksVersion;
  const { links } = await request<{ links: IssueSessionLink[] }>("/api/issue-sessions/release", { trackerKey, issueId, sessionId });
  if (at === linksVersion) useIssueRuleStore.getState().setLinks(links);
}

/** Opens Settings where the rules are listed. */
export function openIssueRuleSettings(): void {
  useIssueRuleStore.setState({ scrollToRules: true });
  const ui = useUiStore.getState();
  ui.setSettingsTab("integrations");
  ui.setSettingsOpen(true);
}
