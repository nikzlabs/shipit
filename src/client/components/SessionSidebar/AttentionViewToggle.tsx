import { ChatsIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { Button } from "../ui/button.js";
import { WithTooltip } from "../ui/tooltip.js";

interface AttentionViewToggleProps {

  active: boolean;

  count: number;
  onToggle: () => void;

  side?: "top" | "right";
}

/**
 * docs/260-attention-sidebar-view reqs 1, 4, 5: the count shows in both views.
 * Use `--color-attention-text`: `--color-attention` fails small-text contrast on light themes
 * (`attention-contrast.test.ts`).
 */
export function AttentionViewToggle({ active, count, onToggle, side }: AttentionViewToggleProps) {

  const label = active
    ? count === 0
      ? "Show all sessions"
      : `Show all sessions (${count} need you)`
    : count === 0
      ? "Show sessions that need you"
      : `Show sessions that need you (${count})`;

  return (
    <WithTooltip label={label} side={side}>
      <Button
        variant="ghost"
        size="sm"
        onClick={onToggle}
        aria-pressed={active}
        aria-label={label}
        className={`px-1.5! h-7 gap-1 ${
          active
            ? "bg-(--color-bg-tertiary) text-(--color-attention-text)"
            : "text-(--color-text-tertiary)"
        }`}
      >
        <ChatsIcon size={ICON_SIZE.SM} weight={active ? "fill" : "regular"} className="shrink-0" />
        {count > 0 && (
          <span className="text-[10px] font-bold leading-none text-(--color-attention-text)">
            {count}
          </span>
        )}
      </Button>
    </WithTooltip>
  );
}
