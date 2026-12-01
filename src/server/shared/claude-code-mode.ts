/** Inline, with no hooks: for a Claude Code run that only has to open a stored conversation. */
export const CLAUDE_CODE_MODE_INLINE_SETTINGS = JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } });

/** Claude Code gives a call made inside a Code Mode program its own id form (measured on 2.1.331). */
export function isCodeModeCallId(toolUseId: string | undefined): boolean {
  return toolUseId?.startsWith("toolu_cc_") === true;
}
