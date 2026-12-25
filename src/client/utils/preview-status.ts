/**
 * `preview_status` can lag `service_status`. When a service with a port is running but the
 * preview is not reported yet, derive the status the orchestrator would have sent.
 */

import type { PreviewStatus } from "../components/PreviewFrame.js";
import type { ManagedServiceState } from "../stores/preview-store.js";

export function deriveEffectivePreviewStatus(
  preview: PreviewStatus | null,
  services: ManagedServiceState[],
  sessionId: string | null | undefined,
): PreviewStatus | null {
  if (preview?.running) return preview;
  const runningWithPort = services.filter((s) => s.status === "running" && s.port);
  if (runningWithPort.length === 0) return preview;
  const port = runningWithPort[0].port!;
  return {
    running: true,
    port,
    url: `/preview/${sessionId ?? ""}/${port}/`,
    source: "detected",
    detectedPorts: runningWithPort.map((s) => s.port!),
  };
}
