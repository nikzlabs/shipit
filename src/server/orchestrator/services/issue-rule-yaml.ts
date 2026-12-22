import { parse as parseYaml } from "yaml";
import type { IssueRuleEvent } from "../../shared/types.js";
import { MAX_PROPOSAL_CHARS } from "./schedule-proposal-yaml.js";
import { ServiceError } from "./types.js";

/** What the YAML of `shipit issue rule propose` gives. A field that is absent does not change on `--id`. */
export interface ProposedIssueRule {
  name?: string;
  event?: IssueRuleEvent;
  /** Only the lists it names; an empty one removes the filter. */
  filters?: { labels?: string[]; statuses?: string[] };
  trackers?: string[];
  accounts?: string[];
  /** Null makes the rule one that only wakes. */
  start?: { prompt?: string; params?: Record<string, unknown>; maxWorking?: number } | null;
  enabled?: boolean;
}

const FIELDS = ["name", "event", "filters", "trackers", "accounts", "start", "enabled"] as const;
const EVENT_HELP =
  "event must be comment, { labelAdded: <label> }, { labelRemoved: <label> } or { status: <new status> }.";

function refuse(message: string): never {
  throw new ServiceError(400, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) refuse(`Unknown field "${unknown}" in ${where}. Fields: ${allowed.join(", ")}.`);
}

/** YAML reads an unquoted label such as 2026 as a number. */
function name(value: unknown, what: string): string {
  const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!text || /[\r\n]/.test(text)) refuse(`${what} must be a name on one line.`);
  return text;
}

function names(value: unknown, what: string, allowEmpty = false): string[] {
  if (value === null && allowEmpty) return [];
  if (!Array.isArray(value) || (value.length === 0 && !allowEmpty)) refuse(`${what} must be a list of names.`);
  return value.map((v) => name(v, `An entry of ${what}`));
}

function readEvent(value: unknown): IssueRuleEvent {
  if (value === "comment") return { kind: "comment" };
  if (!isRecord(value)) refuse(EVENT_HELP);
  const entries = Object.entries(value);
  if (entries.length !== 1) refuse(EVENT_HELP);
  const [[key, given]] = entries;
  switch (key) {
    case "labelAdded":
      return { kind: "label", label: name(given, "labelAdded"), change: "added" };
    case "labelRemoved":
      return { kind: "label", label: name(given, "labelRemoved"), change: "removed" };
    case "status":
      return { kind: "status", status: name(given, "status") };
    default:
      return refuse(EVENT_HELP);
  }
}

function readStart(value: unknown): NonNullable<ProposedIssueRule["start"]> {
  if (!isRecord(value)) refuse("start must be a mapping with prompt, params and maxWorking, or null.");
  onlyKeys(value, ["prompt", "params", "maxWorking"], "start");
  const start: NonNullable<ProposedIssueRule["start"]> = {};
  if (value.prompt !== undefined) {
    if (typeof value.prompt !== "string" || !value.prompt.trim()) refuse("start.prompt is empty.");
    start.prompt = value.prompt.trim();
  }
  if (value.params !== undefined && value.params !== null) {
    if (!isRecord(value.params)) refuse("start.params must be a mapping of session-start parameters.");
    start.params = value.params;
  }
  if (value.maxWorking !== undefined) {
    if (typeof value.maxWorking !== "number") refuse("start.maxWorking must be a number.");
    start.maxWorking = value.maxWorking;
  }
  return start;
}

/** Refuses YAML that is not a proposal, naming the field. */
export function parseIssueRuleProposal(text: string): ProposedIssueRule {
  if (text.length > MAX_PROPOSAL_CHARS) refuse(`The proposal is longer than ${MAX_PROPOSAL_CHARS.toLocaleString("en-US")} characters.`);
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    refuse(`The proposal is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(doc)) refuse(`The proposal must be a YAML mapping with the fields ${FIELDS.join(", ")}.`);
  onlyKeys(doc, FIELDS, "the proposal");

  const given: ProposedIssueRule = {};
  if (doc.name !== undefined) given.name = name(doc.name, "name");
  if (doc.event !== undefined) given.event = readEvent(doc.event);
  if (doc.filters !== undefined) {
    const filters = doc.filters ?? { labels: [], statuses: [] };
    if (!isRecord(filters)) refuse("filters must be a mapping with labels and statuses.");
    onlyKeys(filters, ["labels", "statuses"], "filters");
    given.filters = {
      ...(filters.labels !== undefined ? { labels: names(filters.labels, "filters.labels", true) } : {}),
      ...(filters.statuses !== undefined ? { statuses: names(filters.statuses, "filters.statuses", true) } : {}),
    };
  }
  if (doc.trackers !== undefined) given.trackers = names(doc.trackers, "trackers");
  if (doc.accounts !== undefined) given.accounts = names(doc.accounts, "accounts");
  if (doc.start !== undefined) given.start = doc.start === null ? null : readStart(doc.start);
  if (doc.enabled !== undefined) {
    if (typeof doc.enabled !== "boolean") refuse("enabled must be true or false.");
    given.enabled = doc.enabled;
  }
  return given;
}
