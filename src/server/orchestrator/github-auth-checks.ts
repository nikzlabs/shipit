import { fetchGitHub } from "./github-api.js";

const CHECKS_PAGE_SIZE = 100;
const MAX_CHECKS_PAGES = 10;

/** `complete: false` means entries exist that were not read; an unreadable first page reads as none. */
async function readCheckPages<T>(
  url: string,
  token: string,
  entriesOf: (body: unknown) => T[],
): Promise<{ entries: T[]; complete: boolean }> {
  const entries: T[] = [];
  for (let page = 1; page <= MAX_CHECKS_PAGES; page++) {
    try {
      const res = await fetchGitHub(`${url}?per_page=${CHECKS_PAGE_SIZE}&page=${page}`, token);
      if (!res.ok) return { entries, complete: page === 1 };
      const found = entriesOf(await res.json());
      entries.push(...found);
      if (found.length < CHECKS_PAGE_SIZE) return { entries, complete: true };
    } catch {
      return { entries, complete: page === 1 };
    }
  }
  return { entries, complete: false };
}

export async function getCheckStatus(
  token: string,
  owner: string,
  repo: string,
  ref: string,
): Promise<{ state: "pending" | "success" | "failure" | "none"; total: number; passed: number; failed: number; pending: number }> {
  let passed = 0, failed = 0, pending = 0;

  const commitUrl = `https://api.github.com/repos/${owner}/${repo}/commits/${ref}`;
  const statuses = await readCheckPages(
    `${commitUrl}/status`, token,
    (body) => (body as { statuses: { state: string }[] }).statuses,
  );
  for (const s of statuses.entries) {
    if (s.state === "success") passed++;
    else if (s.state === "failure" || s.state === "error") failed++;
    else pending++;
  }

  const checkRuns = await readCheckPages(
    `${commitUrl}/check-runs`, token,
    (body) => (body as { check_runs: { conclusion: string | null; status: string }[] }).check_runs,
  );
  for (const check of checkRuns.entries) {
    if (check.conclusion === "success") passed++;
    else if (check.conclusion === "failure" || check.conclusion === "cancelled" || check.conclusion === "timed_out") failed++;
    else if (check.status !== "completed") pending++;
  }

  if (!statuses.complete || !checkRuns.complete) pending++;

  const total = passed + failed + pending;
  const state = total === 0 ? "none" as const : failed > 0 ? "failure" as const : pending > 0 ? "pending" as const : "success" as const;

  return { state, total, passed, failed, pending };
}

export async function getCheckRunAnnotations(
  token: string,
  owner: string,
  repo: string,
  checkRunId: number,
): Promise<{
  path: string;
  startLine: number;
  endLine: number;
  message: string;
  annotationLevel: "failure" | "warning" | "notice";
}[]> {
  try {
    const res = await fetchGitHub(
      `https://api.github.com/repos/${owner}/${repo}/check-runs/${checkRunId}/annotations`,
      token,
    );

    if (!res.ok) return [];

    const data = (await res.json()) as {
      path: string;
      start_line: number;
      end_line: number;
      message: string;
      annotation_level: string;
    }[];
    return data.map((a) => ({
      path: a.path,
      startLine: a.start_line,
      endLine: a.end_line,
      message: a.message,
      annotationLevel: a.annotation_level as "failure" | "warning" | "notice",
    }));
  } catch {
    return [];
  }
}

export async function getJobLogs(
  token: string,
  owner: string,
  repo: string,
  jobId: number,
): Promise<string> {
  try {
    const res = await fetchGitHub(
      `https://api.github.com/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
      token,
      { redirect: "follow" },
    );

    if (!res.ok) return "";

    const text = await res.text();
    return text;
  } catch {
    return "";
  }
}
