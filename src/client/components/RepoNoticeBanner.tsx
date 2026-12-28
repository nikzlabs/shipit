import { WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { parseRepoLabel, parseRepoName } from "../utils/repo-label.js";
import type { RepoNotice } from "../../server/shared/types.js";
import { Button } from "./ui/button.js";
import { CopyButton } from "./ui/copy-button.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";

interface Item {
  repoUrl: string;
  notice: RepoNotice;
}

const ACTIONS: Record<NonNullable<RepoNotice["action"]>, { label: string; open: (repoUrl: string) => void }> = {
  "project-secrets": {
    label: "Open Project Settings → Secrets",
    open: (repoUrl) => useUiStore.getState().setProjectSettingsRepoUrl(repoUrl, "secrets"),
  },
  integrations: {
    label: "Open Settings → Integrations",
    open: () => {
      useUiStore.getState().setSettingsTab("integrations");
      useUiStore.getState().setSettingsOpen(true);
    },
  },
};

async function dismiss({ repoUrl, notice }: Item): Promise<void> {
  try {
    const res = await fetch("/api/repos/notices/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: repoUrl, source: notice.source, problem: notice.problem }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Only this notice: the list may have changed since the request left.
    useRepoStore.setState((s) => ({
      repos: s.repos.map((r) => r.url === repoUrl
        ? { ...r, notices: r.notices?.filter((n) => n.source !== notice.source || n.problem !== notice.problem) }
        : r),
    }));
  } catch (err) {
    console.error("[repo-notices] dismiss failed:", err);
    useUiStore.getState().setToast({ message: "Failed to dismiss the notice", variant: "error" });
  }
}

function WithCode({ text }: { text: string }) {
  return text.split("`").map((part, i) => i % 2 === 0
    ? part
    : <code key={i} className="rounded bg-(--color-bg-secondary) px-1 wrap-anywhere">{part}</code>);
}

function NoticeDetails({ repoUrl, notice }: Item) {
  const action = notice.action ? ACTIONS[notice.action] : undefined;
  return (
    <section className="space-y-2 p-3" aria-label={parseRepoLabel(repoUrl)}>
      <h2 className="text-sm font-semibold break-words">{notice.title}</h2>
      <p className="text-(--color-text-secondary) break-all">{parseRepoLabel(repoUrl)}</p>
      <p><WithCode text={notice.detail} /></p>
      <h3 className="font-semibold">To fix it</h3>
      <p><WithCode text={notice.fix} /></p>
      {notice.snippet && (
        <div className="relative rounded bg-(--color-bg-secondary)">
          <pre className="overflow-x-auto p-2 pr-16 font-mono">{notice.snippet.trimEnd()}</pre>
          <CopyButton text={notice.snippet} className="absolute right-1 top-1" />
        </div>
      )}
      <p className="text-(--color-text-secondary)">ShipIt keeps trying. This notice goes away after the next success.</p>
      <div className="flex flex-wrap gap-2 pt-1">
        {action && <Button onClick={() => action.open(repoUrl)}>{action.label}</Button>}
        <Button variant="secondary" onClick={() => void dismiss({ repoUrl, notice })}>Dismiss</Button>
      </div>
    </section>
  );
}

/** A repository's background task keeps failing until the user acts (docs/358-repo-attention-notice). */
export function RepoNoticeBanner() {
  const repos = useRepoStore((s) => s.repos);
  const items: Item[] = repos.filter((r) => !r.hidden)
    .flatMap((r) => (r.notices ?? []).map((notice) => ({ repoUrl: r.url, notice })));
  const [first] = items;
  if (!first) return null;
  const only = items.length === 1;

  return (
    <div
      role="status"
      className="flex items-center gap-2 px-3 py-1.5 text-xs border-b border-(--color-attention) bg-[color-mix(in_srgb,var(--color-attention)_22%,var(--color-bg-primary))] text-(--color-text-primary)"
    >
      <WarningCircleIcon size={ICON_SIZE.SM} weight="fill" className="shrink-0 text-(--color-attention-text)" />
      <span className="min-w-0 break-words">
        {only
          ? <><span className="font-semibold">{parseRepoName(first.repoUrl)}</span>: {first.notice.title}</>
          : <span className="font-semibold">{items.length} repository problems need your attention</span>}
      </span>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary" size="sm" className="shrink-0">{only ? "How to fix" : "Show"}</Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="What is wrong and how to fix it"
          collisionPadding={12}
          className="w-[28rem] max-w-[calc(100vw-1.5rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto divide-y divide-(--color-border-primary) text-xs text-(--color-text-primary)"
        >
          {items.map((item) => <NoticeDetails key={`${item.notice.source} ${item.repoUrl}`} {...item} />)}
        </PopoverContent>
      </Popover>
      {only && (
        <button
          type="button"
          onClick={() => void dismiss(first)}
          aria-label="Dismiss notice"
          title="Dismiss until the problem changes"
          className="ml-auto shrink-0 rounded p-1.5 hover:bg-(--color-bg-hover)"
        >
          <XIcon size={ICON_SIZE.SM} />
        </button>
      )}
    </div>
  );
}
