import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { readGit } from "./git-scan-reads.js";

/**
 * Commits new content for files that `parent` has, and returns the commit. No branch points at it, and
 * HEAD, the index and the working tree stay as they are.
 */
export async function commitFilesOnto(
  cwd: string,
  parent: string,
  files: { path: string; content: string }[],
  message: string,
): Promise<string> {
  const gitDir = (await readGit(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  // In the git directory, because git can run as another user than this process.
  const indexFile = path.join(gitDir, `shipit-index-${randomUUID()}`);
  try {
    await readGit(cwd, ["read-tree", parent], { indexFile });
    for (const file of files) {
      const entry = await readGit(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", file.path], { indexFile });
      const mode = /^(100\d{3}) /.exec(entry)?.[1];
      // For a directory, git lists the files in it.
      if (!mode || !entry.endsWith(`\t${file.path}\0`)) throw new Error(`${file.path} is not a regular file in ${parent}.`);
      const blob = (await readGit(cwd, ["hash-object", "-w", "--stdin"], { input: file.content })).trim();
      await readGit(cwd, ["update-index", "-z", "--index-info"], { indexFile, input: `${mode} ${blob}\t${file.path}\0` });
    }
    const tree = (await readGit(cwd, ["write-tree"], { indexFile })).trim();
    return (await readGit(cwd, ["commit-tree", tree, "-p", parent, "-F", "-"], { input: message })).trim();
  } finally {
    await rm(indexFile, { force: true });
  }
}
