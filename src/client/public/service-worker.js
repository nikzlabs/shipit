/*
 * Exists only so that the browser offers to install ShipIt as a PWA. Never cache here: a stale
 * client against a newer orchestrator breaks. Activation clears caches left by any older worker.
 * The empty fetch handler is for the install check of older Chrome versions and must not call
 * respondWith.
 */

self.addEventListener("install", () => {

  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {

      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", () => {});
