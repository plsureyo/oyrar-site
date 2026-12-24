// oyrar.loc.cc service worker: slow-network / offline support
// HTML: network-first (always fresh, cache fallback)
// JSON/images: stale-while-revalidate (instant, refreshed in background)
// Math PDFs (cross-origin): cache-first so re-drawn problems open instantly
const CACHE = "oyrar-v1";
const PDF_CACHE = "oyrar-pdf-v1";
const PDF_LIMIT = 60;

self.addEventListener("install", (e) => {
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE && k !== PDF_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

async function trimPdfCache() {
  const cache = await caches.open(PDF_CACHE);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - PDF_LIMIT; i++) await cache.delete(keys[i]);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Cross-origin math PDFs: cache-first (opaque responses are fine to store)
  if (url.hostname === "mikiotaniguchi.com" && url.pathname.endsWith(".pdf")) {
    e.respondWith(
      caches.open(PDF_CACHE).then(async (cache) => {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        const res = await fetch(req);
        cache.put(req, res.clone()).then(trimPdfCache).catch(() => {});
        return res;
      })
    );
    return;
  }

  if (url.origin !== location.origin) return; // Gemini API etc.: untouched

  const isHtml = req.mode === "navigate" || url.pathname.endsWith(".html") || url.pathname === "/";
  if (isHtml) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }))
    );
    return;
  }

  // Data JSON, favicon, previews: stale-while-revalidate
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req);
      const network = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});
