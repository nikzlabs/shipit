import type { ScheduleTiming, SessionCapabilities, SessionStartTarget } from "./types.js";

/** docs/324-scheduled-sessions — a schedule's values in words, for the cards and `shipit schedule list`. */

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (time: { hour: number; minute: number }) => `${pad(time.hour)}:${pad(time.minute)}`;

/** "Every day at 09:00"; the time is the schedule's wall-clock time. */
export function describeTiming(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case "hourly":
      return `Every hour at :${pad(timing.minute)}`;
    case "daily":
      return `Every day at ${clock(timing)}`;
    case "weekdays":
      return `Weekdays at ${clock(timing)}`;
    case "weekly":
      return `Every ${WEEKDAY_NAMES[timing.weekday] ?? `day ${timing.weekday}`} at ${clock(timing)}`;
    case "once":
      return `Once, on ${timing.date} at ${clock(timing)}`;
    case "cron":
      return `Cron ${timing.expression.trim()}`;
  }
}

/** The `when` of the proposal YAML, so the agent reads a schedule the way it writes one. */
export function formatWhen(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case "hourly":
      return `hourly :${pad(timing.minute)}`;
    case "daily":
    case "weekdays":
      return `${timing.kind} ${clock(timing)}`;
    case "weekly":
      return `weekly ${(WEEKDAY_NAMES[timing.weekday] ?? String(timing.weekday)).toLowerCase()} ${clock(timing)}`;
    case "once":
      return `once ${timing.date} ${clock(timing)}`;
    case "cron":
      return `{ cron: ${JSON.stringify(timing.expression.trim())} }`;
  }
}

/** The Sandbox dialog's names for the grants. */
export const SANDBOX_GRANT_LABELS: Record<keyof SessionCapabilities, string> = {
  git: "GitHub access",
  dangerousGitHubOps: "Allow merging PRs",
  docker: "Docker access",
  network: "Network access",
  sessions: "Start sessions in your repositories",
};

export function describeTarget(target: SessionStartTarget): string {
  return target.kind === "repo" ? `Repository ${target.repoUrl}` : "Sandbox";
}

/** "GitHub access: on · Docker access: off · …", in the dialog's order. */
export function describeGrants(capabilities: SessionCapabilities): string {
  return (Object.keys(SANDBOX_GRANT_LABELS) as (keyof SessionCapabilities)[])
    .map((key) => `${SANDBOX_GRANT_LABELS[key]}: ${capabilities[key] ? "on" : "off"}`)
    .join(" · ");
}
