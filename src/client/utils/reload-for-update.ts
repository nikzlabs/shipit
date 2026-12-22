const FETCH_ATTEMPTS = 5;
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 2_000;
const SWAP_TIMEOUT_MS = 5_000;

/**
 * Reloads the page for a new client build. A browser may retry an http page load over https, so an
 * http page is replaced in place, without a page load (docs/113-zero-downtime-updates, "Staying on
 * http").
 */
export async function reloadForUpdate(): Promise<void> {
  const html = window.location.protocol === "http:" ? await fetchShell() : undefined;
  if (html === undefined) {
    window.location.reload();
    return;
  }
  // The timer ends with this document, so it fires only if a proxy's CSP blocked the swap.
  setTimeout(() => window.location.reload(), SWAP_TIMEOUT_MS);
  window.location.href = `javascript:${encodeURIComponent(JSON.stringify(html))}`;
}

async function fetchShell(): Promise<string | undefined> {
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      const res = await fetch(window.location.href, {
        cache: "no-store",
        headers: { accept: "text/html" },
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 200 && res.headers.get("content-type")?.includes("text/html")) {
        return await res.text();
      }
    } catch {
      // The server may still be starting.
    }
  }
  return undefined;
}
