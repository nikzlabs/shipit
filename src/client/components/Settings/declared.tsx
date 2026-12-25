/**
 * The dialog's standard controls, rendered from the declarations
 * (docs/299-agent-settings-access req 7, plan.md → Settings are declared once).
 *
 * A toggle, an enum, a number or a text box takes its label and its help text
 * from `ALL_SETTINGS` and carries none of its own. That is the whole of req 7's
 * last sentence: the description the agent reads is the description the user
 * reads, because there is only one of them.
 */

import type { ReactNode } from "react";
import type { SettingKey } from "../../../server/shared/settings-catalogue/index.js";
import { ToggleSwitch } from "./ToggleSwitch.js";
import { inputClass } from "./shared.js";
import { settingCopy, settingOptions, type DeclaredOption } from "./setting-copy.js";

export { settingCopy } from "./setting-copy.js";

/** The label and help text, from the declaration and from nowhere else. */
export function SettingCopy({
  settingKey,
  heading,
  detail,
}: {
  settingKey: SettingKey;
  /** A section that *is* one setting gets a heading; a row gets a plain label. */
  heading?: boolean;
  /** Derived status beneath the description — never copy. */
  detail?: ReactNode;
}) {
  const { label, description } = settingCopy(settingKey);
  return (
    <div className="min-w-0">
      {heading ? (
        <h3 className="text-sm font-medium text-(--color-text-primary)">
          {label}
        </h3>
      ) : (
        <span className="text-sm text-(--color-text-primary)">
          {label}
        </span>
      )}
      <p className="text-xs text-(--color-text-tertiary)">
        {description}
      </p>
      {detail}
    </div>
  );
}

/** A boolean setting: the declared words on the left, the switch on the right. */
export function DeclaredToggle({
  settingKey,
  enabled,
  onToggle,
  testId,
}: {
  settingKey: SettingKey;
  enabled: boolean;
  onToggle: (value: boolean) => void;
  testId?: string;
}) {
  const { label } = settingCopy(settingKey);
  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <SettingCopy settingKey={settingKey} />
      <ToggleSwitch
        enabled={enabled}
        onToggle={onToggle}
        label={label}
        {...(testId ? { testId } : {})}
      />
    </div>
  );
}

/**
 * An enum setting as a `<select>`.
 *
 * `options` is supplied only where the choices are not the declared ones — a
 * provider's voices, the dozen dictation languages — because those are values
 * the install produces rather than copy anyone writes.
 */
export function DeclaredSelect({
  settingKey,
  id,
  value,
  onChange,
  options,
  testId,
  width = "w-56",
}: {
  settingKey: SettingKey;
  id: string;
  value: string;
  onChange: (value: string) => void;
  options?: readonly DeclaredOption[];
  testId?: string;
  width?: string;
}) {
  const { label, description } = settingCopy(settingKey);
  const rendered = options ?? settingOptions(settingKey);
  return (
    <div className="space-y-1.5">
      <label
        className="block text-sm text-(--color-text-primary)"
        htmlFor={id}
      >
        {label}
      </label>
      <p className="text-xs text-(--color-text-tertiary)">
        {description}
      </p>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`${width} ${inputClass}`}
        {...(testId ? { "data-testid": testId } : {})}
      >
        {rendered.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * An enum setting as a row of cards — one per option, each carrying that
 * option's own declared description. The release channel is the case: two
 * choices whose consequences need a sentence each.
 */
export function DeclaredEnumCards({
  settingKey,
  value,
  onChange,
  disabled,
  testIdPrefix,
}: {
  settingKey: SettingKey;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Omitted by a generated row, whose options are found by their declared labels. */
  testIdPrefix?: string;
}) {
  const { label, description } = settingCopy(settingKey);
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-(--color-text-secondary)">
        {label}
      </span>
      <p className="text-xs text-(--color-text-tertiary)">
        {description}
      </p>
      <div className="flex gap-2" role="group" aria-label={label}>
        {settingOptions(settingKey).map((option) => {
          const active = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              aria-label={option.label}
              {...(testIdPrefix ? { "data-testid": `${testIdPrefix}-${option.value}` } : {})}
              onClick={() => onChange(option.value)}
              className={`flex-1 rounded-md border px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                active
                  ? "border-(--color-accent) bg-(--color-accent-subtle)"
                  : "border-(--color-border-secondary) hover:border-(--color-border-primary)"
              }`}
            >
              <span className="block text-sm font-medium text-(--color-text-primary)">
                {option.label}
              </span>
              <span className="block text-xs text-(--color-text-tertiary)">
                {option.description}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** A free-text setting as a `<textarea>`. */
export function DeclaredTextarea({
  settingKey,
  value,
  onChange,
  className,
}: {
  settingKey: SettingKey;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  const { label, description } = settingCopy(settingKey);
  return (
    <>
      <div>
        <h3 className="text-sm font-medium text-(--color-text-primary) mb-1">
          {label}
        </h3>
        <p className="text-xs text-(--color-text-secondary) mb-2">
          {description}
        </p>
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        {...(className ? { className } : {})}
      />
    </>
  );
}
