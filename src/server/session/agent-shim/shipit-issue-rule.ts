import type { IssueRuleView, IssueSessionLink } from "../../shared/types.js";
import { asString, fail, parseFlags, success } from "./shim-common.js";
import { loadDestinations, resolveIssuePointer } from "./shipit-issue.js";
import { REJECTED_HELP, formatError, type RunDeps } from "./shipit.js";

// docs/350-issue-event-triggers — the issues this session is attached to, and the rule that lets a
// comment on one of them wake it.

/** Stored text: it must not start a line of this command's output. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** An attached issue with no rule wakes nobody, which the agent should not learn from silence. */
export function attachNote(body: Record<string, unknown>): string {
  return body.watched === true
    ? ""
    : " (no active rule reads this tracker, so a comment does not wake this session yet: `shipit issue rule`)";
}

function readFlags(args: string[], deps: RunDeps, verb: string, booleans: Record<string, string> = {}) {
  const parsed = parseFlags(args, {
    values: { "--tracker": "tracker" },
    booleans: { "--json": "json", ...booleans },
  });
  if (parsed.unsupported.length > 0) {
    fail(deps.io, `Unsupported flag for shipit issue ${verb}: ${parsed.unsupported[0]}\n${REJECTED_HELP}`);
  }
  return parsed;
}

async function changeAttachment(verb: "attach" | "detach", args: string[], deps: RunDeps): Promise<void> {
  const valued = args.find((arg) => arg.startsWith("--take-over="));
  if (valued) fail(deps.io, `shipit issue ${verb}: --take-over takes no value (got '${valued}'). Leave it out unless the user told you to take the issue over.`);
  const parsed = readFlags(args, deps, verb, verb === "attach" ? { "--take-over": "takeOver" } : {});
  if (parsed.positional.length > 1) fail(deps.io, `shipit issue ${verb} takes one issue (also got '${parsed.positional[1]}').`);
  const { tracker, id } = resolveIssuePointer(
    deps.io, verb, parsed.positional[0], parsed.values.tracker, await loadDestinations(deps),
  );
  const res = await deps.call(
    "POST",
    `/agent-ops/issue/${verb}`,
    { tracker, id, ...(parsed.booleans.has("takeOver") ? { takeOver: true } : {}) },
    deps.env,
  );
  if (res.status < 200 || res.status >= 300) fail(deps.io, formatError(res, `Failed to ${verb}`), 1);
  if (parsed.booleans.has("json")) {
    success(deps.io, JSON.stringify(res.body));
    return;
  }
  success(deps.io, `done:       ${oneLine(asString(res.body.summary))}${verb === "attach" ? attachNote(res.body) : ""}`);
}

export const handleIssueAttach = (args: string[], deps: RunDeps): Promise<void> => changeAttachment("attach", args, deps);
export const handleIssueDetach = (args: string[], deps: RunDeps): Promise<void> => changeAttachment("detach", args, deps);

function ruleLines(rule: IssueRuleView | null): string[] {
  if (!rule) {
    return ["rule:      none. Propose one with `shipit issue rule propose`; the user confirms it on a card."];
  }
  const kinds = { github: "GitHub", linear: "Linear" };
  return [
    `rule:      ${rule.enabled ? "active" : "paused"}`,
    `trackers:  ${rule.trackers.map((t) => (t.name ? `${t.name} (${t.key})` : t.key)).join(", ")}`,
    `accounts:  ${rule.accounts.map((a) => `${oneLine(a.name)} (${kinds[a.kind]})`).join(", ")}`,
    `checked:   ${rule.lastCheckedAt ?? "not yet"}`,
    ...(rule.needsUserReason ? [`problem:   ${oneLine(rule.needsUserReason)}`] : []),
  ];
}

async function showRule(args: string[], deps: RunDeps): Promise<void> {
  const parsed = readFlags(args, deps, "rule");
  if (parsed.positional.length > 0) {
    fail(deps.io, `Unsupported shipit issue rule subcommand: ${parsed.positional[0]}\nThe user pauses and deletes a rule in Settings → Integrations; you propose changes with \`shipit issue rule propose\`.`);
  }
  const res = await deps.call("GET", "/agent-ops/issue/rule", undefined, deps.env);
  if (res.status < 200 || res.status >= 300) fail(deps.io, formatError(res, "Failed to read the issue rule"), 1);
  if (parsed.booleans.has("json")) {
    success(deps.io, JSON.stringify(res.body));
    return;
  }
  const attached = (res.body.attached as IssueSessionLink[] | undefined) ?? [];
  success(deps.io, [
    ...ruleLines((res.body.rule as IssueRuleView | null | undefined) ?? null),
    `attached:  ${attached.length > 0 ? attached.map((l) => l.identifier).join(", ") : "this session is attached to no issue"}`,
  ].join("\n"));
}

async function proposeRule(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseFlags(args, {
    arrays: { "--tracker": "tracker", "--account": "account" },
    booleans: { "--json": "json", "--pause": "pause", "--resume": "resume" },
  });
  const stray = parsed.unsupported[0] ?? parsed.positional[0];
  if (stray !== undefined) fail(deps.io, `Unsupported argument for shipit issue rule propose: ${stray}\n${REJECTED_HELP}`);
  const [pause, resume] = [parsed.booleans.has("pause"), parsed.booleans.has("resume")];
  if (pause && resume) fail(deps.io, "shipit issue rule propose: --pause and --resume contradict each other.");
  const res = await deps.call(
    "POST",
    "/agent-ops/issue/rule/propose",
    {
      ...(parsed.arrays.tracker ? { trackers: parsed.arrays.tracker } : {}),
      ...(parsed.arrays.account ? { accounts: parsed.arrays.account } : {}),
      ...(pause || resume ? { enabled: resume } : {}),
    },
    deps.env,
  );
  if (res.status < 200 || res.status >= 300) fail(deps.io, formatError(res, "Failed to propose the issue rule"), 1);
  if (parsed.booleans.has("json")) {
    success(deps.io, JSON.stringify(res.body));
    return;
  }
  const card = res.body.card as { cardId: string; values: { label: string; before?: string; after: string }[] };
  success(deps.io, [
    `Proposed — card ${card.cardId} in the chat asks the user. Nothing is saved until they confirm.`,
    ...card.values.map((v) => `  ${v.label}: ${v.before !== undefined ? `${oneLine(v.before)} → ` : ""}${oneLine(v.after)}`),
    "Do not wait for the card and do not post it again: ShipIt tells you on your next turn what they decided.",
  ].join("\n"));
}

export function handleIssueRule(args: string[], deps: RunDeps): Promise<void> {
  if (args[0] === "propose") return proposeRule(args.slice(1), deps);
  return showRule(args[0] === "show" ? args.slice(1) : args, deps);
}
