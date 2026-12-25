/**
 * The composer's role control (docs/272-user-selectable-roles). A selected role replaces the
 * harness, model and reasoning selectors (req 5); its parameters are reached from inside its
 * menu (reqs 14, 15).
 * The first turn locks the choice of role; model and reasoning stay adjustable (req 4). The
 * mark appears only once the user has a role (req 16).
 */

import { useMemo } from "react";
import { BaseballCapIcon, CaretDownIcon, LockIcon } from "@phosphor-icons/react";
import { ICON_SIZE, INSET_FOCUS_RING } from "../../design-tokens.js";
import { PickerOption } from "../pickers/Picker.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "../ui/dropdown-menu.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import type { RoleView } from "../../../server/shared/types/agent-types.js";

/** The reserved reviewer, which is never offered to a user (req 10). */
const RESERVED_ROLE_NAME = "reviewer";

export const ROLE_LOCKED_REASON =
  "A role can only be chosen before the session's first message. "
  + "The model and reasoning level it set stay changeable.";

/**
 * The one look of "a role is in force", worn by the wide row and the narrow anchor.
 * Appearance only: the two differ in layout, so layout belongs to each call site.
 */
const ROLE_PILL_BASE =
  `items-center gap-1.5 rounded-full bg-(--color-accent-subtle) px-2.5 py-1 text-xs font-medium `
  + `text-(--color-accent) ${INSET_FOCUS_RING}`;

export const ROLE_PILL_CLASS =
  `${ROLE_PILL_BASE} transition-colors hover:brightness-95 disabled:cursor-not-allowed `
  + `disabled:opacity-50`;

/**
 * A locked role is the readout of what the session runs on, not a control to wait for, so it
 * is not dimmed.
 */
const ROLE_PILL_LOCKED_CLASS = `${ROLE_PILL_BASE} cursor-default`;

const ROLE_MARK_CLASS =
  `items-center gap-1.5 rounded-lg p-1.5 text-xs font-medium text-(--color-text-tertiary) `
  + `transition-colors hover:bg-(--color-bg-hover) hover:text-(--color-text-secondary) `
  + `disabled:cursor-not-allowed disabled:opacity-50 ${INSET_FOCUS_RING}`;

/**
 * One line saying why a role cannot be started, or `undefined` when it can.
 *
 * The three reasons are kept apart, exactly as Settings keeps them apart, because
 * the remedy differs in each and collapsing them sends the user to the wrong
 * place: only the first is the role's own fault (req 9).
 */
export function roleUnavailableDetail(role: RoleView): string | undefined {
  switch (role.unavailableReason) {
    case "stranded":
      return "Needs fixing in Settings";
    case "disconnected":
      return "Its provider is disconnected";
    case "quota_exhausted":
      return "Its quota is spent";
    default:
      return undefined;
  }
}

function roleDetail(role: RoleView): string | undefined {
  const unavailable = roleUnavailableDetail(role);
  if (unavailable) return unavailable;
  if (role.description) return role.description;
  if (!role.resolved) return undefined;
  return `${role.resolved.harnessName} · ${role.resolved.label}`;
}

/**
 * The roles a user may pick, shared with the narrow layout's menu. The reviewer is left out
 * of `roles` and `hasRoles`: it exists on every install, and it resolves its params against
 * other work (req 10).
 */
export function useRolePickerState(): {
  roles: RoleView[];
  hasRoles: boolean;
} {
  const allRoles = useSettingsStore((s) => s.roles);
  const roles = useMemo(
    () => allRoles.filter((role) => !role.reserved && role.name !== RESERVED_ROLE_NAME),
    [allRoles],
  );
  return { roles, hasRoles: roles.length > 0 };
}

export function RoleSelector({
  roles,
  selectedRole,
  onSelectRole,
  onAdjustParameters,
  disabled = false,
  locked = false,
}: {
  roles: RoleView[];
  /** The role in force, or undefined. Never derived from the parameters (req 13). */
  selectedRole?: string | undefined;

  onSelectRole: (roleName: string | undefined) => void;
  /**
   * "Adjust parameters…" — bring the three controls the role replaced back into
   * the row (req 15). Absent when no role is selected, because then they are
   * already there.
   */
  onAdjustParameters?: (() => void) | undefined;
  disabled?: boolean;
  /**
   * The session has taken its first turn, so no role can be CHOSEN any more
   * (req 4) — not "no role applies": the role in force keeps its name, keeps
   * setting what the session runs on, and keeps offering its parameters through
   * `onAdjustParameters`.
   *
   * Rendered as the same lock the pinned harness uses. The caret beside it is
   * drawn only while there is something to open, because a caret on a control
   * that will never open is a lie the user has to click to discover.
   */
  locked?: boolean;
}) {

  if (roles.length === 0 && !selectedRole) return null;

  /* A locked control offers "Adjust parameters…" and no roles, because the server refuses
     `set_role` on a pinned session (reqs 4, 15).
     Once that is used, the menu must be absent: only the child button would be disabled, and
     Radix's own `pointerdown` handler would still open the menu. */
  if (locked) {
    if (!selectedRole) return null;
    if (onAdjustParameters) {
      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-label={`Role: ${selectedRole}`}
              title={ROLE_LOCKED_REASON}
              data-testid="role-selector-trigger"
              className={`flex shrink-0 ${ROLE_PILL_CLASS}`}
            >
              <BaseballCapIcon size={ICON_SIZE.SM} className="shrink-0" />
              <span className="truncate">{selectedRole}</span>
              {/* Both marks, and both earn their place: the lock says the role
                  itself will not change, the caret says something still opens. */}
              <LockIcon size={ICON_SIZE.XS} className="shrink-0" />
              <CaretDownIcon size={ICON_SIZE.XS} className="shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            className="w-64"
            data-testid="role-selector-menu"
          >
            <DropdownMenuLabel>Role</DropdownMenuLabel>
            {/* The lock states what it does NOT reach, in the shape
                `lockedHarnessReason` uses. A lock naming only a prohibition is
                what made "I cannot adjust the parameters" the natural reading. */}
            <p className="px-3 pb-1.5 text-xs text-(--color-text-tertiary)">{ROLE_LOCKED_REASON}</p>
            <DropdownMenuSeparator />
            <PickerOption
              label="Adjust parameters…"
              detail="Show the harness, model and level this role set"
              onSelect={onAdjustParameters}
              testId="role-adjust-parameters"
            />
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    return (
      /*
        The `title` is on the WRAPPER, not only on the button, because Chrome
        dispatches no mouse events to a disabled control and so shows no tooltip
        for one — which would leave the lock stating a rule the user cannot read.
        The button keeps its own copy for the browsers that do.
      */
      <span className="flex min-w-0" title={ROLE_LOCKED_REASON}>
        <button
          type="button"
          disabled
          aria-label={`Role: ${selectedRole}`}
          title={ROLE_LOCKED_REASON}
          data-testid="role-selector-trigger"
          className={`flex shrink-0 ${ROLE_PILL_LOCKED_CLASS}`}
        >
          <BaseballCapIcon size={ICON_SIZE.SM} className="shrink-0" />
          <span className="truncate">{selectedRole}</span>
          <LockIcon size={ICON_SIZE.XS} className="shrink-0" />
        </button>
      </span>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={selectedRole ? `Role: ${selectedRole}` : "Choose a role"}
          title={selectedRole ? `Role: ${selectedRole}` : "Choose a role"}
          data-testid="role-selector-trigger"

          className={`flex shrink-0 ${selectedRole ? ROLE_PILL_CLASS : ROLE_MARK_CLASS}`}
        >
          <BaseballCapIcon size={ICON_SIZE.SM} className="shrink-0" />
          {/*
            req 16 — with no role selected the control is the mark and NOTHING
            else: no label, and no caret either. A caret would be chrome on a
            9px-wide control, and the empty state is stable (unlike the value
            triggers, whose caret is kept through every disable so the row does
            not jump).
          */}
          {selectedRole && <span className="truncate">{selectedRole}</span>}
          {selectedRole && <CaretDownIcon size={ICON_SIZE.XS} className="shrink-0" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-64" data-testid="role-selector-menu">
        <DropdownMenuLabel>Role</DropdownMenuLabel>
        {/* req 18 — the way to select none, and what the list shows as chosen
            while none is in force. First, because it is the state every other
            row is a departure from. */}
        <PickerOption
          label="No role"
          detail="Run this session without a role's standing instructions"
          selected={!selectedRole}
          onSelect={() => onSelectRole(undefined)}
          testId="role-option-none"
        />
        {roles.map((role) => {
          const unavailable = roleUnavailableDetail(role);
          const detail = roleDetail(role);
          return (
            <PickerOption
              key={role.name}
              label={role.name}
              {...(detail ? { detail } : {})}
              selected={role.name === selectedRole}
              // Shown with its reason rather than hidden (req 9).
              disabled={Boolean(unavailable)}
              onSelect={() => onSelectRole(role.name)}
              testId={`role-option-${role.name}`}
            />
          );
        })}
        {onAdjustParameters && (
          <>
            <DropdownMenuSeparator />
            <PickerOption
              label="Adjust parameters…"
              detail="Show the harness, model and level this role set"
              onSelect={onAdjustParameters}
              testId="role-adjust-parameters"
            />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
