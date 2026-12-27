// ShipIt page SDK: defines window.shipit in a hosted preview. Generated; do not edit.
// Load it before the page's own scripts. See /shipit-docs/agent-interface-sdk.md.
(function () {
function installShipItPageSdk() {
    const hostWindow = window.parent;
    const source = "shipit-preview";
    const timeoutMs = 5_000;
    const existing = window.shipit;
    if (existing)
        return;
    let embedded = false;
    let currentVisibility = null;
    let settleReady;
    let rejectReady;
    const listeners = new Set();
    const pending = new Map();
    const ready = new Promise((resolve, reject) => {
        settleReady = resolve;
        rejectReady = reject;
    });
    // A page that never reads `ready` must not get an unhandled rejection from it.
    ready.catch(() => undefined);
    // Learn from the host: document.referrer may be the preview after navigation.
    let parentOrigin = null;
    // The empty handshake and opaque origins require "*"; otherwise pin the host origin.
    const postToHost = (message) => {
        hostWindow.postMessage(message, parentOrigin && parentOrigin !== "null" ? parentOrigin : "*");
    };
    const failHandshake = (message) => {
        if (embedded)
            return;
        rejectReady?.(new Error(message));
        rejectReady = undefined;
        settleReady = undefined;
    };
    const timeout = window.setTimeout(() => {
        failHandshake("ShipIt host handshake timed out");
    }, timeoutMs);
    const onMessage = (event) => {
        if (event.source !== hostWindow)
            return;
        const data = event.data;
        if (data?.source !== source)
            return;
        if (parentOrigin === null)
            parentOrigin = event.origin;
        else if (event.origin !== parentOrigin)
            return;
        if (data.type === "visibility" && typeof data.visible === "boolean") {
            currentVisibility = data.visible;
            if (!embedded) {
                embedded = true;
                window.clearTimeout(timeout);
                settleReady?.();
                settleReady = undefined;
                rejectReady = undefined;
            }
            for (const listener of listeners)
                listener(data.visible);
            return;
        }
        if (data.type !== "agent_message_result" || typeof data.requestId !== "string")
            return;
        const request = pending.get(data.requestId);
        if (!request)
            return;
        pending.delete(data.requestId);
        window.clearTimeout(request.timeout);
        if (data.ok === true && data.status === "submitted") {
            request.resolve({ status: "submitted" });
        }
        else {
            request.reject(new Error(typeof data.error === "string" ? data.error : "ShipIt rejected the message"));
        }
    };
    window.addEventListener("message", onMessage);
    const sdk = {
        get embedded() { return embedded; },
        ready,
        visibility: {
            get current() { return currentVisibility; },
            subscribe(listener) {
                listeners.add(listener);
                if (currentVisibility !== null)
                    listener(currentVisibility);
                return () => listeners.delete(listener);
            },
        },
        agent: {
            async sendMessage(input) {
                if (!input || typeof input.text !== "string" || input.text.trim().length === 0) {
                    throw new Error("ShipIt agent messages require non-empty text");
                }
                if (input.text.length > 50_000) {
                    throw new Error("ShipIt agent messages cannot exceed 50000 characters");
                }
                await ready;
                // Not crypto.randomUUID(): browsers omit it on plain-http pages off localhost.
                const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
                return await new Promise((resolve, reject) => {
                    const timeout = window.setTimeout(() => {
                        pending.delete(requestId);
                        reject(new Error("ShipIt agent message timed out"));
                    }, 30_000);
                    pending.set(requestId, { resolve, reject, timeout });
                    postToHost({
                        source,
                        type: "agent_message",
                        requestId,
                        payload: { text: input.text },
                    });
                });
            },
        },
    };
    Object.defineProperty(window, "shipit", {
        value: sdk,
        configurable: false,
        enumerable: true,
        writable: false,
    });
    if (hostWindow === window) {
        window.clearTimeout(timeout);
        failHandshake("This page is not embedded in ShipIt");
        return;
    }
    postToHost({ source, type: "ready" });
}
installShipItPageSdk();
})();
