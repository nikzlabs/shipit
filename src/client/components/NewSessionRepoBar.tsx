import { useMemo, useRef, useState } from "react";
import { CaretRightIcon, CheckIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Dialog, DialogOverlay, DialogPanel, DialogPortal, DialogTitle } from "./ui/dialog.js";
import { groupBandFill } from "./SessionSidebar/SessionGroup.js";
import { repoColorVar } from "../../server/shared/repo-colors.js";
import { RepoStatusLabel } from "./RepoStatusLabel.js";
import { parseRepoLabel } from "../utils/repo-label.js";
import type { RepoInfo } from "../../server/shared/types.js";

export function NewSessionRepoBar({
  repoSlug,
  repo,
  repos,
  onSelectRepo,
}: {

  repoSlug: string;

  repo: RepoInfo | undefined;

  repos: RepoInfo[];

  onSelectRepo: (repoUrl: string) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);

  const initialRowRef = useRef<HTMLButtonElement | null>(null);

  const barRef = useRef<HTMLButtonElement | null>(null);

  const color = repo?.colorIndex !== undefined ? repoColorVar(repo.colorIndex) : undefined;

  // Hidden repos stay out, except the current one.
  const pickable = useMemo(
    () => repos.filter((r) => !r.hidden || r.url === repo?.url),
    [repos, repo?.url],
  );

  return (
    <>
      <button
        type="button"
        ref={barRef}
        data-testid="new-session-repo-bar"
        onClick={() => setPickerOpen(true)}
        aria-label={`New session in ${repoSlug} — change repository`}
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}

        className="flex min-h-11 w-full items-center gap-2 border-b border-(--color-border-primary) bg-(--color-bg-primary) px-3 py-2.5 text-left md:h-10.25 md:min-h-0"
        style={{
          ...(color
            ? { borderLeftWidth: 3, borderLeftStyle: "solid", borderLeftColor: color, backgroundColor: groupBandFill(color) }
            : {}),
        }}
      >
        <span className="shrink-0 text-xs text-(--color-text-tertiary)">New session in</span>
        <span className="min-w-0 truncate text-sm font-semibold text-(--color-text-primary)">
          {repoSlug}
        </span>
        {repo && <RepoStatusLabel status={repo.status} />}
        <CaretRightIcon size={ICON_SIZE.SM} className="ml-auto shrink-0 text-(--color-text-tertiary)" />
      </button>

      {/* `DialogPanel`, not `DialogContent`, which is fullscreen under `md:`. Keep `Dialog`
          mounted, so closing it returns focus to the bar
          (docs/259-mobile-repo-context/plan.md). */}
      <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPanel

            aria-describedby={undefined}
            onOpenAutoFocus={(e) => {
              // Focus the current repo's row, not the first tabbable.
              if (!initialRowRef.current) return;
              e.preventDefault();
              initialRowRef.current.focus();
            }}
            onCloseAutoFocus={(e) => {
              if (!barRef.current) return;
              e.preventDefault();
              barRef.current.focus();
            }}
            className="fixed inset-x-0 bottom-0 z-50 max-h-[70vh] overflow-y-auto rounded-t-xl border-t border-(--color-border-secondary) bg-(--color-bg-elevated) pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 md:inset-x-auto md:bottom-auto md:left-1/2 md:top-1/2 md:w-72 md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:border md:pb-3 md:shadow-2xl"
          >
            <DialogTitle className="px-4 py-2 text-xs font-semibold uppercase tracking-wide text-(--color-text-tertiary)">
              Start this session in
            </DialogTitle>
            {pickable.map((r, i) => {
              const label = parseRepoLabel(r.url);

              const selected = repo ? r.url === repo.url : label === repoSlug;
              const swatch = r.colorIndex !== undefined ? repoColorVar(r.colorIndex) : undefined;
              return (
                <button
                  key={r.url}
                  type="button"

                  ref={selected || (!repo && i === 0) ? initialRowRef : undefined}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => {
                    setPickerOpen(false);

                    if (!selected) onSelectRepo(r.url);
                  }}
                  className={`flex w-full items-center gap-2.5 px-4 py-3 text-left text-sm ${
                    selected ? "bg-(--color-accent-subtle)" : "active:bg-(--color-bg-hover)"
                  }`}
                >
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full bg-(--color-text-tertiary)"
                    style={swatch ? { backgroundColor: swatch } : undefined}
                  />
                  <span className="min-w-0 truncate text-(--color-text-primary)">{label}</span>
                  <RepoStatusLabel status={r.status} />
                  {selected && (
                    <CheckIcon size={ICON_SIZE.SM} className="ml-auto shrink-0 text-(--color-accent)" />
                  )}
                </button>
              );
            })}
          </DialogPanel>
        </DialogPortal>
      </Dialog>
    </>
  );
}
