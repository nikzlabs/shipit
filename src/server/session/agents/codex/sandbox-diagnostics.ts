/**
 * Says when Codex's sandbox runs although `CODEX_SANDBOX_ARGS` (adapter.ts) turns it off.
 * The input is agent-produced text that can quote these failures, and a false positive
 * pins a wrong diagnosis on a healthy session, while a miss costs only the explanation.
 * So match narrowly. Wording from codex-cli 0.153.2.
 */

/** `bwrap` could not start. Anchored to the line start, which keeps quoted occurrences out. */
const BUBBLEWRAP_FAILURE = [
  /^[ \t]*bwrap:[^\n]*\b(?:No permissions|not allowed|Operation not permitted|namespace)\b/im,
  /^[ \t]*bubblewrap is unavailable\b/im,
];

/** A managed policy refused a config value, with the verb before or after "requirements". */
const REQUIREMENT_VETO = [
  /\b(?:disallowed|not allowed|overridden|not permitted)\b[^.\n]{0,40}\brequirements\b/i,
  /\brequirements\b[^.\n]{0,40}\bdo(?:es)? not allow\b/i,
];

/** Names a sandbox veto uses: a veto of any other setting must not raise a sandbox alarm. */
const SANDBOX_SETTING = /\b(?:sandbox_mode|approval_policy|permission_profile|landlock|sandbox)\b/i;

/** Whether output from a FAILED tool call shows bubblewrap failing to start. */
export function isBubblewrapFailure(text: string): boolean {
  return BUBBLEWRAP_FAILURE.some((pattern) => pattern.test(text));
}

/** Whether a `configWarning` reports a policy vetoing one of our sandbox settings. */
export function isSandboxVeto(text: string): boolean {
  return SANDBOX_SETTING.test(text) && REQUIREMENT_VETO.some((pattern) => pattern.test(text));
}

/**
 * Where a veto can come from. `$CODEX_HOME/requirements.toml` is deliberately
 * NOT listed: measured against 0.153.2, a requirements file at that path is
 * ignored outright — invalid TOML there raises no error and changes nothing —
 * so naming it would send the user to edit a file that does nothing.
 */
const POLICY_SOURCES = "/etc/codex/requirements.toml, or an enterprise-managed Codex policy";

/** The evidence shows the sandbox could not start, not why it ran, so the cause is given only as likely. */
export const BUBBLEWRAP_NOTICE =
  "**Codex's sandbox could not start in this container.** Bubblewrap needs a new "
  + "user namespace, and a ShipIt session container drops `CAP_SYS_ADMIN`, so any "
  + "command Codex sandboxes fails this way. ShipIt spawns Codex with "
  + "`sandbox_mode=\"danger-full-access\"` and `features.use_legacy_landlock=true` "
  + "precisely so no bubblewrap sandbox is used — seeing this means something "
  + `overrode them, most likely a policy from ${POLICY_SOURCES}.`;

/** Does not predict that commands will fail: the Landlock fallback may still work. */
export function sandboxVetoNotice(warning: string): string {
  return (
    `**Codex refused a ShipIt sandbox setting.** ${warning} `
    + "ShipIt disables Codex's own sandbox because the session container is the "
    + "sandbox. Overruled, Codex applies its own profile instead; if its "
    + "bubblewrap backend is what ends up running, no command can succeed here. "
    + `The veto comes from ${POLICY_SOURCES} — outside ShipIt's control.`
  );
}
