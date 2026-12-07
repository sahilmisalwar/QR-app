const cachePrefix = "nexus-qr-install-";
const installCache = `${cachePrefix}v1`;
const offlinePage = "/offline.html";
const offlineIcon = "/icons/nexus-qr-192.png";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(installCache);
    await cache.addAll([offlinePage, offlineIcon]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith(cachePrefix) && name !== installCache)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  // Only the standalone offline notice and its icon are stored.
  // Keep application code, authentication and check-in data on the live network.
  if (request.mode === "navigate" && url.pathname === "/") {
    event.respondWith(fetch(request).catch(async () =>
      (await caches.match(offlinePage, { cacheName: installCache })) ?? Response.error()));
  }
  if (url.pathname === offlineIcon) {
    event.respondWith(fetch(request).catch(async () =>
      (await caches.match(offlineIcon, { cacheName: installCache })) ?? Response.error()));
  }
});
