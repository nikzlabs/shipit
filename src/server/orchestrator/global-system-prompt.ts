import fs from "node:fs/promises";
import path from "node:path";
import { APPLIED, applyFailed } from "../shared/settings-catalogue/index.js";
import type { ApplyOutcome } from "../shared/settings-catalogue/index.js";

const APP_SETTINGS_SUBDIR = ".shipit";

/**
 * An ops session never receives the standard block: ShipIt's own ops instructions
 * contradict ordinary project conventions (docs/014-system-prompt req 6).
 */
export type SystemPromptScope = "standard" | "ops";

const PROMPT_FILES: Record<SystemPromptScope, string> = {
  standard: "system-prompt.md",
  ops: "system-prompt-ops.md",
};

// appWorkspaceDir is the orchestrator root, never a session clone.
export function globalSystemPromptPath(
  appWorkspaceDir: string,
  scope: SystemPromptScope = "standard",
): string {
  return path.join(appWorkspaceDir, APP_SETTINGS_SUBDIR, PROMPT_FILES[scope]);
}

/**
 * `ok` with no content means there are no instructions; `ok: false` means the file could not be read,
 * which must not be reported as empty instructions (docs/299-agent-settings-access/plan.md, "Reading").
 */
export type GlobalSystemPromptRead =
  | { ok: true; content: string | undefined }
  | { ok: false; error: unknown };

export async function readGlobalSystemPrompt(
  appWorkspaceDir: string,
  scope: SystemPromptScope = "standard",
): Promise<GlobalSystemPromptRead> {
  try {
    const content = await fs.readFile(globalSystemPromptPath(appWorkspaceDir, scope), "utf-8");
    return { ok: true, content: content.trim() || undefined };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, content: undefined };
    return { ok: false, error: err };
  }
}

/**
 * The instructions to send with a turn, or none. A turn still runs when the file cannot be read, so
 * that case is logged and the turn carries none.
 */
export async function globalSystemPromptForTurn(
  appWorkspaceDir: string,
  scope: SystemPromptScope = "standard",
): Promise<string | undefined> {
  const read = await readGlobalSystemPrompt(appWorkspaceDir, scope);
  if (read.ok) return read.content;
  console.error(
    `[global-system-prompt] reading the ${scope} instructions failed; this turn carries none:`,
    read.error,
  );
  return undefined;
}

/**
 * Returns a failed write as an outcome and does not throw, so a multi-setting save keeps the outcomes
 * of its other settings (docs/299-agent-settings-access plan.md, "Saved" has to mean saved).
 *
 * The content is staged and renamed over the target, so after a failure the previous instructions are
 * still in place, and the outcome is `failed` and not `uncertain`.
 */
export async function writeGlobalSystemPrompt(
  appWorkspaceDir: string,
  content: string,
  scope: SystemPromptScope = "standard",
): Promise<ApplyOutcome> {
  const filePath = globalSystemPromptPath(appWorkspaceDir, scope);
  const trimmed = content.trim();
  if (!trimmed) {
    try {
      await fs.unlink(filePath);
    } catch (err) {
      // A missing file is already cleared, so answering `failed` for that would
      // make every repeat clear look like a failure.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return APPLIED;
      console.error(`[global-system-prompt] clearing ${filePath} failed:`, err);
      return applyFailed(
        "ShipIt could not delete the instructions file, so the previous instructions are still in place.",
      );
    }
    return APPLIED;
  }
  const staging = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(staging, `${trimmed}\n`, "utf-8");
    await fs.rename(staging, filePath);
    return APPLIED;
  } catch (err) {
    console.error(`[global-system-prompt] writing ${filePath} failed:`, err);
    await fs.rm(staging, { force: true }).catch(() => undefined);
    return applyFailed(
      "ShipIt could not write the instructions file, so the previous instructions are still in place.",
    );
  }
}
