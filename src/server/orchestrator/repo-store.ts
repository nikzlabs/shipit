import type { RepoInfo, RepoNotice } from "../shared/types.js";
import type { DatabaseManager } from "../shared/database.js";
import { isValidRepoColorIndex, pickRepoColorIndex } from "../shared/repo-colors.js";
import { PREVIEW_MEDIA, type PreviewMediaField } from "../shared/preview-media.js";
import { canonicalRepoKey, hasUrlCredentials, repoId, repoIdFromSpelling, repositoryAddress, stripRemoteUrlCredentials } from "./git-utils.js";

interface RepoRow {
  url: string;
  added_at: string;
  last_used_at: string;
  status: string;
  clone_error: string | null;
  warm_session_id: string | null;
  trusted: number;
  hidden: number;
  allow_agent_merge: number;
  allow_docker_socket: number;
  allow_preview_camera: number;
  allow_preview_microphone: number;
  allow_preview_screen_capture: number;
  default_branch: string | null;
  color_index: number | null;
}

type GrantColumn = "trusted" | "allow_agent_merge" | "allow_docker_socket";

function sameCanonicalRepo(url: string): (rowUrl: string) => boolean {
  const key = canonicalRepoKey(url);
  return (rowUrl) => canonicalRepoKey(rowUrl) === key;
}

export class RepoStore {
  private db;

  constructor(dbManager: DatabaseManager) {
    this.db = dbManager.db;
  }

  // Strip credentials on reads and writes, but preserve the cloneable URL.
  private key(url: string): string {
    return stripRemoteUrlCredentials(url);
  }

  private fromRow(row: RepoRow): RepoInfo {
    const info: RepoInfo = {
      url: row.url,
      addedAt: row.added_at,
      lastUsedAt: row.last_used_at,
      status: row.status as RepoInfo["status"],
    };
    if (row.status === "failed" && row.clone_error) info.cloneError = row.clone_error;
    if (row.warm_session_id) info.warmSessionId = row.warm_session_id;
    info.trusted = row.trusted === 1;
    info.hidden = row.hidden === 1;
    info.allowAgentMerge = row.allow_agent_merge === 1;
    info.allowDockerSocket = row.allow_docker_socket === 1;
    for (const { field, column } of PREVIEW_MEDIA) info[field] = row[column] === 1;
    if (row.default_branch) info.defaultBranch = row.default_branch;
    if (isValidRepoColorIndex(row.color_index)) info.colorIndex = row.color_index;
    const notices = this.db.prepare(
      "SELECT notice FROM repo_notices WHERE repo_url = ? AND dismissed = 0 ORDER BY source",
    ).all(row.url) as { notice: string }[];
    if (notices.length > 0) info.notices = notices.map((n) => JSON.parse(n.notice) as RepoNotice);
    return info;
  }

  hasNotice(url: string, source: RepoNotice["source"]): boolean {
    return this.db.prepare("SELECT 1 FROM repo_notices WHERE repo_url = ? AND source = ?")
      .get(this.key(url), source) !== undefined;
  }

  // The same problem keeps its dismissal; a different one starts undismissed.
  // The three writers return whether the notices a user sees changed.
  setNotice(url: string, notice: RepoNotice): boolean {
    const repoUrl = this.key(url);
    if (!this.has(repoUrl)) return false;
    const body = JSON.stringify(notice);
    const result = this.db.prepare(
      `INSERT INTO repo_notices (repo_url, source, problem, notice) VALUES (?, ?, ?, ?)
       ON CONFLICT (repo_url, source) DO UPDATE SET
         dismissed = CASE WHEN problem = excluded.problem THEN dismissed ELSE 0 END,
         problem = excluded.problem,
         notice = excluded.notice
       WHERE notice <> excluded.notice
       RETURNING dismissed`,
    ).get(repoUrl, notice.source, notice.problem, body) as { dismissed: number } | undefined;
    return result?.dismissed === 0;
  }

  clearNotice(url: string, source: RepoNotice["source"]): boolean {
    const cleared = this.db.prepare(
      "DELETE FROM repo_notices WHERE repo_url = ? AND source = ? RETURNING dismissed",
    ).get(this.key(url), source) as { dismissed: number } | undefined;
    return cleared?.dismissed === 0;
  }

  // `problem` keeps a click on an old notice from dismissing the one that replaced it.
  dismissNotice(url: string, source: string, problem: string): boolean {
    return this.db.prepare(
      "UPDATE repo_notices SET dismissed = 1 WHERE repo_url = ? AND source = ? AND problem = ? AND dismissed = 0",
    ).run(this.key(url), source, problem).changes > 0;
  }

  add(url: string): RepoInfo {
    const key = this.key(url);
    const existing = this.get(key);
    if (existing) {
      this.db.prepare(
        `UPDATE repos SET last_used_at = ?, hidden = 0,
           status = CASE WHEN status = 'failed' THEN 'cloning' ELSE status END,
           clone_error = NULL
         WHERE url = ?`,
      ).run(new Date().toISOString(), key);
      if (existing.colorIndex === undefined) {
        this.db.prepare("UPDATE repos SET color_index = ? WHERE url = ?").run(this.nextColorIndex(), key);
      }
      return this.get(key)!;
    }
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO repos (url, added_at, last_used_at, status, color_index) VALUES (?, ?, ?, 'cloning', ?)",
    ).run(key, now, now, this.nextColorIndex());
    return this.get(key)!;
  }

  // Merge collisions to retain trust and warm-session state; return URL moves for cache migration.
  scrubCredentialedUrls(): { from: string; to: string }[] {
    const rows = this.db.prepare("SELECT * FROM repos").all() as RepoRow[];
    const affected = rows.filter((r) => hasUrlCredentials(r.url));
    if (affected.length === 0) return [];
    const cleaned: { from: string; to: string }[] = [];
    const tx = this.db.transaction(() => {
      for (const row of affected) {
        const clean = this.key(row.url);
        const twin = this.db.prepare("SELECT * FROM repos WHERE url = ?").get(clean) as RepoRow | undefined;
        if (twin) {
          this.db.prepare(
            `UPDATE repos SET
               trusted = MAX(trusted, ?),
               status = CASE WHEN status = 'ready' OR ? = 'ready' THEN 'ready' ELSE status END,
               hidden = MIN(hidden, ?),
               warm_session_id = COALESCE(warm_session_id, ?),
               default_branch = COALESCE(default_branch, ?),
               color_index = COALESCE(color_index, ?),
               display_order = COALESCE(display_order, (SELECT display_order FROM repos WHERE url = ?))
             WHERE url = ?`,
          ).run(
            row.trusted, row.status, row.hidden, row.warm_session_id,
            row.default_branch, row.color_index, row.url, clean,
          );
          this.db.prepare("DELETE FROM repos WHERE url = ?").run(row.url);
        } else {
          this.db.prepare("UPDATE repos SET url = ? WHERE url = ?").run(clean, row.url);
        }
        cleaned.push({ from: row.url, to: clean });
      }
    });
    tx();
    return cleaned;
  }

  // Hidden repos retain their colors, so include them in usage counts.
  private nextColorIndex(): number {
    const rows = this.db.prepare("SELECT color_index FROM repos").all() as { color_index: number | null }[];
    return pickRepoColorIndex(rows.map((r) => r.color_index).filter(isValidRepoColorIndex));
  }

  setColorIndex(url: string, colorIndex: number): boolean {
    const result = this.db.prepare("UPDATE repos SET color_index = ? WHERE url = ?").run(colorIndex, this.key(url));
    return result.changes > 0;
  }

  setReady(url: string): void {
    this.db.prepare("UPDATE repos SET status = 'ready', clone_error = NULL WHERE url = ?").run(this.key(url));
  }

  setCloneFailed(url: string, reason: string): void {
    this.db.prepare("UPDATE repos SET status = 'failed', clone_error = ? WHERE url = ?").run(reason, this.key(url));
  }

  setDefaultBranch(url: string, branch: string): boolean {
    const result = this.db
      .prepare("UPDATE repos SET default_branch = ? WHERE url = ?")
      .run(branch, this.key(url));
    return result.changes > 0;
  }

  setWarmSessionId(url: string, sessionId: string | undefined): void {
    this.db.prepare("UPDATE repos SET warm_session_id = ? WHERE url = ?").run(sessionId ?? null, this.key(url));
  }

  touch(url: string): void {
    this.db.prepare("UPDATE repos SET last_used_at = ? WHERE url = ?").run(new Date().toISOString(), this.key(url));
  }

  remove(url: string): boolean {
    const result = this.db.prepare("DELETE FROM repos WHERE url = ?").run(this.key(url));
    return result.changes > 0;
  }

  list(): RepoInfo[] {
    const rows = this.db.prepare(
      `SELECT * FROM repos
       ORDER BY CASE WHEN display_order IS NULL THEN 1 ELSE 0 END,
                display_order ASC,
                last_used_at DESC,
                rowid DESC`,
    ).all() as RepoRow[];
    return rows.map((r) => this.fromRow(r));
  }

  setOrder(urls: string[]): void {
    const update = this.db.prepare("UPDATE repos SET display_order = ? WHERE url = ?");
    const tx = this.db.transaction((urls: string[]) => {
      for (let i = 0; i < urls.length; i++) {
        update.run(i, this.key(urls[i]));
      }
    });
    tx(urls);
  }

  get(url: string): RepoInfo | undefined {
    const row = this.db.prepare("SELECT * FROM repos WHERE url = ?").get(this.key(url)) as RepoRow | undefined;
    return row ? this.fromRow(row) : undefined;
  }

  /**
   * The added repository that a caller names in any spelling. Two rows can hold one GitHub
   * repository (SSH and HTTPS); the one that a session can start in goes first.
   */
  find(spelling: string): RepoInfo | undefined {
    const id = repoIdFromSpelling(spelling);
    // Outside GitHub the canonical key can join two repositories: an SSH login or letter case is lost.
    const address = repositoryAddress(spelling);
    const same = (url: string) => (id ? repoIdFromSpelling(url) === id : repositoryAddress(url) === address);
    const matches = this.list().filter((r) => same(r.url));
    return matches.find((r) => this.isStartable(r)) ?? matches[0];
  }

  isStartable(repo: RepoInfo): boolean {
    return repo.status === "ready" && this.isTrusted(repo.url);
  }

  private anyRowGrants(column: GrantColumn, matches: (rowUrl: string) => boolean): boolean {
    const rows = this.db.prepare(`SELECT url FROM repos WHERE ${column} = 1`).all() as Pick<RepoRow, "url">[];
    return rows.some((r) => matches(r.url));
  }

  /** Returns how many rows matched. */
  private setGrant(column: GrantColumn, granted: boolean, matches: (rowUrl: string) => boolean): number {
    const rows = this.db.prepare("SELECT url FROM repos").all() as Pick<RepoRow, "url">[];
    const matching = rows.filter((r) => matches(r.url));
    if (matching.length === 0) return 0;
    const update = this.db.prepare(`UPDATE repos SET ${column} = ? WHERE url = ?`);
    this.db.transaction(() => {
      for (const r of matching) update.run(granted ? 1 : 0, r.url);
    })();
    return matching.length;
  }

  isTrusted(url: string): boolean {
    return this.anyRowGrants("trusted", sameCanonicalRepo(url));
  }

  setTrusted(url: string, trusted: boolean): void {
    this.setGrant("trusted", trusted, sameCanonicalRepo(url));
  }

  // repoId unifies SSH/HTTPS spellings that canonicalRepoKey keeps separate.
  allowsAgentMerge(url: string): boolean {
    const id = repoId(url);
    if (!id) return false;
    return this.anyRowGrants("allow_agent_merge", (rowUrl) => repoId(rowUrl) === id);
  }

  setAllowAgentMerge(url: string, allow: boolean): "ok" | "no-identity" | "not-found" {
    const id = repoId(url);
    if (!id) return "no-identity";
    return this.setGrant("allow_agent_merge", allow, (rowUrl) => repoId(rowUrl) === id) > 0 ? "ok" : "not-found";
  }

  // Keyed like trust rather than like agent merging: the socket is not a GitHub
  // capability, so a remote with no GitHub identity must still be able to hold it.
  allowsDockerSocket(url: string): boolean {
    return this.anyRowGrants("allow_docker_socket", sameCanonicalRepo(url));
  }

  setAllowDockerSocket(url: string, allow: boolean): "ok" | "not-found" {
    return this.setGrant("allow_docker_socket", allow, sameCanonicalRepo(url)) > 0 ? "ok" : "not-found";
  }

  // This row only: canonicalRepoKey can join two repositories of a case-sensitive
  // server, and the browser reads the grant from the exact URL.
  setPreviewMedia(url: string, field: PreviewMediaField, allow: boolean): "ok" | "not-found" {
    const { column } = PREVIEW_MEDIA.find((m) => m.field === field)!;
    const result = this.db.prepare(`UPDATE repos SET ${column} = ? WHERE url = ?`).run(allow ? 1 : 0, this.key(url));
    return result.changes > 0 ? "ok" : "not-found";
  }

  setHidden(url: string, hidden: boolean): boolean {
    const result = this.db.prepare("UPDATE repos SET hidden = ? WHERE url = ?").run(hidden ? 1 : 0, this.key(url));
    return result.changes > 0;
  }

  has(url: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM repos WHERE url = ? LIMIT 1").get(this.key(url));
    return row !== undefined;
  }
}
