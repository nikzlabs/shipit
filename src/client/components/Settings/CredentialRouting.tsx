/**
 * Routing controls for one `(service, billing mode)`, the key the server stores under
 * (docs/252-custom-models).
 * Cutoffs are offered when the pool has several credentials and the mode reports a quota.
 * Copy lives in `WithTooltip`, not `title`: a `title` never opens on keyboard focus.
 */

// eslint-disable-next-line no-restricted-imports -- flush a pending cutoff edit on unmount
import { useEffect, useRef, useState } from "react";
import { loginForProvider } from "./ProviderAccountRows.js";
import type { AgentId } from "../../../server/shared/types.js";
import { credentialModeKey } from "../../../server/shared/types/domain-types/credential-route.js";
import type { BillingMode } from "../../../server/shared/catalogue/index.js";
import type { SettingKey } from "../../../server/shared/settings-catalogue/index.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { WithTooltip } from "../ui/tooltip.js";
import { settingCopy, settingOptions } from "./setting-copy.js";

/**
 * The one edit allowed to declared copy: the card's own noun replaces "credential"
 * (docs/299-agent-settings-access req 7).
 */
function withNoun(text: string, noun: string): string {
  return text.replace(/\b(credential)(s?)\b/gi, (match: string, _stem: string, plural: string) => {
    const swapped = `${noun}${plural ? "s" : ""}`;
    const capitalized = /^[A-Z]/.test(match);
    return capitalized ? `${swapped.charAt(0).toUpperCase()}${swapped.slice(1)}` : swapped;
  });
}

/** Throws instead of falling back, so that missing copy is visible. */
function declaredOption(value: string): { label: string; description: string } {
  const option = settingOptions("services.accountSelectionMode").find((o) => o.value === value);
  if (!option?.description) throw new Error(`No declared copy for the "${value}" routing option`);
  return { label: option.label, description: option.description };
}

function TitledHint({ title, hint }: { title: string; hint: string }) {
  return (
    <span className="flex max-w-64 flex-col gap-0.5">
      <span className="font-medium text-(--color-text-primary)">{title}</span>
      <span className="text-(--color-text-secondary)">{hint}</span>
    </span>
  );
}

export function CredentialSelectionModeControl({
  serviceId,
  billingMode,
  serviceName,
  noun,
}: {
  serviceId: string;
  billingMode: BillingMode;
  serviceName: string;

  noun: string;
}) {
  const key = credentialModeKey(serviceId, billingMode);
  const stored = useSettingsStore((s) => s.accountSelectionMode[key]);
  const mode = stored ?? "strict";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const save = async (next: "strict" | "balanced"): Promise<void> => {
    if (next === mode) return;
    const previous = mode;
    useSettingsStore.getState().setAccountSelectionMode(key, next);
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountSelectionMode: { [key]: next } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      useSettingsStore.getState().setAccountSelectionMode(key, previous);
      setError(`Failed to update the ${serviceName} order`);
      console.error("[services] credential selection mode save failed:", err);
    } finally {
      setSaving(false);
    }
  };

  const option = (value: "strict" | "balanced", label: string) => {
    const declared = declaredOption(value);
    const fullName = withNoun(declared.label, noun);
    return (
      <WithTooltip
        side="top"
        label={<TitledHint title={fullName} hint={withNoun(declared.description, noun)} />}
      >
        <button
          type="button"
          role="radio"
          aria-checked={mode === value}
          disabled={saving}
          onClick={() => void save(value)}
          aria-label={fullName}
          className={`rounded px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50 ${
            mode === value
              ? "bg-(--color-bg-elevated) text-(--color-text-primary) shadow-sm"
              : "text-(--color-text-tertiary) hover:text-(--color-text-secondary)"
          }`}
          data-testid={`credential-selection-mode-${key}-${value}`}
        >
          {label}
        </button>
      </WithTooltip>
    );
  };

  return (
    <div className="flex min-w-0 items-center gap-2">
      {/* An accessible name and no tooltip: the segments fill the group's box, so every hover
          lands on a segment. */}
      <div
        role="radiogroup"
        aria-label={withNoun(settingCopy("services.accountSelectionMode").label, noun)}
        className="flex shrink-0 items-center gap-0.5 rounded-md bg-(--color-bg-primary) p-0.5"
        data-testid={`credential-selection-mode-${key}`}
      >
        {/* The second label is shortened to fit the row; its full name leads the tooltip
            (docs/252-custom-models req 19). */}
        {option("strict", "Use in order")}
        {option("balanced", "Spread evenly")}
      </div>
      {error && (
        <p className="min-w-0 truncate text-[11px] text-(--color-error)" role="alert">{error}</p>
      )}
    </div>
  );
}

const CUTOFF_KEYS = ["session", "weekly"] as const;
type CutoffKey = (typeof CUTOFF_KEYS)[number];

const CUTOFF_SETTINGS = {
  session: "services.failoverCutoff.session",
  weekly: "services.failoverCutoff.weekly",
} as const satisfies Record<CutoffKey, SettingKey>;

const DEFAULT_CUTOFFS: Record<CutoffKey, number> = { session: 90, weekly: 90 };

const currentCutoffs = (key: string): Record<CutoffKey, number> =>
  useSettingsStore.getState().failoverCutoffs[key] ?? DEFAULT_CUTOFFS;

async function saveCutoff(
  key: string,
  provider: AgentId | undefined,
  serviceName: string,
  field: CutoffKey,
  raw: string,
): Promise<void> {
  const value = Number.parseInt(raw, 10);

  if (!Number.isInteger(value) || value < 1 || value > 100) return;
  const before = currentCutoffs(key);
  if (value === before[field]) return;
  useSettingsStore.getState().setFailoverCutoffs(key, { ...before, [field]: value });
  try {
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ failoverCutoffs: { [key]: { [field]: value } } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    // Roll back only while the stored cutoff is still this failed save's value.
    const now = currentCutoffs(key);
    if (now[field] === value) {
      useSettingsStore.getState().setFailoverCutoffs(key, { ...now, [field]: before[field] });
    }
    const loginId = provider ? loginForProvider(provider) : undefined;
    const message = `Failed to update ${serviceName} failover cutoff`;
    if (loginId) useSettingsStore.getState().setProviderAccountNotice(loginId, { kind: "error", message });
    else useUiStore.getState().setToast({ message, variant: "error" });
    console.error("[settings] failover cutoff save failed:", err);
  }
}

export function FailoverCutoffControls({
  serviceId,
  billingMode,
  serviceName,
  provider,
  noun = "credential",
}: {
  serviceId: string;
  billingMode: BillingMode;
  serviceName: string;
  /**
   * Only the channel a failed save reports on — see {@link saveCutoff}.
   *
   * Optional because the cutoffs are keyed on the MODE reporting a quota, not
   * on the mode being account-backed, and a string-delivered subscription may
   * have no harness to report against.
   */
  provider?: AgentId;
  /** What this card calls them, for {@link withNoun}; the stored word otherwise. */
  noun?: string;
}) {
  const key = credentialModeKey(serviceId, billingMode);
  const stored = useSettingsStore((s) => s.failoverCutoffs[key]);
  const cutoffs = stored ?? DEFAULT_CUTOFFS;
  const [drafts, setDrafts] = useState<Partial<Record<CutoffKey, string>>>({});

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  // eslint-disable-next-line no-restricted-syntax -- flush a pending cutoff edit on unmount
  useEffect(() => () => {
    for (const field of CUTOFF_KEYS) {
      const raw = draftsRef.current[field];
      if (raw !== undefined) void saveCutoff(key, provider, serviceName, field, raw);
    }
  }, [key, provider, serviceName]);

  const commit = (field: CutoffKey) => {
    const raw = draftsRef.current[field];
    if (raw === undefined) return;

    const { [field]: _committed, ...rest } = draftsRef.current;
    draftsRef.current = rest;
    setDrafts(rest);
    void saveCutoff(key, provider, serviceName, field, raw);
  };

  const field = (name: CutoffKey, label: string, longLabel: string) => {
    const copy = settingCopy(CUTOFF_SETTINGS[name]);
    return (
      <WithTooltip
        side="top"
        label={<TitledHint title={copy.label} hint={withNoun(copy.description, noun)} />}
      >
        <label className="flex shrink-0 items-center gap-1 text-[11px] text-(--color-text-tertiary)">
          {label}
          <input
            type="number"
            min={1}
            max={100}
            value={drafts[name] ?? String(cutoffs[name])}
            onChange={(e) => {
              const next = e.target.value;
              setDrafts((current) => ({ ...current, [name]: next }));
            }}
            onKeyDown={(e) => { if (e.key === "Enter") commit(name); }}
            onBlur={() => commit(name)}
            aria-label={`${serviceName} ${longLabel} failover cutoff, percent`}
            className="w-11 rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-1 py-0.5 text-right text-[11px] text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
            data-testid={`failover-cutoff-${key}-${name}`}
          />
          %
        </label>
      </WithTooltip>
    );
  };

  return (
    <div className="flex items-center gap-2" data-testid={`failover-cutoffs-${key}`}>
      {field("session", "5h", "Short window")}
      {field("weekly", "7d", "Weekly")}
    </div>
  );
}
