/**
 * The roles and reviewers panels (docs/264-agent-roles, docs/308-data-driven-settings).
 * Nothing is optimistic: the server resolves every role, and its response replaces the list.
 */

import { useState } from "react";
import {
  BaseballCapIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";
import { Badge } from "../../ui/badge.js";
import { Button } from "../../ui/button.js";
import { BillingModePill } from "../../BillingModePill.js";
import { useSettingsStore } from "../../../stores/settings-store.js";
import { useUiStore } from "../../../stores/ui-store.js";
import { settingCopy } from "../declared.js";
import { ReviewerSection } from "../tabs/ReviewerSection.js";
import { RoleEditor } from "../roles/RoleEditor.js";
import type { RoleView, RoleWrite } from "../../../../server/shared/types/agent-types.js";

/**
 * After a failed write, because the server may have saved it. Silent, because the write error
 * is already shown.
 */
async function refetchRoles(): Promise<void> {
  try {
    const res = await fetch("/api/bootstrap");
    if (!res.ok) return;
    const data = (await res.json()) as { settings?: { roles?: RoleView[] } };
    if (data.settings?.roles) useSettingsStore.getState().setRoles(data.settings.roles);
  } catch {
    // Still offline. The next `agent_list` push or reload reconciles.
  }
}

interface EditorTarget {
  role: RoleView | undefined;
}

export function RolesSettings() {
  // A registered component takes the setting's key and nothing else, so what it
  // needs beyond that is a read; the children below take it as a prop.
  const agentList = useUiStore((s) => s.agentList);
  const roles = useSettingsStore((s) => s.roles);
  const [editing, setEditing] = useState<EditorTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const reviewer = roles.find((role) => role.reserved);
  const pinned = roles.filter((role) => !role.reserved);

  const save = async (name: string, write: RoleWrite | null): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roles: { [name]: write } }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const result = (await res.json()) as { roles?: RoleView[] };
      if (result.roles) useSettingsStore.getState().setRoles(result.roles);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to save the role";

      if (write === null) useUiStore.getState().setToast({ message, variant: "error" });
      else setError(message);
      console.error("[settings] save role failed:", err);

      void refetchRoles();
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="roles-settings">
      <section className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            {/* The composer shows this mark without its name, so the name is given here
                (docs/272-user-selectable-roles req 16). */}
            <h3
              className="flex items-center gap-1.5 text-sm font-medium text-(--color-text-primary)"
            >
              <BaseballCapIcon
                size={ICON_SIZE.SM}
                className="shrink-0 text-(--color-text-tertiary)"
                aria-hidden
              />
              {settingCopy("roles").label}
            </h3>
            <p className="mt-0.5 text-xs text-(--color-text-tertiary)">
              {settingCopy("roles").description}
            </p>
            {/* Not the setting's own words: where the roles are USED, which the
                declaration has no reason to carry. */}
            <p className="mt-0.5 text-xs text-(--color-text-tertiary)">
              Pick one in the composer to start a session on it, or name it to an agent.
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="shrink-0"
            onClick={() => { setError(undefined); setEditing({ role: undefined }); }}
            data-testid="role-new"
          >
            <PlusIcon size={ICON_SIZE.XS} />
            New role
          </Button>
        </div>

        {pinned.length === 0 ? (
          <p
            className="rounded-md border border-dashed border-(--color-border-secondary) p-6 text-center text-sm text-(--color-text-secondary)"
            data-testid="roles-empty"
          >
            No roles yet. The reviewer below is always available; add a role for any other job you
            start an agent for.
          </p>
        ) : (
          pinned.map((role) => (
            <RoleRow
              key={role.name}
              role={role}
              busy={busy}
              onOpen={() => { setError(undefined); setEditing({ role }); }}
              onDelete={() => void save(role.name, null)}
            />
          ))
        )}
      </section>

      {/* The reviewer follows the roles it is one of. The divider is applied
          here rather than inside `ReviewerSection`, so the section stays a
          block that does not know what precedes it. */}
      <div className="border-t border-(--color-border-secondary) pt-4">
        <ReviewerSection
          agentList={agentList}
          metadata={
            reviewer && (
              <RoleMetadata
                role={reviewer}
                onEdit={() => { setError(undefined); setEditing({ role: reviewer }); }}
              />
            )
          }
        />
      </div>

      {editing && (
        <RoleEditor
          // Remounts on target change, so a draft never carries over to another role.
          key={editing.role?.name ?? "__new__"}
          role={editing.role}
          agentList={agentList}
          busy={busy}
          error={error}
          onCancel={() => { setEditing(null); setError(undefined); }}
          onSave={(name, write) => {
            void (async () => {
              if (await save(name, write)) setEditing(null);
            })();
          }}
        />
      )}
    </div>
  );
}

function RoleMetadata({ role, onEdit }: { role: RoleView; onEdit: () => void }) {
  return (
    <div className="flex items-start justify-between gap-2" data-testid="reviewer-metadata">
      <div className="min-w-0 text-xs text-(--color-text-secondary)">
        <p data-testid="reviewer-description">
          {role.description || <span className="text-(--color-text-tertiary)">No description</span>}
        </p>
        {role.prompt && (
          <p
            className="mt-1 line-clamp-2 whitespace-pre-wrap text-(--color-text-tertiary)"
            data-testid="reviewer-prompt"
          >
            {role.prompt}
          </p>
        )}
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        onClick={onEdit}
        data-testid="reviewer-edit"
        aria-label="Edit the reviewer role"
      >
        <PencilSimpleIcon size={ICON_SIZE.XS} />
        Edit
      </Button>
    </div>
  );
}

/**
 * One pinned role, as a summary.
 *
 * **An unresolved role renders its raw stored tuple** and keeps both controls.
 * That is the case a picker-based list gets wrong by default: with no eligible
 * row to match, a resolution-only row would either disappear or show the first
 * available value, and a role the user cannot see is a role they cannot fix.
 * Which of the three unavailable states it is decides the sentence, because the
 * remedy differs in each — an edit, a reconnected service, or nothing at all.
 */
function RoleRow({
  role,
  busy,
  onOpen,
  onDelete,
}: {
  role: RoleView;
  busy: boolean;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { resolved } = role;
  const stored = role.params.kind === "pinned" ? role.params : undefined;
  return (
    <div
      className="shrink-0 overflow-hidden rounded-md border border-(--color-border-secondary) p-3"
      data-testid={`role-row-${role.name}`}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate text-sm font-medium text-(--color-text-primary)">{role.name}</h4>
            {role.unavailableReason && (
              <Badge
                variant={role.unavailableReason === "stranded" ? "error" : "warning"}
                className="px-1.5 text-[10px]"
                data-testid={`role-state-${role.name}`}
              >
                {UNAVAILABLE_LABEL[role.unavailableReason]}
              </Badge>
            )}
          </div>
          {role.description && (
            <p className="mt-0.5 truncate text-xs text-(--color-text-secondary)">
              {role.description}
            </p>
          )}
          <div
            className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-(--color-text-tertiary)"
            data-testid={`role-resolution-${role.name}`}
          >
            {resolved ? (
              <>
                <span>{resolved.serviceName}</span>
                <BillingModePill billingMode={resolved.billingMode} />
                <span>
                  · {resolved.label}, running on {resolved.harnessName} at{" "}
                  {resolved.reasoningLabel ?? resolved.reasoningEffort ?? "Default"}
                </span>
              </>
            ) : (
              stored && (
                <>
                  {/*
                    The RAW stored tuple, ids and all — there is no resolution to
                    render, and a role that vanished from the list because its
                    model was retired could never be repaired.
                  */}
                  <span data-testid={`role-stored-${role.name}`}>
                    {stored.serviceId}
                  </span>
                  <BillingModePill billingMode={stored.billingMode} />
                  <span>
                    · {stored.modelId}, on {stored.harnessId} at{" "}
                    {stored.reasoningEffort ?? "Default"}
                  </span>
                </>
              )
            )}
          </div>
          {role.unavailableReason && (
            <p
              className="mt-1 flex items-start gap-1.5 text-xs text-(--color-warning)"
              data-testid={`role-unavailable-${role.name}`}
            >
              <WarningIcon size={ICON_SIZE.XS} className="mt-0.5 shrink-0" />
              <span>{unavailableDetail(role)}</span>
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={onOpen}
            data-testid={`role-open-${role.name}`}
            aria-label={`Edit ${role.name}`}
          >
            <PencilSimpleIcon size={ICON_SIZE.XS} />
            Edit
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={onDelete}
            aria-label={`Delete ${role.name}`}
            className="text-(--color-error) hover:text-(--color-error)"
            data-testid={`role-delete-${role.name}`}
          >
            <TrashIcon size={ICON_SIZE.XS} />
          </Button>
        </div>
      </div>
    </div>
  );
}

const UNAVAILABLE_LABEL: Record<string, string> = {
  stranded: "Needs fixing",
  disconnected: "Provider disconnected",
  quota_exhausted: "Quota spent",
};

/**
 * Why it cannot run, in the words of the remedy — three states, three different
 * places to go. Only `stranded` is the role's own fault; telling a user to edit
 * a perfectly good role because a subscription is spent would be wrong.
 */
function unavailableDetail(role: RoleView): string {
  switch (role.unavailableReason) {
    case "stranded":
      return role.invalidField
        ? `Its ${FIELD_LABEL[role.invalidField]} is no longer valid — edit the role to re-point it.`
        : "Part of what it names no longer exists — edit the role to re-point it.";
    case "disconnected":
      return "The provider it names has no usable credential — reconnect it under Model providers. The role itself is fine.";
    case "quota_exhausted":
      return role.earliestResetAt
        ? `Its subscription is spent until ${new Date(role.earliestResetAt).toLocaleString()}. Nothing to fix.`
        : "Its subscription is spent and recovers when the quota resets. Nothing to fix.";
    default:
      return "";
  }
}

const FIELD_LABEL: Record<string, string> = {
  harnessId: "harness",
  service: "model provider",
  billingMode: "billing mode",
  model: "model",
  reasoningEffort: "reasoning level",
};
