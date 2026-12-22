import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { IssueRuleProposalCard as CardData, IssueRuleView, IssueSessionLink, SessionListRow } from "../../server/shared/types.js";
import { changeIssueRule, linkOfIssue, useIssueRuleStore } from "../stores/issue-rule-store.js";
import { IssueRuleBanner } from "./IssueRuleBanner.js";
import { IssueRuleProposalCard } from "./IssueRuleProposalCard.js";
import { IssueRulesSettings } from "./Settings/IssueRulesSettings.js";
import { IssueSessionLine } from "./IssueSessionLine.js";

const REPO = "https://github.com/o/app";
const RULE: IssueRuleView = {
  id: "r1",
  repoUrl: REPO,
  name: "Comments",
  event: { kind: "comment" },
  filters: { labels: [], statuses: [] },
  waiting: 0,
  trackers: [{ id: "github:o/plan", key: "o/plan", name: "planning", since: "x" }],
  accounts: [{ kind: "github", id: "1", name: "me", since: "x" }],
  enabled: true,
  createdAt: "2026-12-22T00:00:00.000Z",
  updatedAt: "2026-12-22T00:00:00.000Z",
  recent: [],
};
const LINK: IssueSessionLink = {
  trackerKey: "github:o/plan", issueId: "42", identifier: "planning#42", title: "Which database?",
  sessionId: "s1", sessionTitle: "Pick a database", attachedAt: "x",
};

let answer: unknown;
const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(JSON.stringify(answer), { status: 200 })));

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  useIssueRuleStore.setState({ rules: [], links: [], loaded: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("IssueRulesSettings", () => {
  it("says how to set a rule up when there is none", () => {
    render(<IssueRulesSettings />);
    expect(screen.getByTestId("issue-rules-empty").textContent).toContain("Ask the agent");
  });

  it("shows what a rule reads, whom it listens to, its problem and what it did", async () => {
    const onOpenSession = vi.fn();
    useIssueRuleStore.setState({
      rules: [{
        ...RULE,
        needsUserReason: "Could not read planning (o/plan): GitHub returned 404",
        recent: [
          { identifier: "planning#42", authors: ["me"], comments: 2, changes: [], outcome: "delivered", sessionId: "s1", sessionTitle: "Pick a database", at: "2026-12-22T10:00:00.000Z" },
          { identifier: "planning#9", authors: ["me"], comments: 1, changes: [], outcome: "no_session", at: "2026-12-22T09:00:00.000Z" },
        ],
      }],
    });
    render(<IssueRulesSettings onOpenSession={onOpenSession} />);
    const text = screen.getByTestId("issue-rule-r1").textContent;
    expect(text).toContain("o/app · reads planning");
    expect(text).toContain("A new comment by me (GitHub)");
    expect(screen.getByTestId("issue-rule-problem").textContent).toContain("GitHub returned 404");
    const [sent, unsent] = screen.getAllByTestId("issue-rule-activity");
    expect(sent.textContent).toContain("2 comments by me");
    expect(unsent.textContent).toContain("no session attached");
    await userEvent.click(screen.getByRole("button", { name: "Pick a database" }));
    expect(onOpenSession).toHaveBeenCalledWith("s1");
  });

  it("pauses at once, and deletes only after a second click", async () => {
    useIssueRuleStore.setState({ rules: [RULE] });
    answer = { rules: [{ ...RULE, enabled: false }] };
    render(<IssueRulesSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/issue-rules/pause");
    expect(await screen.findByText("Paused")).toBeTruthy();

    answer = { rules: [] };
    await userEvent.click(screen.getByRole("button", { name: "Delete the rule Comments" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Delete rule" }));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/issue-rules/delete");
    expect(await screen.findByTestId("issue-rules-empty")).toBeTruthy();
  });
});

describe("a rule that starts sessions", () => {
  const STARTS: IssueRuleView = {
    ...RULE,
    event: { kind: "label", label: "agent", change: "added" },
    filters: { labels: [], statuses: ["Open"] },
    start: { maxWorking: 3, spec: { target: { kind: "repo", repoUrl: REPO }, params: { permissionMode: "auto" }, prompt: "Fix it." } },
    waiting: 2,
    recent: [{
      identifier: "planning#42", authors: ["me"], comments: 0, changes: [{ kind: "label", label: "agent", change: "added" }],
      outcome: "started", sessionId: "s1", sessionTitle: "planning#42: Bug", at: "2026-12-22T10:00:00.000Z",
    }],
  };

  it("shows when it starts one, the prompt, what waits and what it started", () => {
    useIssueRuleStore.setState({ rules: [STARTS] });
    render(<IssueRulesSettings />);
    const text = screen.getByTestId("issue-rule-r1").textContent;
    expect(text).toContain("Label “agent” added by me (GitHub), on an issue with status “Open”");
    expect(text).toContain("At most 3 at work at once");
    expect(text).toContain("Fix it.");
    expect(screen.getByTestId("issue-rule-waiting").textContent).toBe("2 issues wait for a session to start.");
    expect(screen.getByTestId("issue-rule-activity").textContent).toContain("Label “agent” added by me· started planning#42: Bug");
  });

  it("is named in the session it started, also after it is deleted (req 43)", () => {
    const session = { id: "s1", title: "x", createdAt: "x", lastUsedAt: "x", issueRuleId: "r1" } as SessionListRow;
    useIssueRuleStore.setState({ rules: [STARTS] });
    const { rerender } = render(<IssueRuleBanner session={session} />);
    expect(screen.getByTestId("issue-rule-banner").textContent).toContain("Started by issue rule Comments");
    act(() => useIssueRuleStore.setState({ rules: [] }));
    rerender(<IssueRuleBanner session={session} />);
    expect(screen.getByTestId("issue-rule-banner").textContent).toBe("Started by an issue rule that was deleted");
  });
});

describe("the first read of the rules and the links", () => {
  it("drops only the list that a newer event replaced", async () => {
    useIssueRuleStore.setState({ rules: [], links: [], loaded: false });
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(new Response(JSON.stringify(url.includes("sessions") ? { links: [LINK] } : { rules: [] }), { status: 200 })));
    const reading = useIssueRuleStore.getState().load();
    useIssueRuleStore.getState().setRules([RULE]);
    await reading;
    expect(useIssueRuleStore.getState()).toMatchObject({ rules: [RULE], links: [LINK], loaded: true });
    fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer), { status: 200 })));
  });
});

describe("an answer that a full read overtook", () => {
  it("does not bring back the older rule", async () => {
    let answerPause = (_: Response): void => {};
    fetchMock.mockImplementation((url: string) => url.endsWith("/pause")
      ? new Promise<Response>((resolve) => { answerPause = resolve; })
      : Promise.resolve(new Response(JSON.stringify(url.includes("sessions") ? { links: [] } : { rules: [RULE] }), { status: 200 })));
    const pausing = changeIssueRule("pause", "r1");
    await useIssueRuleStore.getState().load();
    answerPause(new Response(JSON.stringify({ rules: [{ ...RULE, enabled: false }] }), { status: 200 }));
    await pausing;
    expect(useIssueRuleStore.getState().rules).toEqual([RULE]);
    fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer), { status: 200 })));
  });
});

describe("IssueRuleProposalCard", () => {
  const card: CardData = {
    cardId: "irp-1", kind: "update", repoUrl: REPO, phase: "pending", createdAt: "x",
    values: [{ label: "Comments by", before: "me (GitHub)", after: "me (GitHub), alice (GitHub)" }],
  };

  it("shows the change and sends the decision; a refusal stays on the card", async () => {
    const onDecide = vi.fn().mockRejectedValueOnce(new Error("Server said no")).mockResolvedValue(undefined);
    render(<IssueRuleProposalCard card={card} onDecide={onDecide} />);
    expect(screen.getByTestId("issue-rule-proposal-card").textContent).toContain("me (GitHub), alice (GitHub)");
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(screen.getByRole("alert").textContent).toBe("Server said no");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDecide.mock.calls).toEqual([["irp-1", "confirm"], ["irp-1", "cancel"]]);
  });

  it("collapses once decided", () => {
    render(<IssueRuleProposalCard card={{ ...card, phase: "confirmed" }} />);
    expect(screen.getByTestId("issue-rule-proposal-card").textContent).toBe("Saved · issue rule for o/app changed");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("the session attached to an issue", () => {
  it("is found under whatever id the tracker has in this session", () => {
    const issue = { id: "42", identifier: "planning#42" };
    expect(linkOfIssue([LINK], { id: "github", binding: { key: "O/Plan" } }, issue)).toBe(LINK);
    expect(linkOfIssue([LINK], { id: "github", binding: { key: "o/app" } }, issue)).toBeUndefined();
    const linear = { ...LINK, trackerKey: "linear:SHI", issueId: "SHI-4" };
    expect(linkOfIssue([linear], { id: "linear:SHI" }, { id: "uuid", identifier: "roadmap#SHI-4" })).toBe(linear);
  });

  it("opens the session, and detaches it", async () => {
    answer = { links: [] };
    useIssueRuleStore.setState({ links: [LINK] });
    const onOpenSession = vi.fn();
    render(<IssueSessionLine link={LINK} onOpenSession={onOpenSession} />);
    await userEvent.click(screen.getByRole("button", { name: "Pick a database" }));
    expect(onOpenSession).toHaveBeenCalledWith("s1");
    await userEvent.click(screen.getByRole("button", { name: "Detach" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ trackerKey: "github:o/plan", issueId: "42", sessionId: "s1" });
    expect(useIssueRuleStore.getState().links).toEqual([]);
  });
});
