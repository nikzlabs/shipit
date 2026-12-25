/**
 * Shared by the Issues list rows (`cta`) and the issue detail footer (`primary`). With
 * several repos it is a split control (docs/236-issue-session-repo-picker): the caret is a
 * separate button, so the default repo stays one click.
 */

import type { MouseEvent } from "react";
import { CaretDownIcon, RocketLaunchIcon } from "@phosphor-icons/react";
import { Spinner } from "./Spinner.js";
import { RepoStatusLabel } from "./RepoStatusLabel.js";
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
        <Spinner size={16} />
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
            return (
              <DropdownMenuItem
                key={repo.url}
                disabled={repo.status !== "ready"}
                onSelect={() => onStartInRepo?.(repo.url)}
                className={isTarget ? "text-(--color-text-primary)" : "text-(--color-text-secondary)"}
              >
                <span className={`w-3 text-center ${isTarget ? "text-(--color-success)" : "opacity-0"}`}>
                  ✓
                </span>
                <span className="truncate flex-1 text-left">{parseRepoName(repo.url)}</span>
                <RepoStatusLabel status={repo.status} />
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
