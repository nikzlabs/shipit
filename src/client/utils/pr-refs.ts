import { parseRepoLabel } from "./repo-label.js";

export interface PrRefSegment {
  text: string;
  /** Set when `text` names a pull request. */
  url?: string;
}

// The repository is named when it is not the session's own: "pull request #5 in acme/app".
const PR_REF_RE = /\b(?:PR|[Pp]ull request) #(\d+)\b(?=(?: in ([\w-]+\/[\w.-]*[\w-]))?)/g;

const GITHUB_RE = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github\.com[/:]/i;

/** `repoUrl` is any address in the GitHub repository: its remote, or one of its pull requests. */
function prUrl(repoUrl: string, number: string): string | undefined {
  if (!GITHUB_RE.test(repoUrl)) return undefined;
  return `https://github.com/${parseRepoLabel(repoUrl)}/pull/${number}`;
}

/** Splits plain text at the pull requests it names, so that each can be a link. */
export function splitPrRefs(text: string, repoUrl: string | undefined): PrRefSegment[] {
  const out: PrRefSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(PR_REF_RE)) {
    const repo = match[2] ? `https://github.com/${match[2]}` : repoUrl;
    const url = repo ? prUrl(repo, match[1]) : undefined;
    if (!url) continue;
    if (match.index > last) out.push({ text: text.slice(last, match.index) });
    out.push({ text: match[0], url });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
