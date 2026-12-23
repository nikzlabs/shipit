import fs from "node:fs/promises";
import type { HttpsNotice } from "../../shared/types.js";

/** How often viewers get the current state; the file changes on the certificate's clock, in days. */
export const HTTPS_NOTICE_TICK_MS = 30 * 60 * 1000;

/**
 * lego renews with 28 to 38 % of the lifetime left, so less than this means that renewals fail,
 * for whatever reason, a stopped service included.
 */
const FAILING_BELOW = 0.25;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * What is wrong with https over Tailscale, from the file that `tailnet-https.sh serve` writes on
 * the host; `null` when nothing is, or when the server has no such setup.
 */
export async function readHttpsNotice(now = Date.now()): Promise<HttpsNotice | null> {
  const file = process.env.SHIPIT_TAILNET_HTTPS_STATUS_FILE ?? "/opt/shipit/.tailnet-https-status.json";
  let status: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown> | null;
    if (!parsed) return null;
    status = parsed;
  } catch {
    return null;
  }
  const name = text(status.name);
  if (!name) return null;
  const reason = [text(status.certificateError), text(status.accessError)].filter(Boolean).join(" ");

  const from = Date.parse(text(status.notBefore));
  const to = Date.parse(text(status.notAfter));
  if (to - now < (to - from) * FAILING_BELOW) {
    return { problem: "certificate", name, endsAt: new Date(to).toISOString(), reason };
  }
  return text(status.accessError) ? { problem: "access", name, reason: text(status.accessError) } : null;
}
