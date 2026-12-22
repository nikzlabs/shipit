/**
 * The "Start session" call-to-action shared by the Issues list rows and the
 * inline issue detail footer (docs/170). Both seed a ShipIt session from an
 * issue, so they share one button: the `cta` Button variant by default (a
 * subtle accent tint that fills to solid on hover — calm enough to repeat on
 * every list row) plus a rocket that lifts off on hover. The detail footer
 * overrides `variant` to solid `primary`, since there it's the single main
 * action rather than one of many list rows. Centralized so the rocket and
 * sizing treatment can't drift between the two surfaces.
 *
 * Sized with the standard `md` (32px) so it lines up with every other text
 * button in the app — no bespoke height override anymore. Only the `cta`
 * variant and the rocket animation are particular to this button.
 *
 * ## Repository picker (docs/236)
 *
 * When more than one repo is registered the button becomes a **split control**:
 * the main half starts in the default repo (one click, exactly as before) and a
 * caret half opens a menu of every repo so the user can start the issue in a
 * *different* one. A declared tracker is frequently a planning repository or a
 * Linear team shared across projects (docs/248), so the issue you want to work
 * on often belongs to a repo other than the session you're sitting in; without
 * this the user has to switch repos in the sidebar, open a new session, come
 * back to the Issues tab and find the issue again.
 *
 * The caret is a separate `<Button>` rather than a wrapping menu so the primary
 * action keeps its single-click cost — the picker is the deliberate detour, not
 * the default path.
 */

import type { MouseEvent } from "react";
import { CaretDownIcon, CircleNotchIcon, RocketLaunchIcon } from "@phosphor-icons/react";
import { Button, type ButtonProps } from "./ui/button.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "./ui/dropdown-menu.js";
import { parseRepoName } from "../utils/repo-label.js";
import { cn } from "../utils/cn.js";
import type { RepoInfo } from "../../server/shared/types.js";

export function StartSessionButton({
  label = "Start session",
  disabled,
  title,
  onClick,
  className,
  variant = "cta",
  repos,
  targetRepoUrl,
  onStartInRepo,
  busy = false,
}: {

  label?: string;
  disabled?: boolean;
  title?: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;

  className?: string;

  variant?: ButtonProps["variant"];

  repos?: RepoInfo[];

  targetRepoUrl?: string;

  onStartInRepo?: (repoUrl: string) => void;

  busy?: boolean;
}) {
  const showPicker = Boolean(onStartInRepo) && (repos?.length ?? 0) > 1;

  const main = (
    <Button
      variant={variant}

      size="md"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      title={title}
      onClick={onClick}
      className={cn("group/ss", showPicker ? "flex-1 rounded-r-none" : className)}
    >
      {busy ? (
        <CircleNotchIcon size={16} className="animate-spin" />
      ) : (
        <RocketLaunchIcon
          size={16}
          className="transition-transform duration-200 ease-out group-hover/ss:-translate-y-0.5 group-hover/ss:translate-x-0.5"
        />
      )}
      {label}
    </Button>
  );

  if (!showPicker) return main;

  return (

    <div className={cn("inline-flex items-stretch", className)}>
      {main}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant={variant}
            size="md"
            disabled={disabled || busy}
            aria-label="Start session in another repository"
            title="Start session in another repository"

            className="rounded-l-none -ml-px px-1.5 shadow-[inset_1px_0_0_0_color-mix(in_oklab,currentColor_25%,transparent)]"
            onClick={(e) => e.stopPropagation()}
          >
            <CaretDownIcon size={12} weight="bold" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-56"

          onClick={(e) => e.stopPropagation()}
        >
          <DropdownMenuLabel>Start session in</DropdownMenuLabel>
          {repos?.map((repo) => {
            const isTarget = repo.url === targetRepoUrl;
            const cloning = repo.status === "cloning";
            return (
              <DropdownMenuItem
                key={repo.url}
                disabled={cloning}
                onSelect={() => onStartInRepo?.(repo.url)}
                className={isTarget ? "text-(--color-text-primary)" : "text-(--color-text-secondary)"}
              >
                <span className={`w-3 text-center ${isTarget ? "text-(--color-success)" : "opacity-0"}`}>
                  ✓
                </span>
                <span className="truncate flex-1 text-left">{parseRepoName(repo.url)}</span>
                {cloning && (
                  <span className="text-[9px] text-(--color-warning) animate-pulse">cloning</span>
                )}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
