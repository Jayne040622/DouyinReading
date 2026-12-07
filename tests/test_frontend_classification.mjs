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
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
};

const LONG_ZH_CAT = "人工智能与大模型工程实践深度复盘长分类名称测试刚好四十个字零一二三四五六七"; // 38 chars <= 40
const LONG_ZH_TAG = "端侧推理量化加速与内存带宽优化实战经验总结长标签名三十字"; // 29 chars <= 32
const XSS_TEXT = '<img src=x onerror="window.__xss=1">';

function makeFixtureMp4() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-reading-cls-e2e-"));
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
      "color=c=0x1b5e4b:s=160x90:r=15",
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

function makeArticle(index, { read = false, category = undefined, tags = undefined, title = null, legacy = false } = {}) {
  const id = `880000000000000${String(index).padStart(4, "0")}`;
  const obj = {
    id,
    title: title || `收藏文章 #${index}`,
    summary: `这是第 ${index} 篇测试摘要，用于验证列表排版与筛选组合。`,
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
  if (!legacy) {
    obj.category = category === undefined ? null : category;
    obj.tags = tags === undefined ? [] : tags;
  }
  return obj;
}

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function normalizeServerClassification(body) {
  if (!body || typeof body !== "object" || !("category" in body) || !("tags" in body)) {
    return { status: 422, detail: "missing_required_fields" };
  }
  if (body.category !== null && typeof body.category !== "string") {
    return { status: 422, detail: "invalid_category" };
  }
  if (!Array.isArray(body.tags)) {
    return { status: 422, detail: "invalid_tags" };
  }
  const cat = typeof body.category === "string" ? body.category.trim() || null : null;
  if (cat && Array.from(cat).length > 40) {
    return { status: 422, detail: "category_too_long" };
  }
  const seen = new Set();
  const tags = [];
  for (const raw of body.tags) {
    if (typeof raw !== "string") return { status: 422, detail: "invalid_tag_item" };
    const t = raw.trim();
    if (!t) continue;
    if (Array.from(t).length > 32) return { status: 422, detail: "tag_too_long" };
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(t);
  }
  if (tags.length > 12) {
    return { status: 422, detail: "too_many_tags" };
  }
  return { status: 200, category: cat, tags };
}

async function startFixtureServer(mp4Path) {
  const mp4Bytes = fs.readFileSync(mp4Path);

  // Build 34 rich fixture articles:
  // - #1..#24: category "产品设计", 20 unread + 4 read; first 6 also have tag "交互"
  // - #25: long Chinese category + long Chinese tag + 12 tags total (unread)
  // - #26: XSS plain-text check in category & tag (unread)
  // - #27..#30: uncategorized (null), 3 unread + 1 read, #27 has tag "AI"
  // - #31..#34: legacy response omitting category & tags fields entirely (unread)
  const libraryArticles = [];
  for (let i = 1; i <= 24; i += 1) {
    libraryArticles.push(
      makeArticle(i, {
        read: i > 20,
        category: "产品设计",
        tags: i <= 6 ? ["交互", "复盘"] : ["复盘"],
      }),
    );
  }
  libraryArticles.push(
    makeArticle(25, {
      read: false,
      category: LONG_ZH_CAT,
      tags: [
        LONG_ZH_TAG,
        "AI",
        "工具",
        "效率",
        "标签5",
        "标签6",
        "标签7",
        "标签8",
        "标签9",
        "标签10",
        "标签11",
        "标签12",
      ],
      title: "长中文分类与十二个标签压力测试文章标题验证换行和截断表现",
    }),
  );
  libraryArticles.push(
    makeArticle(26, {
      read: false,
      category: XSS_TEXT,
      tags: [XSS_TEXT],
      title: "纯文本安全展示测试",
    }),
  );
  for (let i = 27; i <= 30; i += 1) {
    libraryArticles.push(
      makeArticle(i, {
        read: i === 30,
        category: null,
        tags: i === 27 ? ["AI"] : [],
        title: `未分类文章 #${i}`,
      }),
    );
  }
  for (let i = 31; i <= 34; i += 1) {
    libraryArticles.push(
      makeArticle(i, {
        read: false,
        legacy: true,
        title: `旧版响应兼容文章 #${i}`,
      }),
    );
  }

  const serverState = {
    authenticated: false,
    libraryArticles,
    todayArticles: [libraryArticles[0], libraryArticles[24], libraryArticles[26]],
    patchCalls: [],
    holdClassificationPatch: null, // deferred
    failNextClassificationStatus: null, // number | null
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
      if (pathname === "/api/library" && req.method === "GET") {
        sendJson(res, 200, { date: "2026-12-06", articles: serverState.libraryArticles });
        return;
      }
      if (pathname === "/api/today" && req.method === "GET") {
        sendJson(res, 200, { date: "2026-12-06", articles: serverState.todayArticles });
        return;
      }

      const clsMatch = /^\/api\/articles\/([0-9]+)\/classification$/.exec(pathname);
      if (clsMatch && req.method === "PATCH") {
        let rawBody = "";
        for await (const chunk of req) rawBody += chunk;
        const parsed = JSON.parse(rawBody || "{}");
        serverState.patchCalls.push({ articleId: clsMatch[1], body: parsed });

        if (serverState.holdClassificationPatch) {
          const d = serverState.holdClassificationPatch;
          serverState.holdClassificationPatch = null;
          await d.promise;
        }
        if (serverState.failNextClassificationStatus) {
          const status = serverState.failNextClassificationStatus;
          serverState.failNextClassificationStatus = null;
          sendJson(res, status, { detail: status === 404 ? "not_found" : "server_error" });
          return;
        }

        const target = serverState.libraryArticles.find((a) => a.id === clsMatch[1]);
        if (!target) {
          sendJson(res, 404, { detail: "not_found" });
          return;
        }
        const checked = normalizeServerClassification(parsed);
        if (checked.status !== 200) {
          sendJson(res, checked.status, { detail: checked.detail });
          return;
        }
        target.category = checked.category;
        target.tags = checked.tags;
        sendJson(res, 200, { category: target.category, tags: target.tags });
        return;
      }

      const videoMatch = /^\/api\/articles\/([0-9]+)\/assets\/video\.mp4$/.exec(pathname);
      if (videoMatch && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Length": String(mp4Bytes.length),
          "Cache-Control": "no-store",
        });
        res.end(mp4Bytes);
        return;
      }

      const articleMatch = /^\/api\/articles\/([0-9]+)$/.exec(pathname);
      if (articleMatch && req.method === "GET") {
        const target = serverState.libraryArticles.find((a) => a.id === articleMatch[1]);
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
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    res.end(content);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}`, serverState };
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: horizontal overflow detected (${metrics.scrollWidth} > ${metrics.clientWidth})`,
  );
}

async function maybeScreenshot(page, name) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: false });
}

async function run() {
  const { dir: tmpDir, mp4 } = makeFixtureMp4();
  const { server, origin, serverState } = await startFixtureServer(mp4);
  const browser = await chromium.launch({ headless: true });

  try {
    // =========================================================================
    // PART A: 390px Mobile Browser Verification
    // =========================================================================
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    const page = await mobileContext.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err));

    // 1. Login & default "全部收藏" view
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#password-input");
    await page.fill("#password-input", "test-pass");
    await page.click('button[type="submit"]');
    await page.waitForSelector(".scope-switch");

    assert.equal(await page.textContent(".today-title"), "收藏阅读库");
    assert.equal(await page.locator(".today-item").count(), 20, "Default library paginates at 20");
    await assertNoHorizontalOverflow(page, "mobile default list");
    await maybeScreenshot(page, "01-mobile-list-default");

    // 2. Category filter + pagination after filtering + accurate read tab counts
    await page.selectOption("#category-filter-select", "产品设计");
    assert.ok(page.url().includes("category="), "Category filter synced to URL");
    assert.equal(await page.locator('[data-filter="all"] .filter-count').textContent(), "24");
    assert.equal(await page.locator('[data-filter="unread"] .filter-count').textContent(), "20");
    assert.equal(await page.locator('[data-filter="read"] .filter-count').textContent(), "4");
    assert.equal(await page.locator(".today-item").count(), 20, "Filtered 24 items paginate to 20 first");
    assert.ok((await page.textContent("#load-more-btn")).includes("剩余 4 篇"));
    await page.click("#load-more-btn");
    assert.equal(await page.locator(".today-item").count(), 24, "Load-more reveals remaining 4 filtered items");

    // 3. Combine read + category + tag filter, verify URL reload & back-from-detail persistence
    await page.click('[data-filter="unread"]');
    await page.selectOption("#tag-filter-select", "交互");
    assert.equal(await page.locator(".today-item").count(), 6, "6 unread articles in 产品设计 with #交互");
    assert.ok(page.url().includes("filter=unread"), "URL has filter=unread");
    assert.ok(page.url().includes("category="), "URL has category");
    assert.ok(page.url().includes("tag="), "URL has tag");
    await maybeScreenshot(page, "02-mobile-list-filtered");

    // Reload page -> filters preserved
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".today-item");
    assert.equal(await page.locator(".today-item").count(), 6, "Reload preserves combined 6 items");
    assert.equal(await page.locator("#category-filter-select").inputValue(), "产品设计");
    assert.equal(await page.locator("#tag-filter-select").inputValue(), "交互");
    assert.equal(await page.locator('[data-filter="unread"]').getAttribute("aria-pressed"), "true");

    // Enter article detail from filtered list, then return -> filters preserved!
    await page.click(".today-link");
    await page.waitForSelector("#edit-classification-btn");
    await page.click(".back-btn");
    await page.waitForSelector(".today-item");
    assert.equal(await page.locator(".today-item").count(), 6, "Back from detail preserves combined filter");
    assert.equal(await page.locator("#category-filter-select").inputValue(), "产品设计");
    assert.equal(await page.locator("#tag-filter-select").inputValue(), "交互");

    // 4. Uncategorized filter (includes null + legacy missing fields: #27..#34 = 8 articles, 7 unread, 1 read)
    await page.click("#clear-filters-btn");
    assert.equal(new URL(page.url()).search, "", "Clear filters resets URL");
    await page.selectOption("#category-filter-select", "__uncategorized__");
    assert.ok(page.url().includes("uncategorized=1"), "Uncategorized synced to URL");
    assert.equal(await page.locator(".today-item").count(), 8, "Uncategorized includes null and legacy missing fields");
    assert.equal(await page.locator('[data-filter="unread"] .filter-count').textContent(), "7");
    assert.equal(await page.locator('[data-filter="read"] .filter-count').textContent(), "1");

    // Empty combination: uncategorized + read + tag "AI" -> 0 results, accurate empty state + clear
    await page.click('[data-filter="read"]');
    await page.selectOption("#tag-filter-select", "AI");
    assert.equal(await page.textContent(".state-title"), "当前筛选条件下暂无文章");
    await page.click("#empty-clear-filters-btn");
    assert.equal(await page.locator(".today-item").count(), 20, "Empty state clear restores full library");

    // 5. Long Chinese names + 12 tags truncation in list + XSS plain-text check
    await page.selectOption("#category-filter-select", LONG_ZH_CAT);
    assert.equal(await page.locator(".today-item").count(), 1);
    assert.equal(await page.locator(".today-item .tag-badge").count(), 4, "List caps visible tags to 4");
    assert.equal(await page.locator(".today-item .tag-more").textContent(), "+8", "Shows +8 overflow count");
    await assertNoHorizontalOverflow(page, "mobile long Chinese category & 12 tags list");

    // Open long Chinese / 12-tag article detail -> shows all 12 tags without overflow
    await page.click(".today-link");
    await page.waitForSelector("#article-taxonomy-values");
    assert.equal(await page.locator("#article-taxonomy-values .tag-badge").count(), 12, "Detail shows all 12 tags");
    await assertNoHorizontalOverflow(page, "mobile long Chinese & 12 tags detail");

    // XSS plain-text verification
    await page.click(".back-btn");
    await page.waitForSelector("#clear-filters-btn");
    await page.click("#clear-filters-btn");
    await page.selectOption("#category-filter-select", XSS_TEXT);
    assert.equal(await page.locator(".today-item").count(), 1);
    const xssTriggered = await page.evaluate(() => Boolean(window.__xss));
    assert.equal(xssTriggered, false, "XSS payload must not execute");
    assert.equal(await page.locator(".today-item .cat-badge").textContent(), XSS_TEXT);
    await page.click("#clear-filters-btn");

    // 6. Detail view editing: touch reuse + keyboard input + dedupe + validation + in-flight vs success
    const targetId = serverState.libraryArticles[27].id; // #28 uncategorized, no tags
    await page.goto(`${origin}/?article=${targetId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#edit-classification-btn");
    assert.equal(await page.textContent("#article-taxonomy-values"), "未分类");

    // Seek video to 1.2s before opening editor to verify editing & SW/resume don't interrupt video
    await page.evaluate(async () => {
      const video = document.getElementById("source-video");
      window.__vidRef = video;
      if (video.readyState < 1) {
        await new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true }));
      }
      video.currentTime = 1.2;
      await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
    });

    await page.click("#edit-classification-btn");
    await page.waitForSelector("#classification-category-input");
    await page.waitForSelector('[data-category-suggestion="产品设计"]');
    await maybeScreenshot(page, "03-mobile-detail-editor");

    // Validation: >40 chars category blocked client-side
    await page.fill("#classification-category-input", "超".repeat(41));
    await page.click("#classification-save-btn");
    assert.ok((await page.textContent("#classification-error")).includes("40"));
    assert.equal(serverState.patchCalls.length, 0, "Invalid category must not send PATCH");

    // Reuse existing category chip + add tags via keyboard (including case-insensitive duplicate & whitespace)
    await page.click('[data-category-suggestion="产品设计"]');
    assert.equal(await page.locator("#classification-category-input").inputValue(), "产品设计");
    await page.fill("#classification-tag-input", "  DeepLearning  ");
    await page.press("#classification-tag-input", "Enter");
    await page.fill("#classification-tag-input", "deeplearning");
    await page.press("#classification-tag-input", "Enter");
    await page.click('[data-tag-suggestion="AI"]');
    assert.equal(await page.locator("#classification-draft-tags .draft-tag-chip").count(), 2, "Case-insensitive dedupe keeps first spelling");
    assert.ok((await page.textContent("#classification-draft-tags")).includes("#DeepLearning"));

    // Simulate resume + future SW shell-updated while editing unsaved draft -> must NOT interrupt video or draft
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      navigator.serviceWorker?.dispatchEvent(
        new MessageEvent("message", { data: { type: "shell-updated", version: "4" } }),
      );
    });
    await page.waitForTimeout(120);
    assert.equal(await page.locator("#classification-category-input").inputValue(), "产品设计", "Draft preserved on resume/SW message");
    const vidOk = await page.evaluate(() => {
      const v = document.getElementById("source-video");
      return v === window.__vidRef && v.currentTime >= 1.0;
    });
    assert.equal(vidOk, true, "Video not interrupted during classification editing");

    // 7. Save failure (500) preserves existing committed values AND user draft
    serverState.failNextClassificationStatus = 500;
    await page.click("#classification-save-btn");
    await page.waitForSelector("#classification-error:not([hidden])");
    assert.ok((await page.textContent("#classification-error")).includes("草稿已保留"));
    assert.equal(await page.textContent("#article-taxonomy-values"), "未分类", "Committed value unchanged on failure");
    assert.equal(await page.locator("#classification-category-input").inputValue(), "产品设计", "Draft category preserved on failure");
    assert.equal(await page.locator("#classification-draft-tags .draft-tag-chip").count(), 2, "Draft tags preserved on failure");

    // 8. In-flight state vs save success (PATCH sends both category & tags)
    const patchGate = createDeferred();
    serverState.holdClassificationPatch = patchGate;
    serverState.patchCalls.length = 0;
    await page.click("#classification-save-btn");
    await page.waitForFunction(() => document.getElementById("classification-save-btn")?.textContent === "保存中…");
    assert.equal(await page.locator("#classification-save-btn").isDisabled(), true);
    assert.equal(await page.textContent("#classification-status"), "正在保存…");
    patchGate.resolve();

    await page.waitForFunction(() => document.getElementById("classification-editor")?.hidden === true);
    assert.equal(serverState.patchCalls.length, 1);
    assert.deepEqual(serverState.patchCalls[0].body, {
      category: "产品设计",
      tags: ["DeepLearning", "AI"],
    });
    assert.ok((await page.textContent("#article-taxonomy-values")).includes("产品设计"));
    assert.ok((await page.textContent("#article-taxonomy-values")).includes("#DeepLearning"));
    assert.ok((await page.textContent("#article-taxonomy-values")).includes("#AI"));
    assert.equal(await page.textContent("#classification-saved-status"), "已保存");
    await maybeScreenshot(page, "04-mobile-detail-saved");

    // 9. Clear category & clear tags -> sends { category: null, tags: [] }
    await page.click("#edit-classification-btn");
    await page.click("#classification-clear-category-btn");
    await page.click("#classification-clear-tags-btn");
    serverState.patchCalls.length = 0;
    await page.click("#classification-save-btn");
    await page.waitForFunction(() => document.getElementById("classification-editor")?.hidden === true);
    assert.deepEqual(serverState.patchCalls[0].body, { category: null, tags: [] });
    assert.ok((await page.textContent("#article-taxonomy-values")).includes("未分类"));

    // 10. 404 on save preserves draft & shows removed error
    await page.click("#edit-classification-btn");
    await page.fill("#classification-category-input", "新分类");
    serverState.failNextClassificationStatus = 404;
    await page.click("#classification-save-btn");
    await page.waitForSelector("#classification-error:not([hidden])");
    assert.ok((await page.textContent("#classification-error")).includes("未找到这篇文章"));
    assert.equal(await page.locator("#classification-category-input").inputValue(), "新分类");

    // 11. 401 auth protection on PATCH transitions cleanly to login
    serverState.authenticated = false;
    await page.click("#classification-save-btn");
    await page.waitForSelector("#password-input");
    assert.equal(pageErrors.length, 0, `Mobile pageerrors: ${pageErrors.map((e) => e.message).join("; ")}`);

    // =========================================================================
    // PART B: Desktop (1280×860) Verification
    // =========================================================================
    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      deviceScaleFactor: 2,
    });
    const dPage = await desktopContext.newPage();
    const dErrors = [];
    dPage.on("pageerror", (err) => dErrors.push(err));

    await dPage.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await dPage.waitForSelector("#password-input");
    await dPage.fill("#password-input", "test-pass");
    await dPage.click('button[type="submit"]');
    await dPage.waitForSelector(".scope-switch");
    await assertNoHorizontalOverflow(dPage, "desktop default list");
    await maybeScreenshot(dPage, "05-desktop-list");

    // Open long Chinese / 12-tag article on desktop & open editor
    await dPage.selectOption("#category-filter-select", LONG_ZH_CAT);
    await dPage.click(".today-link");
    await dPage.waitForSelector("#edit-classification-btn");
    await dPage.click("#edit-classification-btn");
    await dPage.waitForSelector("#classification-category-input");
    await assertNoHorizontalOverflow(dPage, "desktop detail with open editor");
    await maybeScreenshot(dPage, "06-desktop-detail-editor");

    // Escape closes editor cleanly on desktop keyboard
    await dPage.keyboard.press("Escape");
    await dPage.waitForFunction(() => document.getElementById("classification-editor")?.hidden === true);
    assert.equal(dErrors.length, 0, `Desktop pageerrors: ${dErrors.map((e) => e.message).join("; ")}`);

    console.log("ALL CLASSIFICATION & TAGS BROWSER E2E CHECKS PASSED (390px + 1280px)");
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
