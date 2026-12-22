import type { IssueRuleView, IssueSessionLink } from "../../shared/types.js";
import { describeIssueEvent, describeIssueFilters } from "../../shared/issue-rule-describe.js";
import { asString, fail, parseFlags, readBodyFromFileOrStdin, success } from "./shim-common.js";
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

const NO_RULES = "rules:     none. Propose one with `shipit issue rule propose --file -`; the user confirms it on a card.";

function ruleLines(rule: IssueRuleView): string[] {
  const kinds = { github: "GitHub", linear: "Linear" };
  const filters = describeIssueFilters(rule.filters);
  const { start } = rule;
  return [
    `rule:      ${oneLine(rule.name)} (id ${rule.id}, ${rule.enabled ? "active" : "paused"})`,
    `  when:      ${oneLine(describeIssueEvent(rule.event))}`,
    ...(filters ? [`  only with: ${oneLine(filters)}`] : []),
    `  trackers:  ${rule.trackers.map((t) => (t.name ? `${t.name} (${t.key})` : t.key)).join(", ")}`,
    `  accounts:  ${rule.accounts.map((a) => `${oneLine(a.name)} (${kinds[a.kind]})`).join(", ")}`,
    `  then:      ${start ? `wake the attached session, or start one (${start.maxWorking} at work at once)` : "wake the attached session"}`,
    ...(start
      ? [
          ...(Object.keys(start.spec.params).length > 0 ? [`  params:    ${oneLine(JSON.stringify(start.spec.params))}`] : []),
          "  prompt:",
          ...start.spec.prompt.split("\n").map((line) => `  | ${line}`),
        ]
      : []),
    ...(rule.waiting > 0 ? [`  waiting:   ${rule.waiting === 1 ? "1 issue" : `${rule.waiting} issues`}`] : []),
    `  checked:   ${rule.lastCheckedAt ?? "not yet"}`,
    ...(rule.needsUserReason ? [`  problem:   ${oneLine(rule.needsUserReason)}`] : []),
  ];
}

async function showRules(args: string[], deps: RunDeps): Promise<void> {
  const parsed = readFlags(args, deps, "rule");
  if (parsed.positional.length > 0) {
    fail(deps.io, `Unsupported shipit issue rule subcommand: ${parsed.positional[0]}\nThe user pauses and deletes a rule in Settings → Integrations; you propose changes with \`shipit issue rule propose\`.`);
  }
  const res = await deps.call("GET", "/agent-ops/issue/rule", undefined, deps.env);
  if (res.status < 200 || res.status >= 300) fail(deps.io, formatError(res, "Failed to read the issue rules"), 1);
  if (parsed.booleans.has("json")) {
    success(deps.io, JSON.stringify(res.body));
    return;
  }
  const rules = (res.body.rules as IssueRuleView[] | undefined) ?? [];
  const attached = (res.body.attached as IssueSessionLink[] | undefined) ?? [];
  success(deps.io, [
    ...(rules.length > 0 ? rules.flatMap(ruleLines) : [NO_RULES]),
    `attached:  ${attached.length > 0 ? attached.map((l) => l.identifier).join(", ") : "this session is attached to no issue"}`,
  ].join("\n"));
}

const PROPOSE_HELP = [
  "shipit issue rule propose: pass the rule as YAML with --file - (stdin) or --file PATH, e.g.",
  "  shipit issue rule propose --file - <<'EOF'",
  "  name: Agent label",
  "  event: { labelAdded: agent }",
  "  start:",
  "    prompt: Work on this issue and open a pull request.",
  "  EOF",
  "Leave start out for a rule that only wakes the attached session. To change a rule, pass --id and",
  "give only the fields that change. /shipit-docs/issues.md has every field.",
].join("\n");

async function proposeRule(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseFlags(args, { values: { "--id": "id", "--file": "file" }, booleans: { "--json": "json" } });
  const stray = parsed.unsupported[0] ?? parsed.positional[0];
  if (stray !== undefined) fail(deps.io, `Unsupported argument for shipit issue rule propose: ${stray}\n${PROPOSE_HELP}`);
  const { id, file } = parsed.values;
  if (!file) fail(deps.io, PROPOSE_HELP);
  const text = await readBodyFromFileOrStdin(file, deps.io, "shipit issue rule propose", "proposal file");
  const res = await deps.call("POST", "/agent-ops/issue/rule/propose", { text, ...(id ? { id } : {}) }, deps.env);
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
  return showRules(args[0] === "show" ? args.slice(1) : args, deps);
}
