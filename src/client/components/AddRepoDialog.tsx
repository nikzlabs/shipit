// eslint-disable-next-line no-restricted-imports -- useEffect: auto-close on async repo clone completion (reacts to external process finishing)
import { useState, useRef, useEffect } from "react";
import { Spinner } from "./Spinner.js";
import { GithubLogoIcon, EyeIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import type { RepoInfo } from "../../server/shared/types.js";
import { parseRepoLabel } from "../utils/repo-label.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Alert } from "./ui/banner.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";
import { GitHubTokenForm } from "./GitHubTokenForm.js";

interface AddRepoDialogProps {
  open: boolean;
  onClose: () => void;
  /** Resolves with the stored URL, which differs from a typed `owner/name`. Rejects with the reason to show. */
  onAdd: (url: string) => Promise<string | undefined>;
  onCreateNew: () => void;
  onRepoReady?: (url: string) => void;
  searchResults: { fullName: string; description: string | null; private: boolean; cloneUrl: string }[];
  onSearch: (query: string) => void | Promise<void>;
  repos: RepoInfo[];
  githubAuthenticated: boolean;
  onGitHubTokenSubmit: (token: string) => Promise<boolean | undefined>;
}

export function AddRepoDialog({ open, onClose, onAdd, onCreateNew, onRepoReady, searchResults, onSearch, repos, githubAuthenticated, onGitHubTokenSubmit }: AddRepoDialogProps) {
  const [query, setQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  /** Goes up on each opening, so an answer from an earlier one is ignored. */
  const openingRef = useRef(0);
  const prevOpenRef = useRef(false);
  if (open && !prevOpenRef.current) {
    openingRef.current += 1;
    setQuery("");
    setSubmitting(false);
    setPendingUrl(null);
    setAddError(null);
    if (githubAuthenticated && searchResults.length === 0) {
      setLoadingRepos(true);
      queueMicrotask(() => {
        // eslint-disable-next-line no-restricted-syntax -- Promise two-arg form for loading state
        Promise.resolve(onSearch("")).then(
          () => setLoadingRepos(false),
          () => setLoadingRepos(false),
        );
      });
    }
    queueMicrotask(() => inputRef.current?.focus());
  }
  prevOpenRef.current = open;

  const pendingRepo = pendingUrl ? repos.find((r) => r.url === pendingUrl) : null;
  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    // Closed: a clone that ends later, or a retry from the sidebar, must not move the user.
    if (open && pendingRepo?.status === "ready" && pendingUrl) {
      const url = pendingUrl;
      setPendingUrl(null);
      onClose();
      onRepoReady?.(url);
    }
  }, [open, pendingRepo?.status, pendingUrl, onClose, onRepoReady]);

  if (!open) return null;

  const handleInputChange = (value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const trimmed = value.trim();
    // Deleting back below the minimum length asks for the default personal-repo
    // list, so the results return to it instead of keeping the last query's.
    const next = trimmed.length >= 2 ? trimmed : "";
    debounceRef.current = setTimeout(() => onSearch(next), 300);
  };

  const handleSelect = async (url: string) => {
    const opening = openingRef.current;
    setSubmitting(true);
    setAddError(null);
    try {
      const stored = await onAdd(url);
      if (openingRef.current !== opening) return;
      setPendingUrl(stored ?? url);
    } catch (err) {
      if (openingRef.current !== opening) return;
      setPendingUrl(null);
      setAddError(`Could not add ${parseRepoLabel(url)}. ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (openingRef.current === opening) setSubmitting(false);
    }
  };

  const handleSubmitUrl = async () => {
    const url = query.trim();
    if (url) await handleSelect(url);
  };

  const isCloning = pendingRepo?.status === "cloning";

  const hiddenLabels = new Set(repos.filter((r) => r.hidden).map((r) => parseRepoLabel(r.url)));

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent className="w-full max-w-lg rounded-lg border-(--color-border-secondary)">
        <div className="flex items-center border-b border-(--color-border-secondary) px-4 py-3">
          <DialogTitle className="text-sm font-medium text-(--color-text-primary)">Add Repository</DialogTitle>
        </div>

        {!githubAuthenticated ? (
          <div className="p-4 space-y-4">
            <div className="flex flex-col items-center gap-3 text-center">
              <GithubLogoIcon size={40} weight="fill" className="text-(--color-text-primary)" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-(--color-text-primary)">Connect GitHub to add repositories</p>
                <p className="text-xs text-(--color-text-secondary)">
                  Importing and creating repositories is backed by GitHub. Connect an account to search your
                  repos, add by URL, and create new ones from a template.
                </p>
              </div>
            </div>
            <GitHubTokenForm onSubmit={onGitHubTokenSubmit} />
          </div>
        ) : (
        <div className="p-4">
          {isCloning && (
            <Alert variant="warning" className="mb-3 items-center">
              <Spinner size={ICON_SIZE.SM} className="text-(--color-warning)" />
              <span>Cloning repository...</span>
            </Alert>
          )}

          {addError && (
            <Alert variant="error" role="alert" className="mb-3">
              <span className="min-w-0 break-words">{addError}</span>
            </Alert>
          )}

          {pendingRepo?.status === "failed" && !submitting && (
            <Alert variant="error" role="alert" className="mb-3">
              <span className="min-w-0 break-words">
                Could not clone {parseRepoLabel(pendingRepo.url)}. {pendingRepo.cloneError}
              </span>
            </Alert>
          )}

          <div className="relative">
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSubmitUrl();
              }}
              placeholder="Search GitHub repos or paste a URL..."
              className="w-full rounded-md border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2 text-sm text-(--color-text-primary) placeholder-(--color-text-tertiary) focus:border-(--color-border-focus) focus:outline-none"
              disabled={submitting || isCloning}
            />
          </div>

          {loadingRepos && !isCloning && (
            <div className="mt-4 flex items-center justify-center gap-2 py-6">
              <Spinner size={ICON_SIZE.SM} className="text-(--color-text-tertiary)" />
              <span className="text-xs text-(--color-text-secondary)">Loading repositories...</span>
            </div>
          )}

          {searchResults.length > 0 && !isCloning && (
            <div className="mt-2 max-h-64 overflow-y-auto rounded-md border border-(--color-border-secondary)">
              {searchResults.map((repo) => {
                const isHidden = hiddenLabels.has(parseRepoLabel(repo.cloneUrl));
                return (
                <button
                  key={repo.cloneUrl}
                  onClick={() => handleSelect(repo.cloneUrl)}
                  disabled={submitting}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-(--color-bg-hover) transition-colors border-b border-(--color-border-primary)/50 last:border-b-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-(--color-text-primary) truncate">{repo.fullName}</span>
                      <Badge variant={repo.private ? "warning" : "success"} className="shrink-0 text-[10px]">
                        {repo.private ? "Private" : "Public"}
                      </Badge>
                    </div>
                    {isHidden ? (
                      <p className="mt-0.5 text-xs text-(--color-text-tertiary) truncate">Already added · hidden</p>
                    ) : repo.description ? (
                      <p className="mt-0.5 text-xs text-(--color-text-secondary) truncate">{repo.description}</p>
                    ) : null}
                  </div>
                  {isHidden && (
                    <span className="ml-auto flex shrink-0 items-center gap-1 rounded text-xs font-medium text-(--color-text-link) px-2 py-1">
                      <EyeIcon size={ICON_SIZE.XS} className="shrink-0" />
                      Show
                    </span>
                  )}
                </button>
                );
              })}
            </div>
          )}

          {query.trim().length > 0 && searchResults.length === 0 && !isCloning && !loadingRepos && (
            <p className="mt-2 text-xs text-(--color-text-secondary)">
              No results. Press Enter to add by URL.
            </p>
          )}
        </div>
        )}

        <div className="flex justify-between border-t border-(--color-border-secondary) px-4 py-3">
          {githubAuthenticated ? (
            <Button
              variant="ghost"
              size="md"
              onClick={onCreateNew}
              className="text-(--color-text-link) hover:text-(--color-accent)"
            >
              Create new repository
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="md"
              onClick={onClose}
            >
              Cancel
            </Button>
            {githubAuthenticated && (
              <Button
                size="md"
                onClick={handleSubmitUrl}
                disabled={!query.trim() || submitting || isCloning}
              >
                {submitting ? "Adding..." : "Add"}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
