import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
};

function makeFixtureMp4() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-reading-e2e-"));
  const mp4 = path.join(dir, "fixture.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=160x90:r=15",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=16000",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      mp4,
    ],
    { stdio: "inherit" },
  );
  return { dir, mp4 };
}

const LEGACY_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>收藏阅读</title>
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <header id="topbar" class="topbar"></header>
    <div id="banner" class="banner" hidden></div>
    <main id="main" class="main" tabindex="-1"></main>
    <div id="sr-status" class="sr-only"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>`;

const LEGACY_APP_JS = `
async function bootLegacy() {
  if ("serviceWorker" in navigator) {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  }
  const res = await fetch("/api/today", { credentials: "same-origin", cache: "no-store" });
  const main = document.getElementById("main");
  if (res.status === 401) {
    const form = document.createElement("form");
    const input = document.createElement("input");
    input.id = "password-input";
    input.type = "password";
    const btn = document.createElement("button");
    btn.type = "submit";
    btn.textContent = "登录";
    form.append(input, btn);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: input.value }),
      });
      await bootLegacy();
    });
    main.replaceChildren(form);
    return;
  }
  const data = await res.json();
  const h1 = document.createElement("h1");
  h1.className = "today-title";
  h1.textContent = "今日阅读";
  const list = document.createElement("ol");
  list.className = "today-list";
  for (const item of data.articles) {
    const li = document.createElement("li");
    li.className = "today-item";
    li.textContent = item.title;
    list.append(li);
  }
  main.replaceChildren(h1, list);
}
bootLegacy();
`;

const LEGACY_V2_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>收藏阅读</title>
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="stylesheet" href="/style.css?v=2" />
  </head>
  <body>
    <header id="topbar" class="topbar"></header>
    <div id="banner" class="banner" hidden></div>
    <main id="main" class="main" tabindex="-1"></main>
    <div id="sr-status" class="sr-only"></div>
    <script type="module" src="/app.js?v=2"></script>
  </body>
</html>`;

const LEGACY_V2_SW_JS = `
const SHELL_VERSION = "2";
const SHELL_CACHE = "douyin-reading-shell-v2";
const SHELL_PATHS = new Set(["/", "/app.js?v=2", "/style.css?v=2", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]);
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((c) => Promise.all([...SHELL_PATHS].map(async (p) => {
        const res = await fetch(new Request(p, { cache: "no-store" }));
        if (res.ok && res.type === "basic") await c.put(p, res);
      })))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const key = url.pathname + url.search;
  if (!SHELL_PATHS.has(key)) return;
  event.respondWith(
    fetch(key, { cache: "no-store", credentials: "same-origin" }).then((res) => {
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then((c) => c.put(key, copy));
      }
      return res;
    }).catch(() => caches.match(key)),
  );
});
`;

const LEGACY_SW_JS = `
const SHELL_CACHE = "douyin-reading-shell-v1";
const SHELL_PATHS = new Set(["/", "/app.js", "/style.css", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]);
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll([...SHELL_PATHS])).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.search !== "" || !SHELL_PATHS.has(url.pathname)) return;
  event.respondWith(
    fetch(event.request).then((res) => {
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then((c) => c.put(event.request, copy));
      }
      return res;
    }).catch(() => caches.match(event.request)),
  );
});
`;

function makeArticle(index, { read = false, titlePrefix = "收藏文章" } = {}) {
  const id = `990000000000000${String(index).padStart(4, "0")}`;
  return {
    id,
    title: `${titlePrefix} #${index}`,
    summary: `这是第 ${index} 篇测试摘要`,
    status: "reviewed",
    stage: "material_ready",
    read,
    read_at: read ? "2026-12-06T01:00:00Z" : null,
    duration_seconds: 3,
    source: { author: `作者${index}`, url: `https://www.douyin.com/video/${id}`, description: "测试简介" },
    sections: [
      { title: "开场要点", text: "第一段内容", start_seconds: 0 },
      { title: "核心论证", text: "第二段内容", start_seconds: 1.5 },
    ],
    claims: [{ text: "关键结论", evidence: { segment_ids: [1], frame_ids: [] } }],
    body_markdown: "## 正文\n\n测试正文内容。",
    evidence: {
      segments: [
        { id: 1, start: 0, end: 1.5, text: "第一句测试字幕" },
        { id: 2, start: 1.5, end: 3.0, text: "第二句测试字幕" },
      ],
      frames: [],
    },
    assets: {
      video: `/api/articles/${id}/assets/video.mp4`,
      srt: null,
    },
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function startTestServer(mp4Path) {
  const mp4Bytes = fs.readFileSync(mp4Path);
  const serverState = {
    mode: "legacy", // "legacy" | "new"
    simulateProxyCacheOnStatic: true,
    authenticated: false,
    libraryArticles: Array.from({ length: 30 }, (_, i) => makeArticle(i + 1, { read: i < 5 })),
    todayArticles: [
      makeArticle(101, { titlePrefix: "今日推荐草稿" }),
      makeArticle(102, { titlePrefix: "今日推荐草稿" }),
      makeArticle(103, { titlePrefix: "今日推荐草稿" }),
    ],
    requests: [],
    failNextEndpoint: null, // { path, status }
    holdEndpoint: null, // { path, deferred }
    holdPatch: null, // deferred
  };

  function sendJson(res, status, data, extraHeaders = {}) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;
    const isAuthed = serverState.authenticated && (req.headers.cookie || "").includes("reading_session=ok");

    if (pathname.startsWith("/api/")) {
      serverState.requests.push({ method: req.method, path: pathname, search: url.search });

      if (pathname === "/api/session" && req.method === "POST") {
        serverState.authenticated = true;
        sendJson(res, 200, { ok: true }, { "Set-Cookie": "reading_session=ok; HttpOnly; SameSite=Strict; Path=/" });
        return;
      }
      if (pathname === "/api/session" && req.method === "DELETE") {
        serverState.authenticated = false;
        sendJson(res, 200, { ok: true }, { "Set-Cookie": "reading_session=; Max-Age=0; Path=/" });
        return;
      }
      if (!isAuthed) {
        sendJson(res, 401, { detail: "unauthorized" });
        return;
      }
      if (pathname === "/api/session" && req.method === "GET") {
        sendJson(res, 200, { authenticated: true });
        return;
      }
      if (pathname === "/api/push/key") {
        sendJson(res, 503, { detail: "push_unconfigured" });
        return;
      }

      if (serverState.holdEndpoint && serverState.holdEndpoint.path === pathname && req.method === "GET") {
        const d = serverState.holdEndpoint.deferred;
        serverState.holdEndpoint = null;
        await d.promise;
      }

      if (serverState.failNextEndpoint && serverState.failNextEndpoint.path === pathname && req.method === "GET") {
        const status = serverState.failNextEndpoint.status;
        serverState.failNextEndpoint = null;
        sendJson(res, status, { detail: "simulated_failure" });
        return;
      }

      if (pathname === "/api/library" && req.method === "GET") {
        sendJson(res, 200, { date: "2026-12-06", articles: serverState.libraryArticles });
        return;
      }
      if (pathname === "/api/today" && req.method === "GET") {
        sendJson(res, 200, { date: "2026-12-06", articles: serverState.todayArticles });
        return;
      }

      const readMatch = /^\/api\/articles\/([0-9]+)\/read$/.exec(pathname);
      if (readMatch && req.method === "PATCH") {
        if (serverState.holdPatch) {
          const d = serverState.holdPatch;
          serverState.holdPatch = null;
          await d.promise;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body || "{}");
        const target =
          serverState.libraryArticles.find((a) => a.id === readMatch[1]) ||
          serverState.todayArticles.find((a) => a.id === readMatch[1]);
        if (target) {
          target.read = Boolean(parsed.read);
          target.read_at = target.read ? "2026-12-06T02:00:00Z" : null;
        }
        sendJson(res, 200, { id: readMatch[1], read: Boolean(parsed.read), read_at: target ? target.read_at : null });
        return;
      }

      const videoMatch = /^\/api\/articles\/([0-9]+)\/assets\/video\.mp4$/.exec(pathname);
      if (videoMatch && req.method === "GET") {
        const range = req.headers.range;
        if (range) {
          const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
          const start = Number(startStr) || 0;
          const end = endStr ? Number(endStr) : mp4Bytes.length - 1;
          res.writeHead(206, {
            "Content-Type": "video/mp4",
            "Content-Range": `bytes ${start}-${end}/${mp4Bytes.length}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "Cache-Control": "no-store",
          });
          res.end(mp4Bytes.subarray(start, end + 1));
        } else {
          res.writeHead(200, {
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Length": String(mp4Bytes.length),
            "Cache-Control": "no-store",
          });
          res.end(mp4Bytes);
        }
        return;
      }

      const articleMatch = /^\/api\/articles\/([0-9]+)$/.exec(pathname);
      if (articleMatch && req.method === "GET") {
        const target =
          serverState.libraryArticles.find((a) => a.id === articleMatch[1]) ||
          serverState.todayArticles.find((a) => a.id === articleMatch[1]);
        if (!target) {
          sendJson(res, 404, { detail: "not_found" });
          return;
        }
        sendJson(res, 200, target);
        return;
      }

      sendJson(res, 404, { detail: "not_found" });
      return;
    }

    // Static shell files
    if (serverState.mode === "legacy") {
      if (pathname === "/") {
        res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-cache" });
        res.end(LEGACY_INDEX_HTML);
        return;
      }
      if (pathname === "/app.js") {
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Cache-Control": serverState.simulateProxyCacheOnStatic ? "public, max-age=14400" : "no-cache",
        });
        res.end(LEGACY_APP_JS);
        return;
      }
      if (pathname === "/sw.js") {
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Service-Worker-Allowed": "/",
          "Cache-Control": serverState.simulateProxyCacheOnStatic ? "public, max-age=14400" : "no-cache",
        });
        res.end(LEGACY_SW_JS);
        return;
      }
    }

    if (serverState.mode === "legacy_v2") {
      if (pathname === "/") {
        res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-cache, no-store, must-revalidate" });
        res.end(LEGACY_V2_INDEX_HTML);
        return;
      }
      if (pathname === "/app.js") {
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Cache-Control": serverState.simulateProxyCacheOnStatic ? "public, max-age=14400" : "no-cache",
        });
        res.end(LEGACY_APP_JS);
        return;
      }
      if (pathname === "/sw.js") {
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Service-Worker-Allowed": "/",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        });
        res.end(LEGACY_V2_SW_JS);
        return;
      }
    }

    const fileMap = {
      "/": "index.html",
      "/app.js": "app.js",
      "/style.css": "style.css",
      "/manifest.webmanifest": "manifest.webmanifest",
      "/sw.js": "sw.js",
      "/icon-192.png": "icon-192.png",
      "/icon-512.png": "icon-512.png",
      "/apple-touch-icon.png": "apple-touch-icon.png",
    };
    const filename = fileMap[pathname];
    if (!filename) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const content = fs.readFileSync(path.join(WEB_DIR, filename));
    const ext = path.extname(filename);
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control":
        serverState.simulateProxyCacheOnStatic && (filename === "app.js" || filename === "style.css")
          ? "public, max-age=14400"
          : "no-cache, no-store, must-revalidate",
    };
    if (filename === "sw.js") {
      headers["Service-Worker-Allowed"] = "/";
    }
    res.writeHead(200, headers);
    res.end(content);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}`, serverState };
}

async function setVisibilityAndResume(page, events = ["visibilitychange"]) {
  await page.evaluate((evts) => {
    let vis = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => vis,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    vis = "visible";
    for (const evt of evts) {
      if (evt === "visibilitychange") {
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (evt === "pageshow") {
        const ps = new Event("pageshow");
        Object.defineProperty(ps, "persisted", { value: true });
        window.dispatchEvent(ps);
      } else if (evt === "focus") {
        window.dispatchEvent(new Event("focus"));
      }
    }
  }, events);
}

async function run() {
  const { dir: tmpDir, mp4 } = makeFixtureMp4();
  const { server, origin, serverState } = await startTestServer(mp4);
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => console.error("[pageerror]", err));

    // 1. Reproduce legacy 307d1c3 PWA + 4-hour HTTP cache + v1 SW
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#password-input");
    await page.fill("#password-input", "test-pass");
    await page.click('button[type="submit"]');
    await page.waitForSelector(".today-title");
    assert.equal(await page.textContent(".today-title"), "今日阅读", "Legacy page should show 今日阅读");
    assert.equal(await page.locator(".today-item").count(), 3, "Legacy page should show 3 today items");
    assert.equal(await page.locator(".scope-switch").count(), 0, "Legacy page has no scope switch");

    const legacyCaches = await page.evaluate(() => caches.keys());
    assert.deepEqual(legacyCaches, ["douyin-reading-shell-v1"], "Legacy SW should cache v1 shell");

    // 1b. Upgrade from v1 to v2 shell (simulating deployed production efced1a with ?v=2 and shell-v2)
    serverState.mode = "legacy_v2";
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    });
    await page.waitForFunction(async () => {
      const keys = await caches.keys();
      return keys.includes("douyin-reading-shell-v2") && !keys.includes("douyin-reading-shell-v1");
    });

    // 2. Deploy new v3 shell (even while simulating proxy 4h cache on /app.js & /style.css!)
    serverState.mode = "new";
    serverState.requests.length = 0;

    // Simulate cold reopen of original Home Screen icon (navigation to /) -> upgrades v2 -> v3 without reinstall
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".scope-switch");
    assert.equal(await page.textContent(".today-title"), "收藏阅读库", "First reopen must upgrade to full library");
    assert.equal(await page.locator(".today-item").count(), 20, "First page should render 20 of 25 items");
    assert.ok(await page.locator("#load-more-btn").isVisible(), "Pagination load-more button visible");
    assert.ok(await page.locator("#category-filter-select").isVisible(), "v3 category filter select visible");

    // Wait for new SW v3 to activate and purge v2 cache
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    });
    await page.waitForFunction(async () => {
      const keys = await caches.keys();
      return keys.includes("douyin-reading-shell-v3") && !keys.includes("douyin-reading-shell-v2") && !keys.includes("douyin-reading-shell-v1");
    });

    const v3CacheEntries = await page.evaluate(async () => {
      const cache = await caches.open("douyin-reading-shell-v3");
      const reqs = await cache.keys();
      return reqs.map((r) => {
        const u = new URL(r.url);
        return u.pathname + u.search;
      });
    });
    assert.ok(v3CacheEntries.includes("/"), "v3 offline shell caches /");
    assert.ok(v3CacheEntries.includes("/app.js?v=3"), "v3 offline shell caches /app.js?v=3");
    assert.ok(v3CacheEntries.includes("/style.css?v=3"), "v3 offline shell caches /style.css?v=3");
    assert.ok(!v3CacheEntries.some((p) => p.startsWith("/api/")), "SW must never cache private /api/*");

    // Verify offline shell still loads from v3 cache (and private APIs fail cleanly instead of serving stale cached JSON)
    await context.setOffline(true);
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".login-shell");
    await context.setOffline(false);
    serverState.requests.length = 0;
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".scope-switch");

    const initialLibCalls = serverState.requests.filter((r) => r.path === "/api/library").length;
    assert.equal(initialLibCalls, 1, "Initial boot should fetch /api/library exactly once");

    // 3. Preserve filter ("unread") + pagination (visibleCount) across background -> foreground resume
    await page.click('[data-filter="unread"]');
    assert.equal(await page.locator(".today-item").count(), 20, "First page of unread shows 20 of 25");
    await page.click("#load-more-btn");
    assert.equal(await page.locator(".today-item").count(), 25, "All 25 unread items shown after load-more");

    // Mutate server: add new unread article #31 while in background
    serverState.libraryArticles.unshift(makeArticle(31, { read: false, titlePrefix: "新增收藏" }));
    serverState.requests.length = 0;

    await setVisibilityAndResume(page, ["visibilitychange", "pageshow", "focus"]);
    await page.waitForFunction(() => document.body.textContent.includes("新增收藏 #31"));

    // Verify single-activation deduplication (visibilitychange + pageshow + focus -> 1 request)
    await page.waitForTimeout(150);
    const resumeLibCalls = serverState.requests.filter((r) => r.path === "/api/library").length;
    assert.equal(resumeLibCalls, 1, "Single activation with visibilitychange+pageshow+focus must dedupe to 1 request");
    assert.equal(
      await page.locator('[data-filter="unread"]').getAttribute("aria-pressed"),
      "true",
      "Unread filter must be preserved",
    );
    assert.equal(await page.locator(".today-item").count(), 26, "Pagination count preserved (26 unread visible, not reset to 20)");

    // 4. Standalone pageshow (bfcache restore) after pagehide triggers 1 refresh
    serverState.libraryArticles.unshift(makeArticle(27, { read: false, titlePrefix: "bfcache恢复" }));
    serverState.requests.length = 0;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("pagehide"));
      const ps = new Event("pageshow");
      Object.defineProperty(ps, "persisted", { value: true });
      window.dispatchEvent(ps);
    });
    await page.waitForFunction(() => document.body.textContent.includes("bfcache恢复 #27"));
    assert.equal(serverState.requests.filter((r) => r.path === "/api/library").length, 1);

    // 5. Local interaction guards: selection, delete confirm dialog, in-flight read PATCH
    await page.click('[data-action="select"]');
    await page.waitForSelector("#today-selection-bar");
    serverState.requests.length = 0;
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(150);
    assert.equal(serverState.requests.filter((r) => r.path === "/api/library").length, 0, "Must not auto-refresh while item selected");
    assert.ok(await page.locator("#today-selection-bar").isVisible(), "Selection bar stays intact");

    await page.click("#delete-selected-btn");
    await page.waitForSelector("#delete-confirm-dialog");
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(150);
    assert.equal(serverState.requests.filter((r) => r.path === "/api/library").length, 0, "Must not auto-refresh while delete dialog open");
    assert.ok(await page.locator("#delete-confirm-dialog").isVisible(), "Delete dialog stays open");
    await page.click("#confirm-delete-cancel");
    await page.click("#clear-selection-btn");

    // In-flight PATCH read state guard
    const patchGate = createDeferred();
    serverState.holdPatch = patchGate;
    await page.click('[data-action="toggle-read"]');
    serverState.requests.length = 0;
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(150);
    assert.equal(serverState.requests.filter((r) => r.path === "/api/library").length, 0, "Must not auto-refresh while PATCH read in-flight");
    patchGate.resolve();
    await page.waitForFunction(() => !document.body.textContent.includes("更新中…"));

    // Silent refresh in-flight when user selects an item -> late response must NOT reset selection
    const slowRefresh = createDeferred();
    serverState.holdEndpoint = { path: "/api/library", deferred: slowRefresh };
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(50);
    await page.click('[data-action="select"]');
    await page.waitForSelector("#today-selection-bar");
    slowRefresh.resolve();
    await page.waitForTimeout(150);
    assert.ok(await page.locator("#today-selection-bar").isVisible(), "In-flight silent refresh must not clobber active selection");
    await page.click("#clear-selection-btn");

    // 6. Stale in-flight /api/library response must NOT overwrite switched scope ("今日推荐" 3 items)
    await page.click('[data-filter="all"]');
    const staleLib = createDeferred();
    serverState.holdEndpoint = { path: "/api/library", deferred: staleLib };
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(50);
    await page.click('[data-scope="today"]');
    await page.waitForFunction(() => document.querySelector(".today-title")?.textContent === "今日推荐");
    assert.equal(await page.locator(".today-item").count(), 3, "Today scope renders 3 recommendations");
    staleLib.resolve();
    await page.waitForTimeout(150);
    assert.equal(await page.textContent(".today-title"), "今日推荐", "Stale library response must not overwrite today scope");
    assert.equal(await page.locator(".today-item").count(), 3, "Today scope still has 3 items");

    // 7. Resume refresh on "今日推荐" requests /api/today (not /api/library) and updates 3 items
    serverState.todayArticles[0].title = "今日推荐已同步 #101";
    serverState.requests.length = 0;
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForFunction(() => document.body.textContent.includes("今日推荐已同步 #101"));
    assert.equal(serverState.requests.filter((r) => r.path === "/api/today").length, 1);
    assert.equal(serverState.requests.filter((r) => r.path === "/api/library").length, 0);

    // 8. Failure on resume keeps old list readable; manual refresh recovers
    serverState.failNextEndpoint = { path: "/api/today", status: 500 };
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForFunction(() => !document.getElementById("banner").hidden);
    assert.equal(await page.locator(".today-item").count(), 3, "Old list stays readable on refresh failure");
    assert.ok((await page.textContent("#banner")).includes("自动刷新失败"), "Non-blocking error banner shown");

    serverState.todayArticles[1].title = "手动刷新更新 #102";
    await page.click("#refresh-today-btn");
    await page.waitForFunction(() => document.body.textContent.includes("手动刷新更新 #102"));
    assert.equal(await page.locator("#banner").isHidden(), true, "Manual refresh clears error banner");

    // 9. Video playback & reading view NOT interrupted by resume OR future SW shell-updated
    await page.click(".today-link");
    await page.waitForSelector("#source-video");
    await page.evaluate(async () => {
      const video = document.getElementById("source-video");
      window.__vidRef = video;
      if (video.readyState < 1) {
        await new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true }));
      }
      video.currentTime = 1.2;
      await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
    });
    serverState.requests.length = 0;
    await setVisibilityAndResume(page, ["visibilitychange", "pageshow", "focus"]);
    await page.waitForTimeout(200);
    const videoCheck = await page.evaluate(() => {
      const video = document.getElementById("source-video");
      return {
        sameNode: video === window.__vidRef,
        currentTime: video ? video.currentTime : -1,
      };
    });
    assert.equal(serverState.requests.length, 0, "Resume in article view must not fetch list or reload article");
    assert.equal(videoCheck.sameNode, true, "Video DOM element must not be remounted");
    assert.ok(videoCheck.currentTime >= 1.0, `Video currentTime preserved (got ${videoCheck.currentTime})`);

    // Simulate future SW v4 shell-updated message while reading article -> must NOT reload article
    await page.evaluate(() => {
      navigator.serviceWorker.dispatchEvent(
        new MessageEvent("message", { data: { type: "shell-updated", version: "4" } }),
      );
    });
    await page.waitForTimeout(150);
    const stillSameVideo = await page.evaluate(() => document.getElementById("source-video") === window.__vidRef);
    assert.equal(stillSameVideo, true, "Future SW shell-updated must not force-reload active article/video");

    // Return to list (triggers deferred safe reload cleanly)
    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), page.click(".back-btn")]);
    await page.waitForSelector(".scope-switch");

    // 10. Logout while silent refresh is in-flight -> late response must NOT restore list
    const staleLogoutLib = createDeferred();
    serverState.holdEndpoint = { path: "/api/library", deferred: staleLogoutLib };
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForTimeout(50);
    await page.click("#logout-btn");
    await page.waitForSelector("#password-input");
    staleLogoutLib.resolve();
    await page.waitForTimeout(150);
    assert.ok(await page.locator("#password-input").isVisible(), "Stale response must not override logout");

    // 11. Auth 401 on resume transitions cleanly to login
    await page.fill("#password-input", "test-pass");
    await page.click('button[type="submit"]');
    await page.waitForSelector(".scope-switch");
    serverState.authenticated = false;
    await setVisibilityAndResume(page, ["visibilitychange"]);
    await page.waitForSelector("#password-input");

    console.log("ALL 390px MOBILE BROWSER E2E CHECKS PASSED (11/11)");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
