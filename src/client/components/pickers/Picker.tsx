/**
 * The shared control for choosing a model, a harness and the like (docs/261-configurable-reviewer
 * req 13). The state is not shared: the composer's pickers are optimistic, and the reviewer slots
 * must not be, because a change to one slot can re-rank the other.
 */

import { Children, forwardRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { CaretDownIcon, CheckIcon, LockIcon } from "@phosphor-icons/react";
import { INSET_FOCUS_RING, ICON_SIZE } from "../../design-tokens.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "../ui/dropdown-menu.js";

/**
 * Inset focus ring: the composer clips its children with `overflow-hidden`, which cuts off
 * the default ring.
 */
const PICKER_TRIGGER_BASE =
  `flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors font-medium text-(--color-text-secondary) ${INSET_FOCUS_RING}`;

export const PICKER_TRIGGER_CLASS =
  `${PICKER_TRIGGER_BASE} disabled:opacity-50 disabled:cursor-not-allowed`;

const PICKER_TRIGGER_LOCKED_CLASS = `${PICKER_TRIGGER_BASE} disabled:cursor-default`;

interface PickerTriggerProps extends ComponentPropsWithoutRef<"button"> {
  /** What the control currently holds. Never empty — a blank trigger is unclickable-looking. */
  label: string;

  icon?: ReactNode;
  /**
   * Not merely disabled — *cannot* change, ever, for a stated reason (the
   * composer's pinned harness). Renders a lock where the caret goes, because a
   * caret on a control that will never open is a lie the user has to click to
   * discover.
   */
  locked?: boolean;
}

/**
 * `forwardRef` and the prop spread are needed: Radix's `DropdownMenuTrigger asChild` clones
 * this element to attach its ref and handlers.
 */
export const PickerTrigger = forwardRef<HTMLButtonElement, PickerTriggerProps>(
  ({ label, icon, locked, disabled, className, ...rest }, ref) => {
    const inert = disabled || locked;

    const lockedOnly = locked && !disabled;
    return (
      <button
        ref={ref}
        disabled={inert}
        className={`${lockedOnly ? PICKER_TRIGGER_LOCKED_CLASS : PICKER_TRIGGER_CLASS} ${
          inert ? "cursor-default" : "hover:bg-(--color-bg-hover) cursor-pointer"
        }${className ? ` ${className}` : ""}`}
        {...rest}
      >
        {icon}
        <span className="truncate">{label}</span>
        {/* Always present and the same size: `disabled` changes on every reconnect, and a
            missing caret would shift the composer row. */}
        {locked ? (
          <LockIcon size={ICON_SIZE.XS} className="text-(--color-text-tertiary)" />
        ) : (
          <CaretDownIcon size={ICON_SIZE.XS} />
        )}
      </button>
    );
  },
);
PickerTrigger.displayName = "PickerTrigger";

/**
 * A trigger plus its menu. Callers supply {@link PickerOption} children.
 *
 * `side`/`align` are props rather than constants because the composer opens
 * upward out of a bottom-anchored row and Settings opens downward out of a
 * card; everything else about the menu is fixed here on purpose.
 */
export function Picker({
  label,
  icon,
  locked,
  lockedTitle,
  title,
  ariaLabel,
  triggerTestId,
  menuTestId,
  menuLabel,
  menuWidth = "w-60",
  side,
  align = "start",
  disabled,
  whenEmpty = "hide",
  children,
}: {
  label: string;
  icon?: ReactNode;
  locked?: boolean;

  lockedTitle?: string;
  title?: string;
  ariaLabel: string;
  triggerTestId?: string;
  menuTestId?: string;

  menuLabel?: string;
  menuWidth?: string;
  side?: "top" | "bottom";
  align?: "start" | "end";
  disabled?: boolean;
  /**
   * What to do with nothing to pick (docs/261-configurable-reviewer req 14). `hide` renders
   * nothing. `readout` keeps an inert trigger, because the composer's row is also a status line;
   * its menu is still never rendered.
   */
  whenEmpty?: "hide" | "readout";
  children: ReactNode;
}) {
  /**
   * No menu when empty (docs/261-configurable-reviewer req 14). `disabled` is not enough: Radix
   * opens on `pointerdown` even when the button is disabled. `Children.toArray` drops the `null`
   * and `false` slots that `Children.count` counts.
   */
  if (Children.toArray(children).length === 0) {
    if (whenEmpty === "hide") return null;
    return (
      <PickerTrigger
        label={label}
        icon={icon}
        disabled
        title={title}
        aria-label={ariaLabel}
        data-testid={triggerTestId}
      />
    );
  }

  /** Rendered without a menu when locked, for the same reason. */
  if (locked) {
    return (
      <PickerTrigger
        label={label}
        icon={icon}
        locked
        disabled={disabled}
        title={lockedTitle}
        aria-label={ariaLabel}
        data-testid={triggerTestId}
      />
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PickerTrigger
          label={label}
          icon={icon}
          disabled={disabled}
          title={title}
          aria-label={ariaLabel}
          data-testid={triggerTestId}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={align} className={menuWidth} data-testid={menuTestId}>
        {menuLabel && <DropdownMenuLabel>{menuLabel}</DropdownMenuLabel>}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function PickerOption({
  label,
  detail,
  leading,
  selected,
  disabled,
  trailing,
  indent = false,
  onSelect,
  testId,
  className = "",
}: {
  label: string;
  detail?: string;

  leading?: ReactNode;
  selected?: boolean;
  disabled?: boolean;

  trailing?: ReactNode;

  indent?: boolean;
  onSelect: () => void;
  testId?: string;
  className?: string;
}) {
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      disabled={disabled}
      className={`${indent ? "pl-5 pr-3" : "px-3"} py-1.5 text-sm ${
        selected ? "bg-(--color-accent-subtle) text-(--color-text-link)" : ""
      }${className ? ` ${className}` : ""}`}
      data-testid={testId}
    >
      {leading && <span className="flex w-3 shrink-0 justify-center">{leading}</span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {detail && (
          <span className="block truncate text-xs text-(--color-text-tertiary)">{detail}</span>
        )}
      </span>
      {trailing}
      <span className="flex w-4 shrink-0 justify-end">
        {selected && <CheckIcon size={ICON_SIZE.SM} className="text-(--color-accent)" />}
      </span>
    </DropdownMenuItem>
  );
}
