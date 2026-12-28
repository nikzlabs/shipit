import { useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";
import type {
  SessionUsage, SubscriptionLimitsMap, TurnUsage, UsageGroup, UsageStats,
  UsageTotals, WeeklyUsage,
} from "../../server/shared/types.js";
import { compareSessionsBySpend, sessionRunningFigure, sessionUsageTokens } from "../../server/shared/types/usage-types.js";
import { subscriptionWindowIsCurrent } from "../../server/shared/types/usage-limits-types.js";
import { formatTokenCount, getContextLevel, type ModelInfo } from "../utils/model-info.js";
import { formatModelName } from "../utils/format-model.js";
import { RUNNING_FIGURE_TITLE, formatCost, formatEstimate, turnCostDisplay } from "../utils/format-cost.js";
import { MODE_LABEL } from "./BillingModePill.js";
import { serviceLabel } from "../utils/service-label.js";
import { useSessionStore } from "../stores/session-store.js";

interface UsageModalProps {
  currentSessionUsage: SessionUsage | null;
  allUsage: UsageStats | null;
  onClose: () => void;
  modelInfo?: ModelInfo | null;
  contextTokens?: number;

  turnUsage?: TurnUsage[];

  subscriptionLimits?: SubscriptionLimitsMap;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatWeek(week: string): string {
  const [, mon, day] = week.split("-");
  const name = MONTH_NAMES[Number(mon) - 1] ?? mon;
  return `${name} ${Number(day)}`;
}

function formatWeekRange(week: string): string {
  const end = new Date(`${week}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  return `${formatWeek(week)} – ${formatWeek(end.toISOString().slice(0, 10))}`;
}

/** Never stack these series: they carry different units (docs/252-custom-models req 16). */
type WeeklyMetric = "paid" | "atApiRates" | "tokens";

const WEEKLY_METRICS: { key: WeeklyMetric; label: string }[] = [
  { key: "paid", label: "Metered" },
  { key: "atApiRates", label: "At API rates" },
  { key: "tokens", label: "Tokens" },
];

function weeklyValue(metric: WeeklyMetric, w: WeeklyUsage): number {
  if (metric === "paid") return w.costUsd;
  if (metric === "atApiRates") return w.atApiRatesUsd;
  return w.tokens;
}

function formatWeeklyValue(metric: WeeklyMetric, value: number): string {
  if (metric === "paid") return formatCost(value);
  if (metric === "atApiRates") return formatEstimate(value);
  return formatTokenCount(value);
}

const MIN_BAR_PX = 44;
const DEFAULT_WEEKS = 12;
const MIN_WEEKS = 6;
const MAX_WEEKS = 20;

function useVisibleWeeks(ref: React.RefObject<HTMLElement | null>): number {
  const [weeks, setWeeks] = useState(DEFAULT_WEEKS);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const w = el.clientWidth;

      if (w <= 0) return;
      setWeeks(Math.max(MIN_WEEKS, Math.min(MAX_WEEKS, Math.floor(w / MIN_BAR_PX))));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [ref]);

  return weeks;
}

function WeeklyUsageChart({ weekly }: { weekly: WeeklyUsage[] }) {
  const [metric, setMetric] = useState<WeeklyMetric>("paid");
  const chartRef = useRef<HTMLDivElement>(null);
  const visibleWeeks = useVisibleWeeks(chartRef);

  const recent = weekly.slice(-visibleWeeks);
  const value = (w: WeeklyUsage) => weeklyValue(metric, w);
  const max = recent.reduce((hi, w) => Math.max(hi, value(w)), 0);
  const total = recent.reduce((sum, w) => sum + value(w), 0);
  const avg = recent.length > 0 ? total / recent.length : 0;

  const BAR_SCALE = 82;
  const avgPct = max > 0 ? (avg / max) * BAR_SCALE : 0;
  const fmt = (w: WeeklyUsage) => formatWeeklyValue(metric, value(w));
  const avgLabel = formatWeeklyValue(metric, avg);
  const totalLabel = formatWeeklyValue(metric, total);

  return (
    <section data-testid="weekly-usage-section">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-baseline gap-2 min-w-0">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">Weekly trend</h3>
          <span
            className="text-xs text-(--color-text-secondary) truncate"
            data-testid="weekly-usage-window"
          >
            last {recent.length} {recent.length === 1 ? "week" : "weeks"} · {totalLabel}
          </span>
        </div>
        <div className="flex gap-1 text-xs">
          {WEEKLY_METRICS.map((m) => (
            <button
              key={m.key}
              type="button"
              onClick={() => setMetric(m.key)}
              className={`px-2 py-0.5 rounded transition-colors ${
                metric === m.key
                  ? "bg-(--color-bg-tertiary) text-(--color-text-primary)"
                  : "text-(--color-text-secondary) hover:text-(--color-text-primary)"
              }`}
              data-testid={`weekly-metric-${m.key}`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      {/* Bars and labels are separate rows with matching flex-1 columns so the
          percentage-height bars resolve against a definite-height ancestor. */}
      <div
        ref={chartRef}
        className="relative flex items-end gap-1 h-32"
        data-testid="weekly-usage-chart"
      >
        {recent.map((w, i) => {
          const h = max > 0 ? Math.max(2, (value(w) / max) * BAR_SCALE) : 2;
          const isCurrent = i === recent.length - 1;
          return (
            <div
              key={w.week}
              className="group relative flex-1 h-full flex flex-col justify-end min-w-0"
            >
              <span
                className={`pointer-events-none mb-0.5 text-center text-[9px] leading-tight tabular-nums truncate ${
                  isCurrent ? "text-(--color-text-primary) font-medium" : "text-(--color-text-secondary)"
                }`}
                data-testid="weekly-usage-bar-label"
              >
                {fmt(w)}
              </span>
              <div
                className={`w-full rounded-sm bg-(--color-accent) transition-all group-hover:opacity-80 ${
                  isCurrent ? "" : "opacity-55"
                }`}
                style={{ height: `${h}%` }}
                title={`${formatWeekRange(w.week)}: ${fmt(w)}`}
              />
            </div>
          );
        })}
        {avg > 0 && (
          <div
            className="pointer-events-none absolute left-0 right-0 flex items-center"
            style={{ bottom: `${avgPct}%` }}
            data-testid="weekly-usage-avg"
          >
            <span className="mr-1 rounded bg-(--color-bg-secondary) px-1 text-[9px] leading-tight text-(--color-text-secondary)">
              avg {avgLabel}
            </span>
            <div className="flex-1 border-t border-dashed border-(--color-text-secondary) opacity-60" />
          </div>
        )}
      </div>
      <div className="flex gap-1 mt-1">
        {recent.map((w, i) => {
          const isCurrent = i === recent.length - 1;
          return (
            <span
              key={w.week}
              className={`flex-1 text-[10px] truncate text-center ${
                isCurrent ? "text-(--color-text-primary) font-medium" : "text-(--color-text-secondary)"
              }`}
            >
              {formatWeek(w.week)}
            </span>
          );
        })}
      </div>
    </section>
  );
}

function formatDuration(ms: number): string {
  if (ms === 0) return "0s";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

const levelBarColors: Record<string, string> = {
  green: "bg-(--color-success)",
  yellow: "bg-(--color-warning)",
  orange: "bg-(--color-context-high)",
  red: "bg-(--color-error)",
};

const TURN_ROW_COLS = "grid grid-cols-[2.5rem_1fr_1fr_1fr_1fr] gap-2";

function Stat({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-(--color-text-secondary)">{label}</span>
      <span className="text-(--color-text-primary) tabular-nums" data-testid={testId}>{value}</span>
    </div>
  );
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return <h3 className="text-sm font-medium text-(--color-text-secondary) mb-2">{children}</h3>;
}

/**
 * Metered money and plan usage are never summed (docs/252-custom-models req 16). "est."
 * stays: catalogue rates cannot express per-request or tiered charges.
 */
function UsageHeadline({ totals, testId }: { totals: UsageTotals; testId: string }) {
  const hasIncluded = totals.includedTokens > 0 || totals.atApiRatesUsd > 0;
  return (
    <div className="flex gap-5 items-start" data-testid={testId}>
      <div className="min-w-0">
        <div className="text-[10px] uppercase tracking-wide text-(--color-text-secondary)">
          Metered spend (est.)
        </div>
        <div
          className="text-lg font-semibold tabular-nums text-(--color-text-primary)"
          data-testid={`${testId}-metered`}
          title={RUNNING_FIGURE_TITLE.metered}
        >
          {totals.meteredCostUsd > 0 ? formatCost(totals.meteredCostUsd) : "Nothing"}
        </div>
        {/* With nothing metered and nothing on a plan there is no contrast to
            draw, so the estimate rides here instead of opening a second column
            that would be the only thing on screen. */}
        {!hasIncluded && totals.legacyCostUsd > 0 && (
          <div className="text-[11px] text-(--color-text-secondary) tabular-nums">
            {formatCost(totals.legacyCostUsd)} earlier accounting
          </div>
        )}
      </div>
      {hasIncluded && (
        <>
          <div className="w-px self-stretch bg-(--color-border-primary)" />
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wide text-(--color-text-secondary)">
              Included in plans
            </div>
            <div
              className="text-lg font-semibold tabular-nums text-(--color-text-primary)"
              data-testid={`${testId}-included`}
            >
              {formatTokenCount(totals.includedTokens)} tokens
            </div>
            <div
              className="text-[11px] text-(--color-text-secondary) tabular-nums"
              data-testid={`${testId}-at-api-rates`}
              title={RUNNING_FIGURE_TITLE["at-api-rates"]}
            >
              {formatEstimate(totals.atApiRatesUsd)} at API rates
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function worstQuota(
  group: UsageGroup,
  limits: SubscriptionLimitsMap | undefined,
  now: number = Date.now(),
): { pct: number; label: string } | null {
  if (group.kind !== "sub" || !limits) return null;
  let worst: { pct: number; label: string } | null = null;
  // Keyed on the subscription, not on the row: an install-level row is the same
  // plan being consumed, and may be the only row a user has to read it from.
  for (const snapshot of Object.values(limits[`${group.serviceId}:${group.billingMode}`] ?? {})) {
    for (const [label, window] of [["5h window", snapshot.session], ["7d window", snapshot.weekly]] as const) {
      if (window?.usedPct === undefined || window.usedPct === null) continue;
      if (!subscriptionWindowIsCurrent(window, now)) continue;
      if (!worst || window.usedPct > worst.pct) worst = { pct: window.usedPct, label };
    }
  }
  return worst;
}

/**
 * A metered row shows a price; a plan row shows its API-rate equivalent, and a quota bar when a
 * current window reports a percentage (docs/252-custom-models reqs 10, 16).
 * Legacy rows stay unlabelled by mode because their attribution is unknown; with no money
 * they read "Unpriced", not $0.00. Install-level rows (docs/299-direct-provider-calls req 7)
 * keep their provider and price.
 */
function UsageGroupRow({
  group,
  limits,
}: {
  group: UsageGroup;
  limits: SubscriptionLimitsMap | undefined;
}) {
  const quota = worstQuota(group, limits);
  const legacy = group.kind === "legacy";

  const unpriced = legacy && group.costUsd === 0;
  return (
    <div
      className={`flex items-start gap-3 text-sm py-1.5 border-b border-(--color-border-primary) last:border-0 ${
        legacy ? "opacity-75" : ""
      }`}
      data-testid="usage-group-row"
      data-group-key={group.key}
    >
      <span className="flex-1 min-w-0">
        <span className="flex items-center gap-2 flex-wrap">
          <span className="text-(--color-text-primary)">
            {legacy ? "No provider recorded" : serviceLabel(group.serviceId!)}
          </span>
          <span className="text-[10px] px-1.5 py-px rounded-full border border-(--color-border-primary) text-(--color-text-secondary)">
            {legacy ? "Unattributed" : MODE_LABEL[group.billingMode!]}
          </span>
          {group.installLevel && (
            <span
              className="text-[10px] px-1.5 py-px rounded-full border border-(--color-border-primary) text-(--color-text-secondary)"
              title="Background work that belonged to no session, such as a dictation cleaned with nothing open"
              data-testid="usage-group-install-level"
            >
              Background work
            </span>
          )}
        </span>
        {group.models.length > 0 && (
          <span className="block text-xs text-(--color-text-secondary) truncate">
            {group.models.map(formatModelName).join(", ")}
          </span>
        )}
      </span>
      <span className="w-24 shrink-0 text-right text-xs text-(--color-text-secondary) tabular-nums pt-0.5">
        {formatTokenCount(group.tokens)} tokens
      </span>
      <span className="w-28 shrink-0 text-right tabular-nums">
        {group.kind === "sub" ? (
          <>
            <span className="text-(--color-text-primary) text-xs">Included</span>
            {quota && (
              <>
                <span className="block mt-1 h-1 rounded-full bg-(--color-bg-tertiary) overflow-hidden">
                  <span
                    className="block h-full bg-(--color-accent)"
                    style={{ width: `${Math.min(100, quota.pct)}%` }}
                    data-testid="usage-group-quota"
                  />
                </span>
                <span className="block text-[10px] text-(--color-text-secondary)">
                  {Math.round(quota.pct)}% of {quota.label}
                </span>
              </>
            )}
            <span
              className="block text-[10px] text-(--color-text-secondary) mt-1"
              title={RUNNING_FIGURE_TITLE["at-api-rates"]}
            >
              {formatEstimate(group.atApiRatesUsd)} at API rates
            </span>
          </>
        ) : (
          <>
            <span className="text-(--color-text-primary)">
              {unpriced ? "Unpriced" : formatCost(group.costUsd)}
            </span>
            <span className="block text-[10px] text-(--color-text-secondary)">
              {unpriced ? "no rates recorded" : legacy ? "earlier accounting" : "metered"}
            </span>
          </>
        )}
      </span>
    </div>
  );
}

function averagePerTurn(totals: UsageTotals): { metered?: number; atApiRates?: number } | null {
  const out: { metered?: number; atApiRates?: number } = {};
  if (totals.meteredTurns > 0 && totals.meteredCostUsd > 0) {
    out.metered = totals.meteredCostUsd / totals.meteredTurns;
  }
  if (totals.includedTurns > 0 && totals.atApiRatesUsd > 0) {
    out.atApiRates = totals.atApiRatesUsd / totals.includedTurns;
  }
  return out.metered === undefined && out.atApiRates === undefined ? null : out;
}

/** One or two "Avg / turn" lines — money and estimate never share a row. */
function AvgPerTurnStat({
  avg,
  testId,
}: {
  avg: { metered?: number; atApiRates?: number };
  testId: string;
}) {
  return (
    <>
      {avg.metered !== undefined && (
        <Stat label="Avg / metered turn" value={formatCost(avg.metered)} testId={testId} />
      )}
      {avg.atApiRates !== undefined && (
        <Stat
          label="Avg / plan turn"
          value={`${formatEstimate(avg.atApiRates)} at API rates`}
          testId={`${testId}-at-api-rates`}
        />
      )}
    </>
  );
}

function UsageSplitSection({
  heading,
  groups,
  limits,
  testId,
}: {
  heading: string;
  groups: UsageGroup[];
  limits: SubscriptionLimitsMap | undefined;
  testId: string;
}) {
  if (groups.length === 0) return null;
  return (
    <section data-testid={testId}>
      <SectionHeading>{heading}</SectionHeading>
      <div className="max-h-64 overflow-y-auto">
        {groups.map((g) => (
          <UsageGroupRow key={g.key} group={g} limits={limits} />
        ))}
      </div>
    </section>
  );
}

export function UsageModal({ currentSessionUsage, allUsage, onClose, modelInfo, contextTokens, turnUsage, subscriptionLimits }: UsageModalProps) {
  const sessions = useSessionStore((s) => s.sessions);

  const getSessionTitle = (sessionId: string): string => {
    const session = sessions.find((s) => s.id === sessionId);
    return session?.title ?? `${sessionId.slice(0, 12)  }...`;
  };

  const contextPercentage = modelInfo && modelInfo.contextWindowTokens > 0 && contextTokens
    ? Math.min(100, (contextTokens / modelInfo.contextWindowTokens) * 100)
    : 0;
  const contextLevel = getContextLevel(contextPercentage);

  const totalInputTokens = turnUsage?.reduce((sum, t) => sum + t.inputTokens, 0) ?? 0;
  const totalOutputTokens = turnUsage?.reduce((sum, t) => sum + t.outputTokens, 0) ?? 0;
  const totalCacheRead = turnUsage?.reduce((sum, t) => sum + (t.cacheRead ?? 0), 0) ?? 0;
  const totalCacheCreate = turnUsage?.reduce((sum, t) => sum + (t.cacheCreate ?? 0), 0) ?? 0;
  const hasTurnTokens = (turnUsage?.length ?? 0) > 0;

  const sessionAvg = currentSessionUsage ? averagePerTurn(currentSessionUsage.totals) : null;
  const allAvg = allUsage ? averagePerTurn(allUsage.totals) : null;
  const rankedSessions = allUsage ? [...allUsage.sessions].sort(compareSessionsBySpend) : [];

  return (
    <Dialog open onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent
        className="rounded-lg border-(--color-border-secondary) max-w-3xl w-full mx-4 max-h-[85vh] overflow-y-auto"
        data-testid="usage-modal-backdrop"
      >
        <div className="flex items-center px-5 py-4 border-b border-(--color-border-secondary)">
          <DialogTitle className="text-lg font-semibold">Usage Summary</DialogTitle>
        </div>

        {/* Body — two columns on desktop, single column on mobile. The trend
            chart spans both so its bars stay wide enough to label. */}
        <div className="px-5 py-4 grid md:grid-cols-2 gap-x-6 gap-y-5">
          <section>
            <SectionHeading>This session</SectionHeading>
            {currentSessionUsage ? (
              <div className="space-y-2 text-sm">
                <UsageHeadline totals={currentSessionUsage.totals} testId="usage-session-headline" />
                <div className="space-y-1">
                  {modelInfo && (
                    <Stat label="Model" value={formatModelName(modelInfo.model)} testId="usage-model-name" />
                  )}
                  {/* Turns are not the volume measure, so the count stays out of the headline
                      (docs/252-custom-models req 16). */}
                  <Stat label="Turns" value={`${currentSessionUsage.turnCount}`} />
                  <Stat
                    label="Tokens"
                    value={formatTokenCount(sessionUsageTokens(currentSessionUsage))}
                    testId="usage-session-tokens"
                  />
                  <Stat label="Duration" value={formatDuration(currentSessionUsage.totalDurationMs)} />
                  {/* Only meaningful past the first turn — with one turn the
                      average is just the headline again. */}
                  {currentSessionUsage.turnCount > 1 && sessionAvg && (
                    <AvgPerTurnStat avg={sessionAvg} testId="usage-session-avg" />
                  )}
                </div>
              </div>
            ) : (
              <p className="text-sm text-(--color-text-secondary)">No usage data yet</p>
            )}
          </section>

          <section>
            <SectionHeading>All sessions</SectionHeading>
            {allUsage && allUsage.totalTurns > 0 ? (
              <div className="space-y-2 text-sm">
                <UsageHeadline totals={allUsage.totals} testId="usage-all-headline" />
                <div className="space-y-1">
                  <Stat label="Turns" value={`${allUsage.totalTurns}`} />
                  <Stat label="Sessions" value={`${allUsage.sessions.length}`} testId="usage-session-count" />
                  {allUsage.totalTurns > 1 && allAvg && (
                    <AvgPerTurnStat avg={allAvg} testId="usage-all-avg" />
                  )}
                </div>
              </div>
            ) : (
              <p className="text-sm text-(--color-text-secondary)">No usage data yet</p>
            )}
          </section>

          {/* The split — one row per (service, billing mode), legacy last */}
          {currentSessionUsage?.groups && currentSessionUsage.groups.length > 0 && (
            <UsageSplitSection
              heading="This session — by provider"
              groups={currentSessionUsage.groups}
              limits={subscriptionLimits}
              testId="usage-session-split"
            />
          )}
          {allUsage && allUsage.groups.length > 0 && (
            <UsageSplitSection
              heading="All sessions — by provider"
              groups={allUsage.groups}
              limits={subscriptionLimits}
              testId="usage-all-split"
            />
          )}

          {modelInfo && contextTokens !== undefined && contextTokens > 0 && (
            <section data-testid="context-usage-section">
              <SectionHeading>Context usage</SectionHeading>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-(--color-text-secondary)">Tokens used</span>
                  <span className="text-(--color-text-primary) tabular-nums">
                    {formatTokenCount(contextTokens)} / {formatTokenCount(modelInfo.contextWindowTokens)}
                  </span>
                </div>
                <div className="w-full h-2 bg-(--color-bg-tertiary) rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${levelBarColors[contextLevel]}`}
                    style={{ width: `${contextPercentage}%` }}
                    data-testid="context-usage-bar"
                  />
                </div>
                <div className="text-right text-(--color-text-secondary)">{Math.round(contextPercentage)}%</div>
              </div>
            </section>
          )}

          {hasTurnTokens && (
            <section data-testid="token-totals-section">
              <SectionHeading>Token totals</SectionHeading>
              <div className="space-y-1 text-sm">
                <Stat label="Input" value={`${formatTokenCount(totalInputTokens)} tokens`} />
                <Stat label="Output" value={`${formatTokenCount(totalOutputTokens)} tokens`} />
                {totalCacheRead > 0 && (
                  <Stat label="Cache read" value={`${formatTokenCount(totalCacheRead)} tokens`} testId="usage-cache-read" />
                )}
                {totalCacheCreate > 0 && (
                  <Stat label="Cache write" value={`${formatTokenCount(totalCacheCreate)} tokens`} testId="usage-cache-create" />
                )}
              </div>
            </section>
          )}

          {/* Weekly trend chart — full width so the bars stay legible */}
          {allUsage && allUsage.weekly.length > 0 && (
            <div className="md:col-span-2">
              <WeeklyUsageChart weekly={allUsage.weekly} />
            </div>
          )}

          {hasTurnTokens && turnUsage && turnUsage.length > 0 && (
            <section data-testid="turn-breakdown-section">
              <SectionHeading>Per-turn breakdown</SectionHeading>
              <div className={`${TURN_ROW_COLS} text-[10px] uppercase tracking-wide text-(--color-text-secondary) pb-1 border-b border-(--color-border-primary)`}>
                <span>Turn</span>
                <span className="text-right">In</span>
                <span className="text-right">Out</span>
                {/* Not "Paid": a metered turn's figure is an estimate wherever
                    the harness did not report one. `≈` stays reserved for the
                    at-API-rates comparison — overloading it here would erase
                    the distinction the split rests on — so the qualifier lives
                    in the header instead. */}
                <span
                  className="text-right"
                  title="ShipIt's estimate of metered spend, or the at-API-rates value of a subscription turn"
                >
                  Cost (est.)
                </span>
                <span className="text-right">Time</span>
              </div>
              <div className="max-h-64 overflow-y-auto">
                {[...turnUsage].reverse().map((turn, i) => {
                  const turnNum = turnUsage.length - i;

                  const cost = turnCostDisplay(turn);
                  return (
                    <div
                      key={i}
                      className={`${TURN_ROW_COLS} items-center text-xs py-1 border-b border-(--color-border-primary) last:border-0 font-mono tabular-nums`}
                      data-testid="turn-breakdown-row"
                    >
                      <span className="text-(--color-text-secondary)">#{turnNum}</span>
                      <span className="text-(--color-text-primary) text-right">{formatTokenCount(turn.inputTokens)}</span>
                      <span className="text-(--color-text-primary) text-right">{formatTokenCount(turn.outputTokens)}</span>
                      <span
                        className="text-(--color-text-secondary) text-right"
                        title={cost.estimated ? RUNNING_FIGURE_TITLE["at-api-rates"] : undefined}
                      >
                        {cost.text}
                      </span>
                      <span className="text-(--color-text-secondary) text-right">{formatDuration(turn.durationMs ?? 0)}</span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {rankedSessions.length > 0 && (
            <section data-testid="recent-sessions-section">
              <SectionHeading>Recent sessions</SectionHeading>
              <div className="space-y-1 max-h-64 overflow-y-auto">
                {rankedSessions.map((s) => {

                  const figure = sessionRunningFigure(s.totals);
                  return (
                    <div
                      key={s.sessionId}
                      className="flex items-center justify-between text-sm py-1 border-b border-(--color-border-primary) last:border-0"
                      data-testid="usage-session-row"
                    >
                      <span className="text-(--color-text-primary) truncate mr-3" title={s.sessionId}>
                        {getSessionTitle(s.sessionId)}
                      </span>
                      <span className="shrink-0 flex items-center gap-3 tabular-nums">
                        <span className="text-(--color-text-secondary) text-xs">
                          {formatTokenCount(sessionUsageTokens(s))} tokens
                        </span>
                        <span
                          className={figure?.kind === "metered" ? "text-(--color-text-primary)" : "text-(--color-text-secondary)"}
                          title={figure ? RUNNING_FIGURE_TITLE[figure.kind] : undefined}
                          data-figure-kind={figure?.kind}
                        >
                          {figure === null
                            ? "—"
                            : figure.kind === "at-api-rates"
                              ? formatEstimate(figure.usd)
                              : formatCost(figure.usd)}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
