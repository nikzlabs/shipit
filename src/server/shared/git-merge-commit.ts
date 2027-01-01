import { readGit } from "./git-scan-reads.js";

/**
 * The commit that merging `head` into `base` gives, or `head` itself when it already contains
 * `base`. No branch points at it, and HEAD, the index and the working tree stay as they are.
 */
export async function mergedCommit(cwd: string, base: string, head: string): Promise<string> {
  // The agent can write replace refs, which would put other content behind these hashes.
  const git = (args: string[], input?: string) =>
    readGit(cwd, ["--no-replace-objects", ...args], input === undefined ? {} : { input });
  const mergeBase = await git(["merge-base", base, head]).catch(() => "");
  if (mergeBase.trim() === base) return head;
  const tree = (await git(["merge-tree", "--write-tree", "--no-messages", base, head])).trim();
  return (await git(
    ["-c", "user.name=ShipIt", "-c", "user.email=noreply@shipit.local", "commit-tree", tree, "-p", base, "-p", head, "-F", "-"],
    `Merge ${head} into ${base}\n`,
  )).trim();
}
