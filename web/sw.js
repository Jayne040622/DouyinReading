const SHELL_VERSION = "3";
const SHELL_CACHE = `douyin-reading-shell-v${SHELL_VERSION}`;
const SHELL_PATHS = new Set([
  "/",
  `/app.js?v=${SHELL_VERSION}`,
  `/style.css?v=${SHELL_VERSION}`,
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
]);
const ARTICLE_ID_RE = /^[0-9]{10,25}$/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          [...SHELL_PATHS].map(async (path) => {
            const response = await fetch(new Request(path, { cache: "no-store" }));
            if (response.ok && response.type === "basic") {
              await cache.put(path, response);
            }
          }),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim())
      .then(() =>
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
          for (const client of windows) {
            client.postMessage({ type: "shell-updated", version: SHELL_VERSION });
          }
        }),
      ),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const shellKey = url.pathname + url.search;
  // Never intercept or cache private API, media, exports, or health checks.
  if (!SHELL_PATHS.has(shellKey)) return;

  event.respondWith(
    fetch(shellKey, { cache: "no-store", credentials: "same-origin" })
      .then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(shellKey, copy));
        }
        return response;
      })
      .catch(() => caches.match(shellKey)),
  );
});

function resolveTargetUrl(payload) {
  if (payload && typeof payload.article_id === "string" && ARTICLE_ID_RE.test(payload.article_id)) {
    return `/?article=${payload.article_id}`;
  }
  if (
    payload &&
    Array.isArray(payload.article_ids) &&
    payload.article_ids.length === 1 &&
    typeof payload.article_ids[0] === "string" &&
    ARTICLE_ID_RE.test(payload.article_ids[0])
  ) {
    return `/?article=${payload.article_ids[0]}`;
  }
  if (
    payload &&
    typeof payload.url === "string" &&
    payload.url.startsWith("/") &&
    !payload.url.startsWith("//")
  ) {
    return payload.url;
  }
  return "/";
}

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : "收藏阅读";
  const body =
    typeof payload.body === "string" && payload.body.trim()
      ? payload.body.trim()
      : "有新的收藏可以阅读";
  const targetUrl = resolveTargetUrl(payload);
  const tag =
    typeof payload.date === "string" && payload.date
      ? `douyin-reading-${payload.date}`
      : "douyin-reading";

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag,
      data: {
        url: targetUrl,
        article_ids: Array.isArray(payload.article_ids) ? payload.article_ids : [],
      },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data && typeof event.notification.data.url === "string"
    ? event.notification.data.url
    : "/";
  const resolved = new URL(rawUrl, self.location.origin);
  const target = resolved.origin === self.location.origin ? resolved.href : `${self.location.origin}/`;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        if ("focus" in client) {
          await client.focus();
        }
        if (client.url !== target && "navigate" in client) {
          await client.navigate(target);
        } else {
          client.postMessage({ type: "open-url", url: resolved.pathname + resolved.search });
        }
        return;
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(target);
      }
    }),
  );
});
