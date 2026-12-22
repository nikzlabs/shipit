/**
 * For `codex exec` runs that only turn a prompt into text, from /tmp and so outside a trusted
 * repository. Without `--ephemeral` each run leaves a rollout in the account home, which every
 * new session copies (planning#698). On a ChatGPT login Codex holds the first model request until
 * the account's connectors and plugins answer, which can use up a short timeout. Without
 * `approval_policy` it ends stderr with a warning that reads as the error. The sandbox stays
 * read-only.
 */
export const CODEX_ONE_SHOT_ARGS: readonly string[] = [
  "--skip-git-repo-check",
  "--ephemeral",
  "-c", "features.apps=false",
  "-c", "features.plugins=false",
  "-c", 'approval_policy="never"',
];
