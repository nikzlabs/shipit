/**
 * The chat message that "Confirm & publish" sends (docs/171, docs/214). For release-branch
 * repositories CI tags on merge, but only when the merge leaves that workflow on the release branch.
 */

import type { ReleaseMechanism } from "../../server/shared/types.js";

const CARD_MARKER = "[Release card → Confirm & publish]";

export function buildReleaseConfirmMessage(version: string, mechanism: ReleaseMechanism): string {
  if (mechanism === "release-branch") {
    return (
      `${CARD_MARKER} I approved publishing the ${version} release. This is intent, ` +
      `not a literal command: follow this repo's release-branch mechanism and re-check ` +
      `the current state before acting. Bump the version and open (or merge) the ` +
      `version-bump PR into the release branch, and let CI tag and publish on merge — ` +
      `but FIRST check the auto-publish warning that \`shipit release prepare\` prints, and if a ` +
      `merge won't actually tag yet, bring the workflow into the release as it says rather than ` +
      `assuming the merge alone ships it.`
    );
  }
  return (
    `${CARD_MARKER} I approved publishing the ${version} release. This is intent, not a ` +
    `literal command: follow this repo's release mechanism and re-check the current ` +
    `state before acting. Bump the version, commit, create the annotated tag, and push ` +
    `the tag.`
  );
}
