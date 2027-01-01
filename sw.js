// oyrar.loc.cc service worker: slow-network / offline support
// HTML: network-first with a 3s timeout (cache fallback, then "/" -> "/index.html" -> "/404.html")
// JSON/images/etc: stale-while-revalidate (instant, refreshed in background)
// Cross-origin requests (Gemini API, mikiotaniguchi.com math PDFs) are never
// intercepted or cached; math PDFs in particular must stay uncached.
const VERSION = "v12";
const CACHE = "oyrar-" + VERSION;
const HTML_TIMEOUT_MS = 3000;

// Known pages, for trailing-slash normalization (/wayaku.html/ or /wayaku/
// -> /wayaku.html). Unknown paths are left alone and get the real 404.
const PAGES = [
  "index", "target", "nekusute", "kobun", "wayaku", "kobun-dokkai",
  "math", "apikey", "2048", "tetris", "minesweeper", "tsume", "weather",
];

function slashRedirect(url) {
  const m = url.pathname.match(/^\/([\w-]+)(?:\.html)?\/+$/);
  if (!m || !PAGES.includes(m[1])) return null;
  const target = new URL(url.href);
  target.pathname = m[1] === "index" ? "/" : "/" + m[1] + ".html";
  return target.href;
}

// Core assets precached on install. Heavy single files are deliberately left
// out and cached on first visit instead: tsume.html (~1.2MB),
// wayaku-data.json (~2.1MB), apikey-img/*.svg (~274KB total, lazy-loaded).
const PRECACHE = [
  "/",
  "/index.html",
  "/404.html",
  "/2048.html",
  "/tetris.html",
  "/minesweeper.html",
  "/weather.html",
  "/target.html",
  "/nekusute.html",
  "/wayaku.html",
  "/kobun.html",
  "/kobun-dokkai.html",
  "/math.html",
  "/apikey.html",
  "/favicon.svg",
  "/preview-2048.png",
  "/preview-tetris.png",
  "/preview-target.png",
  "/preview-minesweeper.svg",
  "/math.json",
  "/kobun-dokkai-data.json",
];

// Cache Storage may be unavailable (private mode, quota, old browser).
// Every cache access goes through here so online fetching never breaks.
async function openCache() {
  try {
    if (typeof caches === "undefined") return null;
    return await caches.open(CACHE);
  } catch (e) {
    return null;
  }
}

async function cacheMatch(cache, req, options) {
  if (!cache) return undefined;
  try {
    return await cache.match(req, options);
  } catch (e) {
    return undefined;
  }
}

// Only successful responses are stored; the write is awaited by the caller
// (via the network promise passed to waitUntil) so it is not cut short.
async function cachePut(cache, req, res) {
  if (!cache || !res || !res.ok) return;
  try {
    await cache.put(req, res.clone());
  } catch (e) {
    // Quota etc.: serving the response matters more than caching it.
  }
}

function offlineResponse() {
  return new Response(
    "<!doctype html><html lang=ja><meta charset=utf-8><base href=\"/\">" +
      "<title>オフライン | oyrar.loc.cc</title>" +
      "<p>オフラインのため表示できません。接続を確認して再読み込みしてください。</p>" +
      "<p><a href=\"/index.html\">トップへ戻る</a></p>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const cache = await openCache();
      if (cache) {
        // Add individually: one missing/failing asset must not sink the rest.
        // cache.add rejects on non-2xx, so error pages are not precached.
        await Promise.allSettled(PRECACHE.map((url) => cache.add(url)));
      }
    })()
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      try {
        if (typeof caches !== "undefined") {
          const keys = await caches.keys();
          await Promise.all(
            keys.filter((k) => k !== CACHE).map((k) => caches.delete(k).catch(() => false))
          );
        }
      } catch (err) {
        // Old caches may linger; claiming clients still matters.
      }
      await self.clients.claim();
    })()
  );
});

// Network fetch that also stores successful responses. Started synchronously
// in the fetch handler so waitUntil can cover the cache write / revalidation.
function fetchAndCache(req) {
  return (async () => {
    const res = await fetch(req);
    if (res.ok) await cachePut(await openCache(), req, res);
    return res;
  })();
}

// When a cached page is served under a different (e.g. deep) URL, its
// relative links would resolve against that URL and break. Inject
// <base href="/"> if the page does not already declare one.
async function withBase(res, status) {
  if (!res) return res;
  const type = res.headers.get("Content-Type") || "";
  if (!type.includes("text/html")) return res;
  try {
    let text = await res.clone().text();
    if (!/<base[\s>]/i.test(text)) {
      text = /<head[^>]*>/i.test(text)
        ? text.replace(/<head[^>]*>/i, (m) => m + '<base href="/">')
        : '<base href="/">' + text;
    }
    const headers = new Headers(res.headers);
    headers.delete("Content-Length");
    return new Response(text, { status: status || res.status, headers });
  } catch (e) {
    return res;
  }
}

async function navigateFallback(cache, req) {
  // Requested URL -> "/" -> "/index.html" -> "/404.html" -> synthetic offline
  // page. Always resolves to a Response, never undefined.
  const hit =
    (await cacheMatch(cache, req, { ignoreSearch: true })) ||
    (await cacheMatch(cache, "/")) ||
    (await cacheMatch(cache, "/index.html")) ||
    (await cacheMatch(cache, "/404.html"));
  return hit ? withBase(hit) : offlineResponse();
}

// A network error page should not replace a good cached copy of the same
// page. Unknown URLs still surface as 404 (cached 404 page, status kept).
async function networkResult(cache, req, res) {
  if (res.ok || req.mode !== "navigate") return res;
  const hit = await cacheMatch(cache, req, { ignoreSearch: true });
  if (hit) return withBase(hit);
  if (res.status >= 500) return navigateFallback(cache, req);
  if (res.status === 404) {
    const notFound = await cacheMatch(cache, "/404.html");
    if (notFound) return withBase(notFound, 404);
  }
  return res;
}

async function handleHtml(req, network) {
  const cache = await openCache();
  const outcome = network.then(
    (res) => ({ res }),
    (err) => ({ err })
  );
  const timed = await Promise.race([
    outcome,
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), HTML_TIMEOUT_MS)),
  ]);
  if (timed.res) return networkResult(cache, req, timed.res);
  if (timed.timeout) {
    // Slow network: show the cached copy of this page if we have one.
    // The network request keeps running under waitUntil and refreshes the
    // cache for next time. Without a cached copy, keep waiting for it
    // rather than substituting a different page prematurely.
    const hit = await cacheMatch(cache, req, { ignoreSearch: true });
    if (hit) return withBase(hit);
    const settled = await outcome;
    if (settled.res) return networkResult(cache, req, settled.res);
  }
  return navigateFallback(cache, req);
}

async function handleSWR(req, network) {
  const cache = await openCache();
  const hit = await cacheMatch(cache, req);
  if (hit) return hit; // revalidation continues under waitUntil
  try {
    return await network;
  } catch (e) {
    return new Response("", { status: 503 });
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Gemini API, math PDFs (mikiotaniguchi.com), any cross-origin: untouched.
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith(".pdf")) return; // PDFs are never cached

  if (req.mode === "navigate") {
    const target = slashRedirect(url);
    if (target) {
      e.respondWith(Response.redirect(target, 302));
      return;
    }
  }

  const network = fetchAndCache(req);
  e.waitUntil(network.catch(() => {}));

  const isHtml =
    req.mode === "navigate" || url.pathname.endsWith(".html") || url.pathname === "/";
  e.respondWith(isHtml ? handleHtml(req, network) : handleSWR(req, network));
});
