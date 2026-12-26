const CACHE = "furframe-models-v1";

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.method !== "GET") return;
  const cacheable =
    url.pathname.startsWith("/models/") || url.pathname.startsWith("/ort/") || url.pathname.startsWith("/samples/");
  if (!cacheable) return;
  event.respondWith(
    (async () => {
      // Cache Storage can fail (for example QuotaExceededError on a phone with little free space).
      // A cache failure must never hide a response the network already delivered.
      let cache = null;
      try {
        cache = await caches.open(CACHE);
        const hit = await cache.match(event.request);
        if (hit) return hit;
      } catch {
        cache = null;
      }
      const response = await fetch(event.request);
      if (cache && response.ok) {
        try {
          await cache.put(event.request, response.clone());
        } catch {
          /* storage full or unavailable: still return the fetched response */
        }
      }
      return response;
    })(),
  );
});
