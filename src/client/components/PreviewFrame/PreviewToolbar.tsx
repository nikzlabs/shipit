import { ArrowClockwiseIcon, ArrowLeftIcon, ArrowSquareOutIcon, CaretDownIcon, CheckIcon, CornersInIcon, CornersOutIcon, GlobeIcon, HouseIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../ui/dropdown-menu.js";
import { Button, buttonVariants } from "../ui/button.js";
import { cn } from "../../utils/cn.js";
import { StatusDot } from "../ui/status-dot.js";
import { DeviceSelector } from "../DeviceSelector.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { usePreviewToolbarCollapse } from "../../hooks/usePreviewToolbarCollapse.js";
import type { HostedPreview } from "../../../server/shared/shipit-config.js";
import { PreviewPath } from "./PreviewPath.js";
import { PreviewCookieNotice } from "./PreviewCookieNotice.js";

export interface PortInfo {
  port: number;
  label: string;
  status: "running" | "starting" | "error" | "stopped";
}

function statusToDotVariant(status: string): "success" | "warning" | "error" | "info" {
  switch (status) {
    case "running": return "success";
    case "starting": return "warning";
    case "error": return "error";
    default: return "info";
  }
}

interface PreviewToolbarProps {
  isRunning: boolean;

  showSelector: boolean;
  portSelectorOpen: boolean;
  setPortSelectorOpen: (open: boolean) => void;

  activeStatus: string;

  portLabel: string | null;

  allPorts: PortInfo[];
  activePort: number;
  onSelectPort: (port: number) => void;

  hostedPreviews: HostedPreview[];
  activeHosted: string | null;
  canLeaveHosted: boolean;
  onSelectHosted: (name: string | null) => void;

  deviceFrameActive: boolean;
  deviceWidth: number;
  deviceHeight: number;
  deviceScale: number;
  deviceScalePercent: number;

  freeformPanelSize: { width: number; height: number } | null;

  hasErrors: boolean;
  errorCount: number;
  errorPanelOpen: boolean;
  setErrorPanelOpen: (fn: (prev: boolean) => boolean) => void;

  onRefresh: () => void;

  onBack: () => void;

  onHome: () => void;

  canGoBack?: boolean;

  activeSlotUrl: string | null;

  previewPath: string | null;

  previewFullUrl: string | null;

  /** Set when the pane drops the app's cookies (`cookieSafeShipitUrl`). */
  cookieSafeUrl: string | null;

  maximized: boolean;

  onToggleMaximized: () => void;
}

export function PreviewToolbar({
  isRunning,
  showSelector,
  portSelectorOpen,
  setPortSelectorOpen,
  activeStatus,
  portLabel,
  allPorts,
  activePort,
  onSelectPort,
  hostedPreviews,
  activeHosted,
  canLeaveHosted,
  onSelectHosted,
  deviceFrameActive,
  deviceWidth,
  deviceHeight,
  deviceScale,
  deviceScalePercent,
  freeformPanelSize,
  hasErrors,
  errorCount,
  errorPanelOpen,
  setErrorPanelOpen,
  onRefresh,
  onBack,
  onHome,
  canGoBack,
  activeSlotUrl,
  previewPath,
  previewFullUrl,
  cookieSafeUrl,
  maximized,
  onToggleMaximized,
}: PreviewToolbarProps) {
  const autoFixEnabled = usePreviewStore((s) => s.autoFixEnabled);
  const autoFixRetries = usePreviewStore((s) => s.autoFixRetries);
  const onToggleAutoFix = usePreviewStore((s) => s.toggleAutoFix);
  const devicePreset = usePreviewStore((s) => s.devicePreset);
  const isLandscape = usePreviewStore((s) => s.isLandscape);
  const customSize = usePreviewStore((s) => s.customSize);
  const setDevicePreset = usePreviewStore((s) => s.setDevicePreset);
  const toggleLandscape = usePreviewStore((s) => s.toggleLandscape);
  const setFreeformSize = usePreviewStore((s) => s.setFreeformSize);

  const openUrl = previewFullUrl ?? activeSlotUrl;

  const collapseSignature = [
    isRunning, showSelector, portLabel ?? "", hasErrors, errorPanelOpen, errorCount,
    deviceFrameActive, deviceWidth, deviceHeight, autoFixEnabled, autoFixRetries,
    previewPath ?? "", !!cookieSafeUrl,

    devicePreset?.label ?? "", isLandscape,
    // Include the scale: it changes label width without changing the toolbar width the
    // observer watches.
    deviceScale, deviceScalePercent,
  ].join("|");
  const collapseRef = usePreviewToolbarCollapse(collapseSignature);

  return (

    <div
      ref={collapseRef}
      data-hide-viewport="false"
      data-hide-autofix="false"
      data-hide-service="false"
      className="group/ptb flex items-center justify-between gap-2 px-3 py-1.5 bg-(--color-bg-secondary) border-b border-(--color-border-secondary) text-xs text-(--color-text-secondary)"
    >
      <span className="flex items-center gap-2 shrink-0">
        {showSelector ? (
          <DropdownMenu open={portSelectorOpen} onOpenChange={setPortSelectorOpen}>
            <DropdownMenuTrigger asChild>
              <button
                className="flex items-center gap-1.5 text-(--color-text-primary) hover:text-(--color-text-secondary) transition-colors cursor-pointer"
                aria-label="Select preview port"

                title={portLabel ? `Preview: ${portLabel}` : "Select preview port"}
              >
                {activeHosted
                  ? <GlobeIcon size={ICON_SIZE.XS} />
                  : <StatusDot status={statusToDotVariant(activeStatus)} />}
                {/* Last label to go: the only one that says WHICH service you
                    are looking at. The dot and the tooltip carry it after. */}
                <span className="group-data-[hide-service=true]/ptb:hidden">{portLabel ?? "Preview"}</span>
                <CaretDownIcon size={ICON_SIZE.XS} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-35">
              {allPorts.map((item) => {
                const isActive = !activeHosted && item.port === activePort;
                return (
                  <DropdownMenuItem
                    key={item.port}
                    onSelect={() => onSelectPort(item.port)}
                    className={`text-xs ${
                      isActive
                        ? "text-(--color-text-primary) bg-(--color-bg-hover)"
                        : "text-(--color-text-secondary)"
                    }`}
                  >
                    <StatusDot status={statusToDotVariant(item.status)} />
                    <span className="flex-1">{item.label}</span>
                    {isActive && <CheckIcon size={ICON_SIZE.XS} className="text-(--color-success)" />}
                  </DropdownMenuItem>
                );
              })}
              {canLeaveHosted && (
                <DropdownMenuItem
                  onSelect={() => onSelectHosted(null)}
                  className="text-xs text-(--color-text-secondary)"
                >
                  <StatusDot status="info" />
                  <span className="flex-1">Services</span>
                </DropdownMenuItem>
              )}
              {hostedPreviews.map(({ name }) => {
                const isActive = name === activeHosted;
                return (
                  <DropdownMenuItem
                    key={`hosted:${name}`}
                    onSelect={() => onSelectHosted(name)}
                    className={`text-xs ${
                      isActive
                        ? "text-(--color-text-primary) bg-(--color-bg-hover)"
                        : "text-(--color-text-secondary)"
                    }`}
                  >
                    <GlobeIcon size={ICON_SIZE.XS} aria-label="Hosted" />
                    <span className="flex-1">{name}</span>
                    {isActive && <CheckIcon size={ICON_SIZE.XS} className="text-(--color-success)" />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            {/* `activeStatus` first: the pane can be parked on a stopped service
                (planning#478). */}
            {activeHosted ? <GlobeIcon size={ICON_SIZE.XS} /> : (
              <StatusDot
                status={
                  activeStatus !== "running"
                    ? statusToDotVariant(activeStatus)
                    : isRunning || portLabel ? "success" : "info"
                }
              />
            )}
            {/* Wrapped so the label can carry the hide class. */}
            <span
              className={`group-data-[hide-service=true]/ptb:hidden${portLabel ? "" : " text-(--color-text-tertiary)"}`}
              title={portLabel ?? undefined}
            >
              {portLabel ?? "Preview"}
            </span>
          </>
        )}
        {isRunning && (
          <>
            {/* Separates two LABELLED groups, so it goes when the label on its
                left does — between bare icons it is noise, not structure. */}
            <span className="text-(--color-border-secondary) group-data-[hide-service=true]/ptb:hidden">|</span>
            <DeviceSelector
              activePreset={devicePreset}
              isLandscape={isLandscape}
              customSize={customSize}
              panelSize={freeformPanelSize}
              onSelectPreset={setDevicePreset}
              onToggleLandscape={toggleLandscape}
              onCustomSize={setFreeformSize}
            />
            {deviceFrameActive && (
              <span className="text-(--color-text-tertiary) tabular-nums group-data-[hide-viewport=true]/ptb:hidden">
                {deviceWidth}×{deviceHeight}
                {deviceScale < 1 && (
                  <span className="ml-1 text-(--color-text-tertiary)">({deviceScalePercent}%)</span>
                )}
              </span>
            )}
            {/* Rendered here, not in `PreviewPath`, so Home stays available when the page
                reports no path. */}
            <span className="text-(--color-border-secondary) group-data-[hide-viewport=true]/ptb:hidden">|</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={onHome}
              title="Go to preview root"
              aria-label="Go to preview root"
              disabled={!activeSlotUrl}
              className="h-7 w-7 p-0"
            >
              <HouseIcon size={ICON_SIZE.SM} />
            </Button>
          </>
        )}
      </span>
      {/* Its own flexible region between the two groups, so the path never
          squeezes the selectors on its left and truncates on its own terms. */}
      <PreviewPath path={previewPath} fullUrl={previewFullUrl} />
      <div className="flex items-center gap-2 shrink-0">
        {hasErrors && (
          <button
            onClick={() => setErrorPanelOpen((prev) => !prev)}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-(--color-error-subtle) text-(--color-error) hover:bg-(--color-bg-hover) transition-colors"
            aria-label="Toggle error panel"
          >
            <span className="inline-flex items-center justify-center min-w-[1.1rem] h-[1.1rem] px-1 text-[10px] font-semibold rounded-full bg-(--color-error) text-(--color-accent-text)">
              {errorCount > 99 ? "99+" : errorCount}
            </span>
            {/* Rides the same stage as Auto-fix, and for the same reason: the
                count pill beside it is red and already says "errors". The pill
                itself never collapses. */}
            <span className="group-data-[hide-autofix=true]/ptb:hidden">
              {errorPanelOpen ? "Hide" : "Errors"}
            </span>
          </button>
        )}
        <label className="flex items-center gap-1 cursor-pointer select-none" title="Auto-fix: automatically send errors to the agent for fixing">
          <input
            type="checkbox"
            checked={autoFixEnabled}
            onChange={onToggleAutoFix}
            // Explicit: hiding the label would leave the checkbox without a name.
            aria-label="Auto-fix"
            className="sr-only peer"
          />
          <span className={`relative w-7 h-4 rounded-full transition-colors ${autoFixEnabled ? "bg-(--color-autofix)" : "bg-(--color-border-secondary)"}`}>
            <span className={`absolute top-0.5 left-0.5 w-3 h-3 rounded-full bg-white transition-transform ${autoFixEnabled ? "translate-x-3" : ""}`} />
          </span>
          {/* Goes before the service name: the switch's own colour already
              reports whether auto-fix is on, so the word is the most
              redundant label in the bar. */}
          <span className={`group-data-[hide-autofix=true]/ptb:hidden ${autoFixEnabled ? "text-(--color-autofix)" : ""}`}>
            Auto-fix{autoFixEnabled && autoFixRetries > 0 ? ` (${autoFixRetries}/3)` : ""}
          </span>
        </label>
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          title={canGoBack === false ? "Nothing to go back to in the preview" : "Back"}
          disabled={!activeSlotUrl || canGoBack === false}
          className="h-7 w-7 p-0"
        >
          <ArrowLeftIcon size={ICON_SIZE.SM} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onRefresh}
          title="Refresh preview"
          className="h-7 w-7 p-0"
        >
          <ArrowClockwiseIcon size={ICON_SIZE.SM} />
        </Button>
        {cookieSafeUrl && <PreviewCookieNotice shipitUrl={cookieSafeUrl} previewUrl={openUrl} />}
        {openUrl ? (

          <a
            href={openUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open preview in new tab"
            aria-label="Open preview in new tab"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "h-7 w-7 p-0",
              // The cookie notice links the new tab too, so a narrow bar needs only one of them.
              cookieSafeUrl && "group-data-[hide-service=true]/ptb:hidden",
            )}
          >
            <ArrowSquareOutIcon size={ICON_SIZE.SM} />
          </a>
        ) : (

          <Button variant="ghost" size="sm" title="Open preview in new tab" disabled className="h-7 w-7 p-0">
            <ArrowSquareOutIcon size={ICON_SIZE.SM} />
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={onToggleMaximized}
          title={maximized ? "Restore preview (Esc)" : "Maximize preview"}
          aria-label={maximized ? "Restore preview" : "Maximize preview"}
          className="h-7 w-7 p-0"
        >
          {maximized ? <CornersInIcon size={ICON_SIZE.SM} /> : <CornersOutIcon size={ICON_SIZE.SM} />}
        </Button>
      </div>
    </div>
  );
}
