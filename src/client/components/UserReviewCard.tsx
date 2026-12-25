/**
 * Receipt for comments the user sent on a doc or diff. Styled like a user message, so it
 * does not read as agent output. It shows no status: the chat's
 * activity label does.
 */

import { useState } from "react";
import { CaretRightIcon, ChatTextIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";

export interface UserReviewCardProps {

  filePaths: string[];

  commentCount: number;

  prompt: string;
}

export function UserReviewCard({ filePaths, commentCount, prompt }: UserReviewCardProps) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const fileLabel = formatFileLabel(filePaths);
  const commentLabel = `${commentCount} comment${commentCount === 1 ? "" : "s"}`;

  return (
    <div
      data-testid="user-review-card"
      className="max-w-full min-w-0 rounded-lg border border-(--color-accent)/45 bg-(--color-accent-subtle) px-3.5 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-(--color-accent)">
        <ChatTextIcon size={ICON_SIZE.XS} />
        <span>Sent {commentLabel}</span>
      </div>

      <div
        className={`mt-1 text-[13px] break-all ${
          fileLabel ? "font-mono text-(--color-text-primary)" : "text-(--color-text-secondary)"
        }`}
      >
        {fileLabel || "on the diff"}
      </div>

      {prompt && (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setPromptExpanded((v) => !v)}
            data-testid="user-review-prompt-toggle"
            className="flex items-center gap-1 text-xs text-(--color-text-tertiary) hover:text-(--color-text-secondary) transition-colors cursor-pointer"
          >
            <CaretRightIcon
              size={ICON_SIZE.XS}
              className={`transition-transform ${promptExpanded ? "rotate-90" : ""}`}
            />
            <span>Prompt ({prompt.length} chars)</span>
          </button>
          {promptExpanded && (
            <div
              data-testid="user-review-prompt"

              className="mt-1.5 text-xs text-(--color-text-secondary) font-mono whitespace-pre-wrap rounded bg-(--color-bg-primary)/60 p-2 max-h-64 overflow-y-auto leading-5"
            >
              {prompt}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function formatFileLabel(filePaths: string[]): string {
  const [first, ...rest] = filePaths;
  if (!first) return "";
  if (rest.length === 0) return first;
  return `${first} +${rest.length} more`;
}
