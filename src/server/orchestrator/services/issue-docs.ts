import { resolveIssueRef } from "../../shared/issue-ref-resolution.js";
import type { TrackerDestination } from "../../shared/declared-tracker.js";
import type { DocEntry } from "../../shared/types.js";
import { listDocs } from "./files.js";

/**
 * The docs in `workspaceDir` whose `issue:` line points to the issue. Undefined
 * means that the docs could not be read, which is not the same as none.
 */
export async function findDocsForIssue(
  workspaceDir: string,
  issueIdentifier: string,
  destinations: TrackerDestination[],
): Promise<DocEntry[] | undefined> {
  // One issue has several written forms, so compare what the pointers resolve to.
  const target = resolveIssueRef(issueIdentifier, destinations);
  if (!target.ok) return undefined;
  let docs: DocEntry[];
  try {
    docs = await listDocs(workspaceDir);
  } catch (err) {
    console.warn(`[issue-docs] could not read the docs in ${workspaceDir}:`, err);
    return undefined;
  }
  return docs.filter((doc) =>
    doc.issues?.some((pointer) => {
      const resolved = resolveIssueRef(pointer, destinations);
      return (
        resolved.ok &&
        resolved.ref.tracker === target.ref.tracker &&
        resolved.ref.issueId === target.ref.issueId
      );
    }),
  );
}
