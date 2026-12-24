// docs/354-session-timers — a timer wakes this session, and the agent reads its note.
import { asString, fail, parseFlags, readBodyFromFileOrStdin, success, type ParsedFlags } from "./shim-common.js";
import { formatError, REJECTED_HELP, type RunDeps } from "./shipit.js";

export const TIMER_USAGE = `shipit timer — wake THIS session at a time, or after a while

  shipit timer set --in 45m --note-file -
  shipit timer set --at "2026-12-25 09:00" [--time-zone Europe/Berlin] --note-file -
  shipit timer read [--all] [--json]
  shipit timer list [--json]
  shipit timer cancel <id> [--json]

set     Sets a timer and returns. End your turn; the timer also fires when the
        container was stopped or ShipIt restarted, late if it has to. --in takes
        days, hours and minutes (45m, 2h, 1d12h). --at without an offset is in
        the USER's time zone, not the container's; the reply names the zone. The
        note is required and is all that you get to continue from, so say what to
        do and why. --note "TEXT" works too, but the shell changes backticks and
        $(...) in it: prefer --note-file - with a single-quoted heredoc.
        A timer fires once. To repeat, set a new one.
read    Prints the note of every timer that is due, and ends those timers. Run it
        when ShipIt says that a timer is due. --all prints the notes that were
        read already, and changes nothing.
list    The timers that are still armed.
cancel  Ends a timer that you no longer need.

Wait for the EVENT when there is one: the end of a background command,
'shipit session notify-on-merge', a consult. A timer is for a wait that has none,
or the fallback for one that may never come. Each wake sends the whole
conversation to the model again, so do not poll in short steps.

The user sees each timer and can disarm it; you are then told with your next turn.
See /shipit-docs/timers.md.`;

interface TimerEntry {
  id?: unknown;
  note?: unknown;
  due?: unknown;
  late?: unknown;
}

function parsedFor(name: string, args: string[], deps: RunDeps, spec: Parameters<typeof parseFlags>[1]): ParsedFlags {
  const parsed = parseFlags(args, { ...spec, booleans: { ...spec.booleans, "--json": "json" } });
  if (parsed.unsupported.length > 0) {
    fail(deps.io, `Unsupported flag for shipit timer ${name}: ${parsed.unsupported[0]}\n${REJECTED_HELP}`);
  }
  return parsed;
}

/** The body of a success, or null when `--json` printed it. */
async function request(
  deps: RunDeps,
  parsed: ParsedFlags,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  failure: string,
): Promise<Record<string, unknown> | null> {
  const res = await deps.call(method, path, body, deps.env);
  if (res.status < 200 || res.status >= 300) fail(deps.io, formatError(res, failure), 1);
  if (!parsed.booleans.has("json")) return res.body;
  deps.io.stdout(`${JSON.stringify(res.body)}\n`);
  deps.io.exit(0);
  return null;
}

async function handleSet(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parsedFor("set", args, deps, {
    values: { "--in": "in", "--at": "at", "--time-zone": "timeZone", "--note": "note", "-n": "note", "--note-file": "noteFile" },
  });
  if (parsed.positional[0] !== undefined) {
    fail(deps.io, `shipit timer set: unexpected "${parsed.positional[0]}". Quote a time that has a space: --at "2026-12-25 09:00".`);
  }
  const { in: duration, at, timeZone, note: inline, noteFile } = parsed.values;
  if (inline !== undefined && noteFile !== undefined) fail(deps.io, "shipit timer set: give --note or --note-file, not both.");
  const note = (noteFile !== undefined
    ? await readBodyFromFileOrStdin(noteFile, deps.io, "shipit timer set", "note file")
    : inline ?? "").trim();
  if (!note) {
    fail(deps.io, "shipit timer set: a note is required (--note-file -). When the timer is due, it is all that you get to continue from.");
  }
  const body = await request(deps, parsed, "POST", "/agent-ops/timers", {
    ...(duration !== undefined ? { in: duration } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    note,
  }, "Failed to set the timer");
  if (!body) return;
  const timer = (body.timer ?? {}) as TimerEntry;
  success(deps.io, [
    "timer:  set",
    `id:     ${asString(timer.id)}`,
    `due:    ${asString(timer.due)}`,
    "then:   ShipIt wakes this session, and `shipit timer read` gives you the note.",
    "now:    go on, or end your turn. The user can disarm the timer; you are told if they do.",
  ].join("\n"));
}

async function handleRead(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parsedFor("read", args, deps, { booleans: { "--all": "all" } });
  if (parsed.positional[0] !== undefined) {
    fail(deps.io, `shipit timer read: unexpected "${parsed.positional[0]}". It takes no id: it reads every note that is due.`);
  }
  const all = parsed.booleans.has("all");
  const body = await request(deps, parsed, "POST", "/agent-ops/timers/read", { all }, "Failed to read the timers");
  if (!body) return;
  if (typeof body.waiting === "number") {
    success(deps.io, `${body.waiting} timer note(s) wait until the user has replied. Do not read them again before that; ShipIt tells you.`);
    return;
  }
  const timers = (body.timers as TimerEntry[] | undefined) ?? [];
  if (timers.length === 0) {
    success(deps.io, all
      ? "No timer note of this session was read yet."
      : "Nothing is due: the note was read already, or the timer was disarmed. `shipit timer read --all` prints the notes that were read.");
    return;
  }
  const lines = [all ? `${timers.length} note(s) were read, oldest first:` : `${timers.length} timer(s) fired, and are ended now:`];
  for (const timer of timers) {
    const late = asString(timer.late);
    lines.push("", `--- timer ${asString(timer.id)} · due ${asString(timer.due)}${late ? ` · ${late} late` : ""}`, asString(timer.note));
  }
  success(deps.io, lines.join("\n"));
}

async function handleList(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parsedFor("list", args, deps, {});
  const body = await request(deps, parsed, "GET", "/agent-ops/timers", undefined, "Failed to list the timers");
  if (!body) return;
  const timers = (body.timers as TimerEntry[] | undefined) ?? [];
  if (timers.length === 0) {
    success(deps.io, "No timer is armed in this session.");
    return;
  }
  const lines: string[] = [];
  for (const timer of timers) {
    if (lines.length > 0) lines.push("");
    lines.push(`--- timer ${asString(timer.id)} · due ${asString(timer.due)}`, asString(timer.note));
  }
  success(deps.io, lines.join("\n"));
}

async function handleCancel(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parsedFor("cancel", args, deps, {});
  const [id] = parsed.positional;
  if (!id || parsed.positional.length > 1) {
    fail(deps.io, "shipit timer cancel: name one timer id. `shipit timer list` shows them.");
  }
  const body = await request(
    deps, parsed, "POST", `/agent-ops/timers/${encodeURIComponent(id)}/cancel`, {}, "Failed to cancel the timer",
  );
  if (body) success(deps.io, `timer ${id}: cancelled`);
}

export const TIMER_HANDLERS: Record<string, (args: string[], deps: RunDeps) => Promise<void>> = {
  set: handleSet,
  read: handleRead,
  list: handleList,
  cancel: handleCancel,
};
