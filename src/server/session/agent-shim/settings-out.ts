import {
  renderJson,
  renderLine,
  type Rendered,
} from "../../shared/settings-catalogue/rendered.js";
import { fail, readBodyFromFileOrStdin, success, type ShimIO } from "./shim-common.js";
import { REJECTED_HELP, serverErrorMessage, serverErrorNote, type RunDeps } from "./shipit.js";

/**
 * The only way `shipit settings` writes anything (docs/299-agent-settings-access
 * req 2, planning#537). A brand does not survive HTTP, so text the orchestrator
 * rendered is re-minted here. {@link SettingsDeps} carries no {@link ShimIO}, so
 * `shipit-settings.ts` has no second way out.
 *
 * The type does not stop a caller splitting an ingested message on its own
 * newlines and minting the pieces: **never derive output STRUCTURE from text
 * this process did not compose.** {@link serverErrorLines} does it right for a
 * relay error.
 */
export interface SettingsOut {
  /** Succeed, printing one output line per element. */
  lines(lines: readonly Rendered[]): void;
  /** Succeed with `--json`: one document, on one line. */
  json(body: unknown): void;
  fail(lines: readonly Rendered[], code?: number): never;
  /** Input, sent on as the proposed value and never printed, so it stays a plain string. */
  readBody(source: string, errorPrefix: string, noun: string): Promise<string>;
}

export type SettingsDeps = Omit<RunDeps, "io"> & { out: SettingsOut };

/** Splitting is safe only because this text is a module constant; never split a server message. */
export function rejectedHelpLines(): readonly Rendered[] {
  return REJECTED_HELP.split("\n").map(renderLine);
}

/**
 * A failed relay call, as lines: the orchestrator's message flattened whole,
 * then the shim's own note about the status if there is one.
 */
export function serverErrorLines(
  res: { status: number; body: Record<string, unknown> },
  fallback: string,
): readonly Rendered[] {
  const note = serverErrorNote(res.status);
  const message = renderLine(serverErrorMessage(res, fallback));
  return note ? [message, renderLine(""), renderLine(note)] : [message];
}

function outFor(io: ShimIO): SettingsOut {
  return {
    lines(lines) {
      success(io, lines.join("\n"));
    },
    json(body) {
      io.stdout(`${renderJson(body)}\n`);
      io.exit(0);
    },
    fail(lines, code = 2) {
      return fail(io, lines.join("\n"), code);
    },
    readBody(source, errorPrefix, noun) {
      // The read's own failure path echoes the path the caller typed, so it gets an IO that renders.
      const rendering: ShimIO = {
        stdout: (text) => io.stdout(text),
        stderr: (text) => io.stderr(`${renderLine(text.replace(/\n$/, ""))}\n`),
        exit: (code) => io.exit(code),
      };
      return readBodyFromFileOrStdin(source, rendering, errorPrefix, noun);
    },
  };
}

export function settingsDeps(deps: RunDeps): SettingsDeps {
  const { io, ...rest } = deps;
  return { ...rest, out: outFor(io) };
}
