// Renzo service worker (Next.js static-export shell).
//  • Caches the app shell so the SPA loads with no network.
//  • Serves offline-saved media (/files/*) and subtitles (/api/captions/*) from a
//    dedicated cache, with HTTP range support so <video> can seek.
// The page writes into the offline cache (Offline.save); the SW only reads it.
// Cache names are shared with the previous frontend on purpose: renzo-offline-v1
// holds user downloads and must survive the UI swap.
const SHELL = "renzo-shell-v1";
const OFFLINE = "renzo-offline-v1";
const CORE = [
  "/", "/library/", "/updates/", "/history/", "/downloads/",
  "/title/", "/watch/", "/settings/",
  "/tvnav.js", "/site.webmanifest", "/renzo-banner.png",
  "/android-chrome-192x192.png", "/android-chrome-512x512.png", "/favicon.ico",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(SHELL)
      .then((c) => Promise.allSettled(CORE.map((u) => c.add(new Request(u, { cache: "reload" })))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== SHELL && k !== OFFLINE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Build a 206 partial from a full cached response so the video element can seek.
// Blob.slice() is lazy (disk-backed), so this doesn't load the whole file into RAM.
async function rangeResponse(cached, req) {
  const range = req.headers.get("range");
  if (!range) return cached;
  const blob = await cached.blob();
  const size = blob.size;
  const m = /bytes=(\d+)-(\d*)/.exec(range);
  const start = m ? parseInt(m[1], 10) : 0;
  const end = m && m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
  if (start > end || start >= size) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Content-Type": cached.headers.get("Content-Type") || "application/octet-stream",
    },
  });
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // cross-origin (Real-Debrid) passes through
  const p = url.pathname;

  // Offline-saved media + subtitles: cache-first (with range), else network.
  if (p.startsWith("/files/") || p.startsWith("/api/captions/")) {
    e.respondWith((async () => {
      const c = await caches.open(OFFLINE);
      const hit = await c.match(p, { ignoreSearch: true });
      if (hit) return p.startsWith("/files/") ? rangeResponse(hit, req) : hit;
      return fetch(req);
    })());
    return;
  }

  // Dynamic, per-user endpoints: always network (never cache).
  if (p.startsWith("/api/") || p.startsWith("/jellyfin/") || p === "/version") return;

  // Navigations: network-first (fresh UI); offline, serve that route's cached
  // HTML if we have it, else the shell root (client boot handles the rest).
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        return await fetch(req);
      } catch {
        const hit = await caches.match(req, { ignoreSearch: true });
        return hit || caches.match("/", { ignoreSearch: true });
      }
    })());
    return;
  }

  // Build-hashed chunks never change: cache-first. Everything else (page data,
  // RSC payloads, icons) is network-first with the cache as the offline copy.
  // All of it used to be cache-first, so after a deploy the old build's page
  // data was served against the new build's chunks (review finding 54).
  const immutable = p.startsWith("/_next/static/");
  e.respondWith((async () => {
    const c = await caches.open(SHELL);
    const hit = await c.match(p, { ignoreSearch: true });
    if (immutable && hit) return hit;
    try {
      const r = await fetch(req);
      if (r.ok) { await c.put(p, r.clone()); trimShell(c); }
      return r;
    } catch {
      return hit || Response.error();
    }
  })());
});

// The shell cache only ever grew (every build adds its chunks). Oldest entries
// beyond the cap go; offline downloads live in OFFLINE and are never touched.
const SHELL_MAX = 400;
async function trimShell(c) {
  const keys = await c.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - SHELL_MAX))) await c.delete(k);
}
