/* Offline support for "שגיא בפאלץ".
   The page itself: network first, so a new version shows up as soon as there is internet; the saved copy is used offline.
   Fonts and Wikipedia photos: served from the cache first and refreshed in the background. */
const VERSION = "pfalz-v1";
const SHELL = VERSION + "-shell";
const RUNTIME = VERSION + "-runtime";
const SHELL_FILES = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("pfalz-") && k !== SHELL && k !== RUNTIME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const cacheable = (u) =>
  u.origin === self.location.origin ||
  u.hostname === "fonts.googleapis.com" ||
  u.hostname === "fonts.gstatic.com" ||
  u.hostname === "upload.wikimedia.org" ||
  u.hostname.endsWith(".wikipedia.org");

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (req.mode === "navigate") {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put("./index.html", copy));
          return res;
        })
        .catch(() => caches.match("./index.html", { ignoreSearch: true }))
    );
    return;
  }

  if (!cacheable(url)) return;
  e.respondWith(
    caches.open(RUNTIME).then(async (c) => {
      const hit = (await c.match(req)) || (await caches.match(req));
      const net = fetch(req)
        .then((res) => {
          if (res.ok || res.type === "opaque") c.put(req, res.clone());
          return res;
        })
        .catch(() => hit);
      return hit || net;
    })
  );
});
