/* Offline support and updates for "שגיא בפאלץ".
   The page itself: always asked from the network first (revalidated, so a new version shows up as soon as there is internet);
   the saved copy is used offline.
   version.json: never cached, so every phone can see when a new version is out.
   Photos (Wikimedia) and fonts: kept on the phone after the first load and served from there.
   The face model for the journal (face-api on jsdelivr, a fixed version): downloaded once and kept, like the photos.
   Flight alerts: shows the notifications the alerts server sends, and opens the app on tap. */
const VERSION = "pfalz-v5";
const SHELL = VERSION + "-shell";
const RUNTIME = VERSION + "-runtime";
const SHELL_FILES = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png"];
const PHOTO_HOSTS = ["upload.wikimedia.org", "commons.wikimedia.org"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(SHELL)
      .then((c) => c.addAll(SHELL_FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("pfalz-") && k !== SHELL && k !== RUNTIME && !k.endsWith("-runtime"))
            .map((k) => caches.delete(k))
        )
      )
      // photos saved by an older version are moved over instead of downloaded again
      .then(() => caches.keys())
      .then(async (keys) => {
        const old = keys.filter((k) => k.endsWith("-runtime") && k !== RUNTIME);
        if (!old.length) return;
        const dst = await caches.open(RUNTIME);
        for (const k of old) {
          const src = await caches.open(k);
          for (const req of await src.keys()) {
            const res = await src.match(req);
            if (res && !(await dst.match(req))) await dst.put(req, res);
          }
          await caches.delete(k);
        }
      })
      .then(() => self.clients.claim())
  );
});

const isPhotoOrFont = (u) =>
  PHOTO_HOSTS.includes(u.hostname) || u.hostname.endsWith(".wikipedia.org") || u.hostname === "fonts.gstatic.com";
const isFaceLib = (u) => u.hostname === "cdn.jsdelivr.net" && u.pathname.startsWith("/npm/@vladmandic/face-api@");
const cacheable = (u) => u.origin === self.location.origin || u.hostname === "fonts.googleapis.com" || isPhotoOrFont(u) || isFaceLib(u);

/* the page asks to download all photos once, so they work without internet */
async function warm(urls) {
  const c = await caches.open(RUNTIME);
  const list = urls.filter((u) => {
    try { return PHOTO_HOSTS.includes(new URL(u).hostname); } catch (e) { return false; }
  });
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const u = list[i++];
      try {
        if (await c.match(u)) continue;
        // a normal (CORS) copy takes far less space on the phone; the opaque one is the fallback
        let res = null;
        try { res = await fetch(u, { mode: "cors", credentials: "omit" }); } catch (err) {}
        if (!res || !res.ok) res = await fetch(new Request(u, { mode: "no-cors" }));
        if (res.ok || res.type === "opaque") await c.put(u, res);
      } catch (e) {}
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type === "warm" && Array.isArray(d.urls)) e.waitUntil(warm(d.urls.slice(0, 300)));
  if (d.type === "skip") self.skipWaiting();
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // never from the cache: the version check, and the server code that the setup page copies
  if (url.origin === self.location.origin && /\/(version\.json|worker\.js)$/.test(url.pathname)) return;

  if (req.mode === "navigate") {
    let fresh = req;
    try { fresh = new Request(req, { cache: "no-cache" }); } catch (err) {}
    e.respondWith(
      fetch(fresh)
        .then((res) => {
          // only the app page itself is kept for offline use (not setup.html)
          const isApp = url.origin === self.location.origin && /\/(index\.html)?$/.test(url.pathname);
          if (isApp && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put("./index.html", copy));
          }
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
      if (hit && (isPhotoOrFont(url) || isFaceLib(url))) return hit;
      const net = fetch(req)
        .then((res) => {
          if (res.ok || res.type === "opaque") c.put(req, res.clone());
          return res;
        })
        .catch(() => hit || Response.error());
      return hit || net;
    })
  );
});

/* flight alerts from the alerts server (worker.js) */
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : "" }; }
  const scope = self.registration.scope;
  const opts = {
    body: d.body || "",
    icon: scope + "icon-192.png",
    dir: "rtl",
    lang: "he",
    data: { url: typeof d.url === "string" && d.url.startsWith("#") ? d.url : "#today" },
  };
  if (d.tag) { opts.tag = d.tag; opts.renotify = true; }
  if (d.urgent) { opts.requireInteraction = true; opts.vibrate = [200, 100, 200, 100, 300]; }
  e.waitUntil(self.registration.showNotification(d.title || "שגיא בפאלץ", opts));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const scope = self.registration.scope;
  const target = scope + ((e.notification.data && e.notification.data.url) || "#today");
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
      const c = list.find((w) => w.url.startsWith(scope));
      if (c) {
        try { await c.focus(); } catch (err) {}
        c.postMessage({ type: "go", url: target });
        return;
      }
      return self.clients.openWindow(target);
    })
  );
});
