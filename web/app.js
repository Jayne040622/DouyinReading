const ARTICLE_ID_RE = /^[0-9]{10,25}$/;
const SVG_NS = "http://www.w3.org/2000/svg";
const LIST_PAGE_SIZE = 20;
const SHELL_VERSION = "3";
const RESUME_REFRESH_DEDUPE_MS = 1000;
const UNCATEGORIZED_FILTER = "__uncategorized__";
const MAX_CATEGORY_LENGTH = 40;
const MAX_TAG_LENGTH = 32;
const MAX_TAGS_COUNT = 12;
const LIST_VISIBLE_TAGS_LIMIT = 4;

let sessionSeq = 0;
let listRequestSeq = 0;
let activeListRequestSeq = 0;
let lastListFetchAt = 0;
let lastResumeTriggerAt = 0;
let hasRefreshErrorBanner = false;
let pendingShellReload = false;
let shellReloadTriggered = false;
let closeActiveClassificationEditor = null;

const state = {
  authenticated: false,
  view: "loading", // "loading" | "login" | "today" | "article"
  pendingArticleId: null,
  pendingTimeSeconds: null,
  listScope: "library", // "library" | "today"
  today: null,
  todayError: null,
  todayFilter: "all", // "all" | "unread" | "read"
  categoryFilter: "", // "" | UNCATEGORIZED_FILTER | category name
  tagFilter: "", // "" | tag name
  knownCategories: [],
  knownTags: [],
  knownLibraryLoaded: false,
  classificationEditorOpen: false,
  classificationDirty: false,
  classificationSaving: false,
  visibleCount: LIST_PAGE_SIZE,
  selectedArticleId: null,
  confirmDeleteId: null,
  deletingArticleId: null,
  busyReadIds: new Set(),
  article: null,
  articleError: null,
  push: {
    status: "checking", // checking | unsupported | ios_install | unavailable | denied | ready | subscribed | busy
    registration: null,
    applicationServerKey: null,
    subscription: null,
  },
};

const topbarEl = document.getElementById("topbar");
const bannerEl = document.getElementById("banner");
const mainEl = document.getElementById("main");
const srStatusEl = document.getElementById("sr-status");

function announce(text) {
  srStatusEl.textContent = "";
  if (text) {
    requestAnimationFrame(() => {
      srStatusEl.textContent = text;
    });
  }
}

function showBanner(text, isError = false) {
  if (!text) {
    bannerEl.hidden = true;
    bannerEl.textContent = "";
    bannerEl.classList.remove("is-error");
    return;
  }
  bannerEl.textContent = text;
  bannerEl.classList.toggle("is-error", isError);
  bannerEl.hidden = false;
}

function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "className") {
        node.className = value;
      } else if (key === "dataset") {
        for (const [dk, dv] of Object.entries(value)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function svgEl(tag, attrs = null, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value !== null && value !== undefined) node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

// Reicon-style 18px glyph (1.5px stroke) centered inside 24x24 transparent box
function iconSvg(name, extraClass = "") {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: "24",
    height: "24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    class: extraClass ? `icon ${extraClass}` : "icon",
  });

  const paths = {
    back: ["M15 6l-6 6 6 6"],
    chevron: ["M9 6l6 6-6 6"],
    bell: [
      "M12 4.5a4.5 4.5 0 0 0-4.5 4.5v3.2c0 .7-.25 1.38-.7 1.92L5.5 15.75h13l-1.3-1.63a3 3 0 0 1-.7-1.92V9A4.5 4.5 0 0 0 12 4.5Z",
      "M10 18.25a2.1 2.1 0 0 0 4 0",
    ],
    check: ["M5.5 12.5l4.2 4.2L18.5 7.5"],
    download: ["M12 5v10", "M8 11.5l4 4 4-4", "M5.5 18.5h13"],
    link: [
      "M9.5 14.5l5-5",
      "M11 7.5l1.5-1.5a3.5 3.5 0 0 1 5 5L16 12.5",
      "M13 16.5L11.5 18a3.5 3.5 0 0 1-5-5L8 11.5",
    ],
    trash: [
      "M4.75 7h14.5",
      "M9.5 7V5.25A1.25 1.25 0 0 1 10.75 4h2.5a1.25 1.25 0 0 1 1.25 1.25V7",
      "M6.75 7l.75 11.25A1.5 1.5 0 0 0 9 19.75h6a1.5 1.5 0 0 0 1.5-1.5L17.25 7",
      "M10 10.75v5",
      "M14 10.75v5",
    ],
    refresh: [
      "M19 12a7 7 0 1 1-2.05-4.95",
      "M19 5v4h-4",
    ],
  };

  for (const d of paths[name] || []) {
    svg.append(svgEl("path", { d }));
  }
  return svg;
}

function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function safeExternalUrl(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim(), window.location.origin);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function charLen(value) {
  return Array.from(String(value || "")).length;
}

function normalizeCategoryValue(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function normalizeTagsValue(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function getArticleCategory(item) {
  return normalizeCategoryValue(item && item.category);
}

function getArticleTags(item) {
  return normalizeTagsValue(item && item.tags);
}

function validateClassificationDraft(rawCategory, rawTags) {
  const category = normalizeCategoryValue(rawCategory);
  if (category && charLen(category) > MAX_CATEGORY_LENGTH) {
    return { error: `分类最多 ${MAX_CATEGORY_LENGTH} 个字符。`, category: null, tags: [] };
  }
  const tags = normalizeTagsValue(rawTags);
  for (const tag of tags) {
    if (charLen(tag) > MAX_TAG_LENGTH) {
      return { error: `单个标签最多 ${MAX_TAG_LENGTH} 个字符。`, category: null, tags: [] };
    }
  }
  if (tags.length > MAX_TAGS_COUNT) {
    return { error: `最多只能添加 ${MAX_TAGS_COUNT} 个标签。`, category: null, tags: [] };
  }
  return { error: null, category, tags };
}

function mergeKnownTaxonomy(articles) {
  const catCounts = new Map();
  const catLabel = new Map();
  const tagCounts = new Map();
  const tagLabel = new Map();

  for (const existing of state.knownCategories) {
    const key = existing.toLowerCase();
    if (!catLabel.has(key)) {
      catLabel.set(key, existing);
      catCounts.set(key, 0);
    }
  }
  for (const existing of state.knownTags) {
    const key = existing.toLowerCase();
    if (!tagLabel.has(key)) {
      tagLabel.set(key, existing);
      tagCounts.set(key, 0);
    }
  }

  for (const item of articles) {
    if (!item || typeof item !== "object") continue;
    const cat = getArticleCategory(item);
    if (cat) {
      const key = cat.toLowerCase();
      if (!catLabel.has(key)) catLabel.set(key, cat);
      catCounts.set(key, (catCounts.get(key) || 0) + 1);
    }
    for (const tag of getArticleTags(item)) {
      const key = tag.toLowerCase();
      if (!tagLabel.has(key)) tagLabel.set(key, tag);
      tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
    }
  }

  const sortByCountThenName = (labelMap, countMap) =>
    [...labelMap.entries()]
      .sort((a, b) => {
        const diff = (countMap.get(b[0]) || 0) - (countMap.get(a[0]) || 0);
        return diff !== 0 ? diff : a[1].localeCompare(b[1], "zh-CN");
      })
      .map(([, label]) => label);

  state.knownCategories = sortByCountThenName(catLabel, catCounts);
  state.knownTags = sortByCountThenName(tagLabel, tagCounts);
}

function normalizeFilter(value) {
  return value === "unread" || value === "read" ? value : "all";
}

function normalizeScope(value) {
  return value === "today" ? "today" : "library";
}

function listUrl(
  scope = state.listScope,
  filter = state.todayFilter,
  categoryFilter = state.categoryFilter,
  tagFilter = state.tagFilter,
) {
  const params = new URLSearchParams();
  const normalizedScope = normalizeScope(scope);
  const normalizedFilter = normalizeFilter(filter);
  if (normalizedScope === "today") {
    params.set("view", "today");
  }
  if (normalizedFilter !== "all") {
    params.set("filter", normalizedFilter);
  }
  if (categoryFilter === UNCATEGORIZED_FILTER) {
    params.set("uncategorized", "1");
  } else if (typeof categoryFilter === "string" && categoryFilter.trim()) {
    params.set("category", categoryFilter.trim());
  }
  if (typeof tagFilter === "string" && tagFilter.trim()) {
    params.set("tag", tagFilter.trim());
  }
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

function parseLocationParams(search = window.location.search) {
  const params = new URLSearchParams(search);
  const id = params.get("article");
  const articleId = id && ARTICLE_ID_RE.test(id) ? id : null;
  const rawT = params.get("t");
  let timeSeconds = null;
  if (rawT !== null && rawT.trim() !== "") {
    const num = Number(rawT);
    if (Number.isFinite(num) && num >= 0) {
      timeSeconds = num;
    }
  }
  const filter = normalizeFilter(params.get("filter"));
  const scope = normalizeScope(params.get("view"));
  const isUncategorized = params.get("uncategorized") === "1";
  const rawCategory = normalizeCategoryValue(params.get("category"));
  const categoryFilter = isUncategorized ? UNCATEGORIZED_FILTER : rawCategory || "";
  const tagFilter = normalizeCategoryValue(params.get("tag")) || "";
  return { articleId, timeSeconds, filter, scope, categoryFilter, tagFilter };
}

function articleUrl(articleId, timeSeconds = null) {
  const params = new URLSearchParams();
  params.set("article", articleId);
  if (typeof timeSeconds === "number" && Number.isFinite(timeSeconds) && timeSeconds >= 0) {
    params.set("t", String(Math.floor(timeSeconds)));
  }
  return `/?${params.toString()}`;
}

function decodeBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function isIosNonStandalone() {
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  return isIos && !standalone;
}

// --- Safe API layer ---

class ApiError extends Error {
  constructor(status, detail) {
    super(detail || `http_${status}`);
    this.status = status;
    this.detail = detail || `http_${status}`;
  }
}

async function apiRequest(path, { method = "GET", body = undefined } = {}) {
  const headers = {};
  const init = {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers,
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body === undefined ? {} : body);
  }
  const response = await fetch(path, init);
  if (response.status === 204) return null;
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw new ApiError(response.status, data && typeof data.detail === "string" ? data.detail : `http_${response.status}`);
  }
  return data;
}

function resetPrivateState() {
  sessionSeq += 1;
  listRequestSeq += 1;
  activeListRequestSeq = 0;
  lastListFetchAt = 0;
  lastResumeTriggerAt = 0;
  hasRefreshErrorBanner = false;
  closeActiveClassificationEditor = null;
  state.authenticated = false;
  state.today = null;
  state.todayError = null;
  state.knownCategories = [];
  state.knownTags = [];
  state.knownLibraryLoaded = false;
  state.classificationEditorOpen = false;
  state.classificationDirty = false;
  state.classificationSaving = false;
  state.visibleCount = LIST_PAGE_SIZE;
  state.selectedArticleId = null;
  state.confirmDeleteId = null;
  state.deletingArticleId = null;
  state.busyReadIds.clear();
  state.article = null;
  state.articleError = null;
  state.push.applicationServerKey = null;
  state.push.subscription = null;
}

function handleUnauthorized() {
  const { articleId, timeSeconds, filter, scope, categoryFilter, tagFilter } = parseLocationParams();
  resetPrivateState();
  state.listScope = scope;
  state.todayFilter = filter;
  state.categoryFilter = categoryFilter;
  state.tagFilter = tagFilter;
  state.pendingArticleId = articleId;
  state.pendingTimeSeconds = timeSeconds;
  state.view = "login";
  showBanner("");
  render();
}

// --- Safe Markdown renderer (DOM nodes only, raw HTML rendered as plain text) ---

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((?:[^()\n]|\([^()\n]*\))+\))/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      parent.append(el("code", null, token.slice(1, -1)));
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parent.append(el("strong", null, token.slice(2, -2)));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parent.append(el("em", null, token.slice(1, -1)));
    } else if (token.startsWith("[")) {
      const sep = token.indexOf("](");
      const label = token.slice(1, sep);
      const rawUrl = token.slice(sep + 2, -1);
      const href = safeExternalUrl(rawUrl);
      if (href) {
        parent.append(el("a", { href, target: "_blank", rel: "noopener noreferrer" }, label));
      } else {
        parent.append(document.createTextNode(label));
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderMarkdown(markdown) {
  const container = el("div", { className: "prose" });
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (/^```/.test(line.trim())) {
      i += 1;
      const codeLines = [];
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      container.append(el("pre", null, el("code", null, codeLines.join("\n"))));
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      container.append(el("hr"));
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 1, 4);
      const heading = el(`h${level}`);
      appendInlineMarkdown(heading, headingMatch[2].trim());
      container.append(heading);
      i += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const bq = el("blockquote");
      const p = el("p");
      appendInlineMarkdown(p, quoteLines.join(" "));
      bq.append(p);
      container.append(bq);
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const ul = el("ul");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, "").trim());
        ul.append(li);
        i += 1;
      }
      container.append(ul);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el("ol");
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, "").trim());
        ol.append(li);
        i += 1;
      }
      container.append(ol);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    const p = el("p");
    appendInlineMarkdown(p, paraLines.join(" "));
    container.append(p);
  }

  return container;
}

// --- Web Push setup (prefetch key & SW registration before click for WebKit iOS) ---

async function preparePush() {
  if (!("serviceWorker" in navigator)) {
    state.push.status = "unsupported";
    renderTopbar();
    return;
  }

  try {
    await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
    state.push.registration = await navigator.serviceWorker.ready;
  } catch {
    state.push.status = "unsupported";
    renderTopbar();
    return;
  }

  if (isIosNonStandalone() && !("PushManager" in window)) {
    state.push.status = "ios_install";
    renderTopbar();
    return;
  }

  if (!("PushManager" in window) || !("Notification" in window)) {
    state.push.status = "unsupported";
    renderTopbar();
    return;
  }

  if (Notification.permission === "denied") {
    state.push.status = "denied";
    renderTopbar();
    return;
  }

  try {
    const [keyResult, existingSub] = await Promise.all([
      apiRequest("/api/push/key"),
      state.push.registration.pushManager.getSubscription(),
    ]);
    state.push.applicationServerKey = decodeBase64Url(keyResult.public_key);
    state.push.subscription = existingSub;
    state.push.status = existingSub ? "subscribed" : "ready";
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    state.push.status = "unavailable";
  }
  renderTopbar();
}

async function handlePushToggle() {
  const push = state.push;
  if (push.status === "busy") return;

  if (push.status === "ios_install") {
    showBanner("请先在 Safari 分享菜单中将本站添加到主屏幕，再开启提醒。");
    return;
  }
  if (push.status === "denied") {
    showBanner("通知权限已关闭，请在系统设置中重新允许。", true);
    return;
  }
  if (push.status === "unavailable") {
    showBanner("服务端暂未开启推送配置。", true);
    return;
  }
  if (push.status === "unsupported" || !push.registration) {
    showBanner("当前浏览器不支持推送提醒。", true);
    return;
  }

  if (push.status === "subscribed" && push.subscription) {
    push.status = "busy";
    renderTopbar();
    showBanner("");
    try {
      const endpoint = push.subscription.endpoint;
      await apiRequest("/api/push/subscriptions", {
        method: "DELETE",
        body: { endpoint },
      });
      await push.subscription.unsubscribe();
      push.subscription = null;
      push.status = "ready";
      showBanner("已关闭每日提醒。");
      announce("已关闭每日提醒");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleUnauthorized();
        return;
      }
      push.status = "subscribed";
      showBanner("关闭提醒失败，请重试。", true);
    }
    renderTopbar();
    return;
  }

  if (!push.applicationServerKey) {
    showBanner("推送公钥尚未就绪，请刷新后重试。", true);
    return;
  }

  // Call pushManager.subscribe directly from the user click gesture for WebKit iOS.
  const subscribePromise = push.registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: push.applicationServerKey,
  });

  push.status = "busy";
  renderTopbar();
  showBanner("");

  try {
    const subscription = await subscribePromise;
    const json = subscription.toJSON();
    await apiRequest("/api/push/subscriptions", {
      method: "POST",
      body: {
        endpoint: json.endpoint,
        keys: {
          p256dh: json.keys && json.keys.p256dh,
          auth: json.keys && json.keys.auth,
        },
      },
    });
    push.subscription = subscription;
    push.status = "subscribed";
    showBanner("已开启每日提醒。");
    announce("已开启每日提醒");
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      push.status = "denied";
      showBanner("通知权限被拒绝。", true);
    } else {
      push.status = "ready";
      showBanner("开启提醒失败，请确认使用受支持的推送服务后重试。", true);
    }
  }
  renderTopbar();
}

// --- Mindmap SVG builder (strictly from verified structured data, DOM/SVG nodes only) ---

function buildMindmapTree(article) {
  if (article.mindmap && typeof article.mindmap === "object" && article.mindmap.label && Array.isArray(article.mindmap.children)) {
    return article.mindmap;
  }
  const isReviewed = article.status === "reviewed";
  const sections = Array.isArray(article.sections) ? article.sections : [];
  if (!isReviewed || sections.length < 2) return null;

  const claims = Array.isArray(article.claims) ? article.claims : [];
  const branches = sections.map((sec) => ({
    label: sec.title,
    children: sec.text
      ? [
          {
            label: sec.text.length > 26 ? `${sec.text.slice(0, 26)}…` : sec.text,
            children: [],
          },
        ]
      : [],
  }));
  if (claims.length > 0) {
    branches.push({
      label: "核心观点",
      children: claims.slice(0, 4).map((c) => ({
        label: c.text.length > 26 ? `${c.text.slice(0, 26)}…` : c.text,
        children: [],
      })),
    });
  }
  return {
    label: article.title,
    children: branches,
  };
}

function renderMindmapSection(tree) {
  const branches = Array.isArray(tree.children) ? tree.children : [];
  const rowHeight = 46;
  const leafGap = 10;
  const branchGap = 18;
  const boxW = 190;
  const boxH = 38;
  const xRoot = 16;
  const xBranch = 248;
  const xLeaf = 480;

  let cursorY = 16;
  const branchLayouts = branches.map((branch) => {
    const leaves = Array.isArray(branch.children) ? branch.children : [];
    const startY = cursorY;
    const leafLayouts = leaves.map((leaf) => {
      const y = cursorY;
      cursorY += rowHeight + leafGap;
      return { label: String(leaf.label || ""), y, cy: y + boxH / 2 };
    });
    if (leafLayouts.length === 0) {
      const y = cursorY;
      cursorY += rowHeight;
      cursorY += branchGap;
      return { label: String(branch.label || ""), y, cy: y + boxH / 2, leaves: [] };
    }
    const midY = (leafLayouts[0].cy + leafLayouts[leafLayouts.length - 1].cy) / 2;
    cursorY += branchGap - leafGap;
    return { label: String(branch.label || ""), y: midY - boxH / 2, cy: midY, leaves: leafLayouts };
  });

  const totalH = Math.max(120, cursorY + 8);
  const rootCy = branchLayouts.length
    ? (branchLayouts[0].cy + branchLayouts[branchLayouts.length - 1].cy) / 2
    : totalH / 2;
  const rootY = rootCy - boxH / 2;
  const totalW = xLeaf + boxW + 20;

  const svg = svgEl("svg", {
    class: "mindmap-svg",
    viewBox: `0 0 ${totalW} ${totalH}`,
    role: "img",
    "aria-label": `${tree.label} 结构导图`,
  });

  const trimLabel = (s, max = 14) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

  for (const br of branchLayouts) {
    const mx1 = (xRoot + boxW + xBranch) / 2;
    svg.append(
      svgEl("path", {
        class: "mm-edge",
        d: `M ${xRoot + boxW} ${rootCy} C ${mx1} ${rootCy}, ${mx1} ${br.cy}, ${xBranch} ${br.cy}`,
      }),
    );
    for (const lf of br.leaves) {
      const mx2 = (xBranch + boxW + xLeaf) / 2;
      svg.append(
        svgEl("path", {
          class: "mm-edge",
          d: `M ${xBranch + boxW} ${br.cy} C ${mx2} ${br.cy}, ${mx2} ${lf.cy}, ${xLeaf} ${lf.cy}`,
        }),
      );
    }
  }

  const drawNode = (cls, x, y, text) =>
    svgEl(
      "g",
      { class: `mm-node ${cls}` },
      svgEl("rect", { x, y, width: boxW, height: boxH, rx: 6 }),
      svgEl(
        "text",
        { x: x + boxW / 2, y: y + boxH / 2, "text-anchor": "middle", "dominant-baseline": "middle" },
        trimLabel(text, 13),
      ),
    );

  svg.append(drawNode("root", xRoot, rootY, String(tree.label || "")));
  for (const br of branchLayouts) {
    svg.append(drawNode("branch", xBranch, br.y, br.label));
    for (const lf of br.leaves) {
      svg.append(drawNode("leaf", xLeaf, lf.y, lf.label));
    }
  }

  const outlineLines = [`- ${tree.label}`];
  for (const br of branches) {
    outlineLines.push(`  - ${br.label}`);
    for (const lf of br.children || []) {
      outlineLines.push(`    - ${lf.label}`);
    }
  }

  return el(
    "section",
    { id: "sec-mindmap", className: "reading-section" },
    el(
      "details",
      { className: "disclosure" },
      el(
        "summary",
        { className: "disclosure-summary" },
        el("span", { className: "disclosure-label" }, iconSvg("chevron", "chevron-icon"), "结构导图"),
        el("span", { className: "disclosure-count" }, `${branches.length} 支`),
      ),
      el(
        "div",
        { className: "disclosure-body" },
        el("div", { className: "mindmap-shell" }, svg),
        el("details", { className: "mm-a11y" }, el("summary", null, "展开文本大纲"), el("pre", null, outlineLines.join("\n"))),
      ),
    ),
  );
}

// --- Chapter derivation (verifiable times only; transcript-only time chunks labeled 字幕摘录) ---

function resolveChapters(article, segments) {
  const isReviewed = article.status === "reviewed";
  const segmentMap = new Map(segments.map((s) => [s.id, s]));

  if (Array.isArray(article.sections) && article.sections.length > 0) {
    return {
      isTranscriptSlices: false,
      items: article.sections.map((sec, idx) => {
        let startSeconds = null;
        if (typeof sec.start_seconds === "number" && Number.isFinite(sec.start_seconds) && sec.start_seconds >= 0) {
          startSeconds = sec.start_seconds;
        } else if (sec.evidence && Array.isArray(sec.evidence.segment_ids) && sec.evidence.segment_ids.length > 0) {
          const firstSeg = segmentMap.get(sec.evidence.segment_ids[0]);
          if (firstSeg && typeof firstSeg.start === "number") startSeconds = firstSeg.start;
        }
        return {
          id: `ch-${idx + 1}`,
          index: idx + 1,
          title: sec.title,
          text: sec.text,
          startSeconds,
          segmentId: sec.evidence && Array.isArray(sec.evidence.segment_ids) ? sec.evidence.segment_ids[0] : null,
        };
      }),
    };
  }

  // Transcript-only fallback: build real time-window slices strictly from actual segment timestamps
  if (!isReviewed && segments.length > 0) {
    const targetChunks = Math.min(5, Math.max(1, Math.ceil(segments.length / 4)));
    const chunkSize = Math.ceil(segments.length / targetChunks);
    const items = [];
    for (let i = 0; i < segments.length; i += chunkSize) {
      const slice = segments.slice(i, i + chunkSize);
      const first = slice[0];
      const last = slice[slice.length - 1];
      const combined = slice.map((s) => s.text).join(" ");
      const excerpt = combined.length > 72 ? `${combined.slice(0, 72)}…` : combined;
      items.push({
        id: `ch-${items.length + 1}`,
        index: items.length + 1,
        title: `字幕摘录 ${formatDuration(first.start)}–${formatDuration(last.end || first.start)}`,
        text: excerpt,
        startSeconds: first.start,
        segmentId: first.id,
      });
    }
    return { isTranscriptSlices: true, items };
  }

  return { isTranscriptSlices: false, items: [] };
}

// --- Data loading & navigation ---

function matchesReadFilter(item, readFilter) {
  if (readFilter === "unread") return !item.read;
  if (readFilter === "read") return Boolean(item.read);
  return true;
}

function matchesCategoryFilter(item, categoryFilter) {
  if (!categoryFilter) return true;
  const cat = getArticleCategory(item);
  if (categoryFilter === UNCATEGORIZED_FILTER) return cat === null;
  return cat === categoryFilter;
}

function matchesTagFilter(item, tagFilter) {
  if (!tagFilter) return true;
  const target = tagFilter.toLowerCase();
  return getArticleTags(item).some((t) => t.toLowerCase() === target);
}

function getFilteredTodayArticles(articles, overrides = {}) {
  const readFilter = overrides.readFilter !== undefined ? overrides.readFilter : state.todayFilter;
  const categoryFilter = overrides.categoryFilter !== undefined ? overrides.categoryFilter : state.categoryFilter;
  const tagFilter = overrides.tagFilter !== undefined ? overrides.tagFilter : state.tagFilter;
  return articles.filter(
    (item) =>
      matchesReadFilter(item, readFilter) &&
      matchesCategoryFilter(item, categoryFilter) &&
      matchesTagFilter(item, tagFilter),
  );
}

function hasActiveListFilters() {
  return state.todayFilter !== "all" || Boolean(state.categoryFilter) || Boolean(state.tagFilter);
}

function syncArticleClassificationState(articleId, category, tags) {
  const normalizedCat = normalizeCategoryValue(category);
  const normalizedTags = normalizeTagsValue(tags);
  if (state.today && Array.isArray(state.today.articles)) {
    const match = state.today.articles.find((item) => item.id === articleId);
    if (match) {
      match.category = normalizedCat;
      match.tags = normalizedTags;
    }
  }
  if (state.article && state.article.id === articleId) {
    state.article.category = normalizedCat;
    state.article.tags = normalizedTags;
  }
  mergeKnownTaxonomy([{ category: normalizedCat, tags: normalizedTags }]);
}

async function patchArticleClassification(articleId, category, tags) {
  const res = await apiRequest(`/api/articles/${encodeURIComponent(articleId)}/classification`, {
    method: "PATCH",
    body: {
      category: category === null ? null : String(category),
      tags: Array.isArray(tags) ? tags : [],
    },
  });
  const confirmedCategory = normalizeCategoryValue(res && res.category);
  const confirmedTags = normalizeTagsValue(res && res.tags);
  syncArticleClassificationState(articleId, confirmedCategory, confirmedTags);
  return { category: confirmedCategory, tags: confirmedTags };
}

function syncArticleReadState(articleId, read, readAt = undefined) {
  if (state.today && Array.isArray(state.today.articles)) {
    const match = state.today.articles.find((item) => item.id === articleId);
    if (match) {
      match.read = Boolean(read);
      if (readAt !== undefined) {
        match.read_at = readAt;
      } else if (!match.read) {
        match.read_at = null;
      }
    }
  }
  if (state.article && state.article.id === articleId) {
    state.article.read = Boolean(read);
    if (readAt !== undefined) {
      state.article.read_at = readAt;
    } else if (!state.article.read) {
      state.article.read_at = null;
    }
  }
}

async function patchArticleRead(articleId, nextRead) {
  const res = await apiRequest(`/api/articles/${encodeURIComponent(articleId)}/read`, {
    method: "PATCH",
    body: { read: Boolean(nextRead) },
  });
  const confirmedRead = res && typeof res.read === "boolean" ? res.read : Boolean(nextRead);
  const confirmedReadAt = res && "read_at" in res ? res.read_at : undefined;
  syncArticleReadState(articleId, confirmedRead, confirmedReadAt);
  return { read: confirmedRead, read_at: confirmedReadAt };
}

function syncListFilterUrlAndRender() {
  state.visibleCount = LIST_PAGE_SIZE;
  const nextUrl = listUrl(state.listScope, state.todayFilter, state.categoryFilter, state.tagFilter);
  if (window.location.pathname + window.location.search !== nextUrl) {
    window.history.replaceState(
      {
        scope: state.listScope,
        filter: state.todayFilter,
        categoryFilter: state.categoryFilter,
        tagFilter: state.tagFilter,
      },
      "",
      nextUrl,
    );
  }
  if (state.today && Array.isArray(state.today.articles)) {
    const visible = getFilteredTodayArticles(state.today.articles).slice(0, state.visibleCount);
    if (state.selectedArticleId && !visible.some((item) => item.id === state.selectedArticleId)) {
      state.selectedArticleId = null;
      state.confirmDeleteId = null;
    }
  }
  renderToday();
}

function setTodayFilter(nextFilter) {
  const normalized = normalizeFilter(nextFilter);
  if (state.todayFilter === normalized) return;
  state.todayFilter = normalized;
  syncListFilterUrlAndRender();
}

function setCategoryFilter(nextCategory) {
  const normalized = nextCategory === UNCATEGORIZED_FILTER ? UNCATEGORIZED_FILTER : normalizeCategoryValue(nextCategory) || "";
  if (state.categoryFilter === normalized) return;
  state.categoryFilter = normalized;
  syncListFilterUrlAndRender();
}

function setTagFilter(nextTag) {
  const normalized = normalizeCategoryValue(nextTag) || "";
  if (state.tagFilter === normalized) return;
  state.tagFilter = normalized;
  syncListFilterUrlAndRender();
}

function clearAllFilters() {
  if (!hasActiveListFilters()) return;
  state.todayFilter = "all";
  state.categoryFilter = "";
  state.tagFilter = "";
  syncListFilterUrlAndRender();
}

function setListScope(nextScope) {
  const normalized = normalizeScope(nextScope);
  if (state.listScope === normalized && state.today && !state.todayError) return;
  state.listScope = normalized;
  state.visibleCount = LIST_PAGE_SIZE;
  state.selectedArticleId = null;
  state.confirmDeleteId = null;
  state.today = null;
  const nextUrl = listUrl(normalized, state.todayFilter, state.categoryFilter, state.tagFilter);
  if (window.location.pathname + window.location.search !== nextUrl) {
    window.history.pushState(
      {
        scope: normalized,
        filter: state.todayFilter,
        categoryFilter: state.categoryFilter,
        tagFilter: state.tagFilter,
      },
      "",
      nextUrl,
    );
  }
  showBanner("");
  loadToday();
}

async function handleListReadToggle(item) {
  if (state.busyReadIds.has(item.id) || state.deletingArticleId === item.id) return;
  const nextRead = !item.read;
  state.busyReadIds.add(item.id);
  showBanner("");
  renderToday();

  try {
    const res = await patchArticleRead(item.id, nextRead);
    state.busyReadIds.delete(item.id);
    if (state.today && Array.isArray(state.today.articles)) {
      const visible = getFilteredTodayArticles(state.today.articles);
      if (state.selectedArticleId && !visible.some((entry) => entry.id === state.selectedArticleId)) {
        state.selectedArticleId = null;
        state.confirmDeleteId = null;
      }
    }
    announce(res.read ? "已标记为已读" : "已标记为未读");
    renderToday();
  } catch (err) {
    state.busyReadIds.delete(item.id);
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    showBanner("更新已读状态失败，请重试。", true);
    announce("更新已读状态失败");
    renderToday();
  }
}

function toggleSelectArticle(articleId) {
  if (state.deletingArticleId) return;
  state.selectedArticleId = state.selectedArticleId === articleId ? null : articleId;
  state.confirmDeleteId = null;
  renderToday();
}

function openDeleteConfirm(articleId) {
  if (!articleId || state.deletingArticleId) return;
  state.confirmDeleteId = articleId;
  showBanner("");
  renderToday();
}

function closeDeleteConfirm() {
  if (state.deletingArticleId) return;
  state.confirmDeleteId = null;
  renderToday();
}

async function confirmDeleteArticle() {
  const articleId = state.confirmDeleteId;
  if (!articleId || state.deletingArticleId) return;
  state.deletingArticleId = articleId;
  renderToday();

  try {
    await apiRequest(`/api/articles/${encodeURIComponent(articleId)}`, {
      method: "DELETE",
    });
    if (state.today && Array.isArray(state.today.articles)) {
      state.today.articles = state.today.articles.filter((item) => item.id !== articleId);
    }
    if (state.article && state.article.id === articleId) {
      state.article = null;
    }
    state.selectedArticleId = null;
    state.confirmDeleteId = null;
    state.deletingArticleId = null;
    showBanner("已删除文章。");
    announce("已删除文章");
    renderToday();
  } catch (err) {
    state.confirmDeleteId = null;
    state.deletingArticleId = null;
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    showBanner("删除失败，条目已保留，请重试。", true);
    announce("删除失败，条目已保留");
    renderToday();
  }
}

function hasPendingListInteraction() {
  return Boolean(
    state.selectedArticleId ||
      state.confirmDeleteId ||
      state.deletingArticleId ||
      state.busyReadIds.size > 0 ||
      state.classificationEditorOpen ||
      state.classificationDirty ||
      state.classificationSaving,
  );
}

async function loadToday(options = {}) {
  const silent = Boolean(options && options.silent === true);
  const reqSeq = ++listRequestSeq;
  const reqSession = sessionSeq;
  const reqScope = state.listScope;
  activeListRequestSeq = reqSeq;
  lastListFetchAt = Date.now();

  if (!silent) {
    state.view = "today";
    state.article = null;
    state.articleError = null;
    state.todayError = null;
    state.confirmDeleteId = null;
    state.deletingArticleId = null;
    hasRefreshErrorBanner = false;
    render();
  }

  const endpoint = reqScope === "today" ? "/api/today" : "/api/library";
  try {
    const data = await apiRequest(endpoint);
    if (
      reqSeq !== listRequestSeq ||
      reqSession !== sessionSeq ||
      !state.authenticated ||
      state.view !== "today" ||
      state.listScope !== reqScope
    ) {
      return;
    }
    if (silent && hasPendingListInteraction()) {
      return;
    }

    const prevScrollY = silent ? window.scrollY : null;
    state.today = data;
    state.todayError = null;
    if (hasRefreshErrorBanner) {
      hasRefreshErrorBanner = false;
      showBanner("");
    }
    const articles = Array.isArray(state.today && state.today.articles) ? state.today.articles : [];
    mergeKnownTaxonomy(articles);
    if (reqScope === "library") {
      state.knownLibraryLoaded = true;
    }
    const visible = getFilteredTodayArticles(articles).slice(0, state.visibleCount);
    if (state.selectedArticleId && !visible.some((item) => item.id === state.selectedArticleId)) {
      state.selectedArticleId = null;
    }
    render();
    if (silent && typeof prevScrollY === "number" && window.scrollY !== prevScrollY) {
      window.scrollTo(0, prevScrollY);
    }
  } catch (err) {
    if (reqSession !== sessionSeq || !state.authenticated) {
      return;
    }
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    if (reqSeq !== listRequestSeq || state.view !== "today" || state.listScope !== reqScope) {
      return;
    }
    const errorText =
      reqScope === "today"
        ? "加载今日推荐失败，请重试。"
        : "加载收藏阅读库失败，请重试。";
    if (state.today) {
      hasRefreshErrorBanner = true;
      showBanner(silent ? "自动刷新失败，当前仍显示上次已加载内容。" : errorText, true);
      return;
    }
    state.todayError = errorText;
    render();
  } finally {
    if (activeListRequestSeq === reqSeq) {
      activeListRequestSeq = 0;
    }
  }
}

function maybeApplyPendingShellReload(targetUrl = null) {
  if (!pendingShellReload || shellReloadTriggered) return false;
  if (state.view !== "today" || hasPendingListInteraction()) return false;
  shellReloadTriggered = true;
  if (targetUrl) {
    window.location.assign(targetUrl);
  } else {
    window.location.reload();
  }
  return true;
}

function handleResumeRefresh(source) {
  if (!state.authenticated || state.view !== "today") return;
  if (document.visibilityState !== "visible") return;
  if (hasPendingListInteraction()) return;
  if (maybeApplyPendingShellReload()) return;
  if (activeListRequestSeq !== 0) return;

  const now = Date.now();
  if (now - lastResumeTriggerAt < RESUME_REFRESH_DEDUPE_MS) return;
  if (source === "focus" && now - lastListFetchAt < RESUME_REFRESH_DEDUPE_MS) return;

  lastResumeTriggerAt = now;
  if (state.push.registration && typeof state.push.registration.update === "function") {
    state.push.registration.update().catch(() => {});
  }
  loadToday({ silent: true });
}

async function loadArticle(articleId, { pushHistory = true, timeSeconds = null } = {}) {
  listRequestSeq += 1;
  activeListRequestSeq = 0;
  closeActiveClassificationEditor = null;
  state.classificationEditorOpen = false;
  state.classificationDirty = false;
  state.classificationSaving = false;
  state.view = "article";
  state.article = null;
  state.articleError = null;
  state.pendingTimeSeconds = timeSeconds;
  showBanner("");
  if (pushHistory) {
    const nextUrl = articleUrl(articleId, timeSeconds);
    if (window.location.pathname + window.location.search !== nextUrl) {
      window.history.pushState({ articleId, timeSeconds }, "", nextUrl);
    }
  }
  render();

  try {
    state.article = await apiRequest(`/api/articles/${encodeURIComponent(articleId)}`);
    mergeKnownTaxonomy([state.article]);
    document.title = `${state.article.title} · 收藏阅读`;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized();
      return;
    }
    state.articleError =
      err instanceof ApiError && err.status === 404
        ? "未找到这篇文章。"
        : "加载文章失败，请重试。";
  }
  render();
  mainEl.focus({ preventScroll: true });
}

function goHome({ pushHistory = true } = {}) {
  document.title = "收藏阅读";
  closeActiveClassificationEditor = null;
  state.classificationEditorOpen = false;
  state.classificationDirty = false;
  state.classificationSaving = false;
  state.pendingTimeSeconds = null;
  const nextUrl = listUrl(state.listScope, state.todayFilter, state.categoryFilter, state.tagFilter);
  if (pendingShellReload && !shellReloadTriggered) {
    shellReloadTriggered = true;
    window.location.assign(nextUrl);
    return;
  }
  if (pushHistory && window.location.pathname + window.location.search !== nextUrl) {
    window.history.pushState(
      {
        scope: state.listScope,
        filter: state.todayFilter,
        categoryFilter: state.categoryFilter,
        tagFilter: state.tagFilter,
      },
      "",
      nextUrl,
    );
  }
  showBanner("");
  loadToday();
}

async function handleLogout() {
  listRequestSeq += 1;
  activeListRequestSeq = 0;
  try {
    await apiRequest("/api/session", { method: "DELETE", body: {} });
  } catch {
    // Even if session already expired, clear local state cleanly.
  }
  resetPrivateState();
  state.listScope = "library";
  state.todayFilter = "all";
  state.categoryFilter = "";
  state.tagFilter = "";
  state.pendingArticleId = null;
  state.pendingTimeSeconds = null;
  state.view = "login";
  document.title = "收藏阅读";
  if (window.location.search) {
    window.history.replaceState({}, "", "/");
  }
  showBanner("");
  render();
}

// --- Rendering ---

function pushButtonMeta() {
  switch (state.push.status) {
    case "subscribed":
      return { label: "关闭提醒", className: "btn btn-quiet btn-push-on", pressed: "true", disabled: false };
    case "ready":
      return { label: "开启提醒", className: "btn btn-quiet", pressed: "false", disabled: false };
    case "busy":
      return { label: "处理中…", className: "btn btn-quiet", pressed: "false", disabled: true };
    case "ios_install":
      return { label: "添加到主屏", className: "btn btn-quiet", pressed: "false", disabled: false };
    case "denied":
      return { label: "提醒已禁", className: "btn btn-quiet", pressed: "false", disabled: false };
    case "unavailable":
      return { label: "提醒未配", className: "btn btn-quiet", pressed: "false", disabled: false };
    case "unsupported":
      return { label: "不支持提醒", className: "btn btn-quiet", pressed: "false", disabled: false };
    default:
      return null;
  }
}

function renderTopbar() {
  topbarEl.replaceChildren();
  const inner = el("div", { className: "topbar-inner" });

  if (state.authenticated && state.view === "article") {
    inner.append(
      el(
        "button",
        { type: "button", className: "back-btn", onClick: () => goHome() },
        iconSvg("back"),
        state.listScope === "today" ? "今日推荐" : "全部收藏",
      ),
    );
  } else {
    inner.append(
      el(
        "button",
        {
          type: "button",
          className: "brand-btn",
          onClick: () => {
            if (state.authenticated) goHome();
          },
        },
        "收藏阅读",
      ),
    );
  }

  if (state.authenticated) {
    const actions = el("div", { className: "topbar-actions" });
    const pushMeta = pushButtonMeta();
    if (pushMeta) {
      actions.append(
        el(
          "button",
          {
            type: "button",
            id: "push-toggle-btn",
            className: pushMeta.className,
            "aria-pressed": pushMeta.pressed,
            disabled: pushMeta.disabled,
            onClick: handlePushToggle,
          },
          iconSvg("bell"),
          pushMeta.label,
        ),
      );
    }
    actions.append(
      el(
        "button",
        { type: "button", id: "logout-btn", className: "btn btn-quiet", onClick: handleLogout },
        "退出",
      ),
    );
    inner.append(actions);
  }

  topbarEl.append(inner);
}

function renderLogin() {
  document.title = "登录 · 收藏阅读";
  const errorEl = el("p", { className: "form-error", role: "alert", hidden: true });
  const inputEl = el("input", {
    id: "password-input",
    className: "input",
    type: "password",
    name: "password",
    autocomplete: "current-password",
    placeholder: "输入口令",
    required: true,
  });
  const submitBtn = el("button", { type: "submit", className: "btn btn-primary" }, "登录");

  const form = el(
    "form",
    {
      className: "login-form",
      onSubmit: async (event) => {
        event.preventDefault();
        const password = inputEl.value;
        if (!password) return;
        errorEl.hidden = true;
        submitBtn.disabled = true;
        submitBtn.textContent = "登录中…";
        try {
          await apiRequest("/api/session", { method: "POST", body: { password } });
          inputEl.value = "";
          sessionSeq += 1;
          state.authenticated = true;
          preparePush();
          const targetId = state.pendingArticleId;
          const targetTime = state.pendingTimeSeconds;
          state.pendingArticleId = null;
          state.pendingTimeSeconds = null;
          if (targetId) {
            await loadArticle(targetId, { pushHistory: false, timeSeconds: targetTime });
          } else {
            await loadToday();
          }
        } catch (err) {
          let message = "无法连接服务，请重试。";
          if (err instanceof ApiError) {
            if (err.status === 401) message = "口令不正确。";
            else if (err.status === 503) message = "服务端未配置登录口令。";
          }
          errorEl.textContent = message;
          errorEl.hidden = false;
          submitBtn.disabled = false;
          submitBtn.textContent = "登录";
          inputEl.focus();
        }
      },
    },
    el("div", null, el("label", { className: "field-label", for: "password-input" }, "口令"), inputEl),
    errorEl,
    submitBtn,
  );

  mainEl.replaceChildren(
    el("section", { className: "login-shell" }, el("h1", { className: "login-title" }, "收藏阅读"), form),
  );
  inputEl.focus();
}

function buildScopeSwitch() {
  return el(
    "div",
    { className: "scope-switch", role: "group", "aria-label": "阅读列表切换" },
    ...[
      { key: "library", label: "全部收藏" },
      { key: "today", label: "今日推荐" },
    ].map(({ key, label }) =>
      el(
        "button",
        {
          type: "button",
          className: state.listScope === key ? "scope-tab is-active" : "scope-tab",
          "aria-pressed": state.listScope === key ? "true" : "false",
          dataset: { scope: key },
          onClick: () => setListScope(key),
        },
        label,
      ),
    ),
  );
}

function renderToday() {
  const isTodayScope = state.listScope === "today";
  const pageHeading = isTodayScope ? "今日推荐" : "收藏阅读库";
  document.title = `${pageHeading} · 收藏阅读`;
  const wrap = el("div", { className: "narrow" });

  if (state.todayError) {
    wrap.append(
      el("div", { className: "today-header" }, el("h1", { className: "today-title" }, pageHeading)),
      el("div", { className: "today-toolbar" }, buildScopeSwitch()),
      el(
        "section",
        { className: "state-block" },
        el("h2", { className: "state-title" }, "加载失败"),
        el("p", { className: "state-text" }, state.todayError),
        el("button", { type: "button", className: "btn btn-primary", onClick: () => loadToday() }, "重试"),
      ),
    );
    mainEl.replaceChildren(wrap);
    return;
  }

  if (!state.today) {
    wrap.append(el("section", { className: "state-block" }, el("p", { className: "state-text" }, "加载中…")));
    mainEl.replaceChildren(wrap);
    return;
  }

  const articles = Array.isArray(state.today.articles) ? state.today.articles : [];
  const byTaxonomy = getFilteredTodayArticles(articles, { readFilter: "all" });
  const unreadCount = byTaxonomy.filter((item) => !item.read).length;
  const readCount = byTaxonomy.length - unreadCount;
  const filteredArticles = getFilteredTodayArticles(articles);
  const visibleArticles = filteredArticles.slice(0, state.visibleCount);
  const remainingCount = filteredArticles.length - visibleArticles.length;
  const anyFilterActive = hasActiveListFilters();

  if (state.selectedArticleId && !visibleArticles.some((item) => item.id === state.selectedArticleId)) {
    state.selectedArticleId = null;
    state.confirmDeleteId = null;
  }

  const selectedArticle = state.selectedArticleId
    ? visibleArticles.find((item) => item.id === state.selectedArticleId) || null
    : null;

  const countLabel = anyFilterActive ? `${filteredArticles.length} / ${articles.length} 篇` : `${articles.length} 篇`;
  const metaText = state.today.date ? `${state.today.date} · ${countLabel}` : countLabel;
  wrap.append(
    el(
      "div",
      { className: "today-header" },
      el("h1", { className: "today-title" }, pageHeading),
      el(
        "div",
        { className: "today-header-right" },
        el("span", { className: "today-meta" }, metaText),
        el(
          "button",
          {
            type: "button",
            id: "refresh-today-btn",
            className: "btn btn-quiet btn-sm",
            onClick: () => {
              showBanner("");
              loadToday();
            },
          },
          iconSvg("refresh"),
          "刷新",
        ),
      ),
    ),
  );

  const filterBar = el(
    "div",
    { className: "today-filter-bar", role: "group", "aria-label": "按阅读状态筛选" },
    ...[
      { key: "all", label: "全部", count: byTaxonomy.length },
      { key: "unread", label: "未读", count: unreadCount },
      { key: "read", label: "已读", count: readCount },
    ].map(({ key, label, count }) =>
      el(
        "button",
        {
          type: "button",
          className: state.todayFilter === key ? "filter-tab is-active" : "filter-tab",
          "aria-pressed": state.todayFilter === key ? "true" : "false",
          dataset: { filter: key },
          onClick: () => setTodayFilter(key),
        },
        el("span", null, label),
        el("span", { className: "filter-count" }, String(count)),
      ),
    ),
  );

  wrap.append(
    el(
      "div",
      { className: "today-toolbar" },
      buildScopeSwitch(),
      articles.length > 0 ? filterBar : null,
    ),
  );

  if (articles.length > 0) {
    // Build cross-faceted counts for category & tag selects
    const forCategoryFacet = getFilteredTodayArticles(articles, { categoryFilter: "" });
    const allCategoryNames = new Set();
    const catCounts = new Map();
    let uncategorizedCount = 0;
    for (const item of articles) {
      const cat = getArticleCategory(item);
      if (cat) allCategoryNames.add(cat);
    }
    for (const item of forCategoryFacet) {
      const cat = getArticleCategory(item);
      if (cat === null) {
        uncategorizedCount += 1;
      } else {
        catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
      }
    }
    if (state.categoryFilter && state.categoryFilter !== UNCATEGORIZED_FILTER) {
      allCategoryNames.add(state.categoryFilter);
    }
    const sortedCategories = [...allCategoryNames].sort((a, b) => {
      const diff = (catCounts.get(b) || 0) - (catCounts.get(a) || 0);
      return diff !== 0 ? diff : a.localeCompare(b, "zh-CN");
    });

    const categorySelect = el(
      "select",
      {
        id: "category-filter-select",
        className: state.categoryFilter ? "taxonomy-select is-active" : "taxonomy-select",
        "aria-label": "按分类筛选",
        onChange: (event) => setCategoryFilter(event.target.value),
      },
      el("option", { value: "" }, `全部分类 (${forCategoryFacet.length})`),
      el("option", { value: UNCATEGORIZED_FILTER }, `未分类 (${uncategorizedCount})`),
      ...sortedCategories.map((cat) =>
        el("option", { value: cat }, `${cat} (${catCounts.get(cat) || 0})`),
      ),
    );
    categorySelect.value = state.categoryFilter;

    const forTagFacet = getFilteredTodayArticles(articles, { tagFilter: "" });
    const tagDisplayMap = new Map();
    const tagCounts = new Map();
    for (const item of articles) {
      for (const tag of getArticleTags(item)) {
        const key = tag.toLowerCase();
        if (!tagDisplayMap.has(key)) tagDisplayMap.set(key, tag);
      }
    }
    for (const item of forTagFacet) {
      const seenInItem = new Set();
      for (const tag of getArticleTags(item)) {
        const key = tag.toLowerCase();
        if (seenInItem.has(key)) continue;
        seenInItem.add(key);
        tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
      }
    }
    if (state.tagFilter) {
      const activeTagKey = state.tagFilter.toLowerCase();
      if (!tagDisplayMap.has(activeTagKey)) {
        tagDisplayMap.set(activeTagKey, state.tagFilter);
      }
    }
    const sortedTags = [...tagDisplayMap.entries()].sort((a, b) => {
      const diff = (tagCounts.get(b[0]) || 0) - (tagCounts.get(a[0]) || 0);
      return diff !== 0 ? diff : a[1].localeCompare(b[1], "zh-CN");
    });

    const activeTagOptionValue = state.tagFilter
      ? tagDisplayMap.get(state.tagFilter.toLowerCase()) || state.tagFilter
      : "";
    const tagSelect = el(
      "select",
      {
        id: "tag-filter-select",
        className: state.tagFilter ? "taxonomy-select is-active" : "taxonomy-select",
        "aria-label": "按标签筛选",
        onChange: (event) => setTagFilter(event.target.value),
      },
      el("option", { value: "" }, `全部标签 (${forTagFacet.length})`),
      ...sortedTags.map(([key, label]) =>
        el("option", { value: label }, `#${label} (${tagCounts.get(key) || 0})`),
      ),
    );
    tagSelect.value = activeTagOptionValue;

    const clearFiltersBtn = anyFilterActive
      ? el(
          "button",
          {
            type: "button",
            id: "clear-filters-btn",
            className: "btn btn-quiet btn-sm",
            onClick: clearAllFilters,
          },
          "清空筛选",
        )
      : null;

    wrap.append(
      el(
        "div",
        { className: "taxonomy-filter-bar", role: "group", "aria-label": "按分类与标签筛选" },
        el(
          "div",
          { className: state.categoryFilter ? "taxonomy-select-wrap is-active" : "taxonomy-select-wrap" },
          categorySelect,
          iconSvg("chevron", "taxonomy-select-chevron"),
        ),
        el(
          "div",
          { className: state.tagFilter ? "taxonomy-select-wrap is-active" : "taxonomy-select-wrap" },
          tagSelect,
          iconSvg("chevron", "taxonomy-select-chevron"),
        ),
        clearFiltersBtn,
      ),
    );
  }

  if (articles.length === 0) {
    wrap.append(
      el(
        "section",
        { className: "state-block" },
        el("h2", { className: "state-title" }, isTodayScope ? "今日暂无推荐" : "暂无可阅读收藏"),
        el(
          "div",
          { className: "state-actions" },
          el("button", { type: "button", className: "btn", onClick: () => loadToday() }, "刷新"),
          isTodayScope
            ? el("button", { type: "button", className: "btn btn-quiet", onClick: () => setListScope("library") }, "查看全部收藏")
            : null,
        ),
      ),
    );
    mainEl.replaceChildren(wrap);
    return;
  }

  if (selectedArticle) {
    wrap.append(
      el(
        "div",
        { id: "today-selection-bar", className: "today-selection-bar", role: "region", "aria-label": "已选条目操作" },
        el(
          "div",
          { className: "selection-summary" },
          el("span", { className: "selection-label" }, "已选 1 篇"),
          el("span", { className: "selection-title" }, selectedArticle.title),
        ),
        el(
          "div",
          { className: "selection-actions" },
          el(
            "button",
            {
              type: "button",
              id: "delete-selected-btn",
              className: "btn btn-sm btn-danger",
              disabled: Boolean(state.deletingArticleId),
              onClick: () => openDeleteConfirm(selectedArticle.id),
            },
            iconSvg("trash"),
            "删除",
          ),
          el(
            "button",
            {
              type: "button",
              id: "clear-selection-btn",
              className: "btn btn-quiet btn-sm",
              disabled: Boolean(state.deletingArticleId),
              onClick: () => toggleSelectArticle(selectedArticle.id),
            },
            "取消",
          ),
        ),
      ),
    );
  }

  if (filteredArticles.length === 0) {
    const hasTaxonomyFilter = Boolean(state.categoryFilter || state.tagFilter);
    const emptyLabel = hasTaxonomyFilter
      ? "当前筛选条件下暂无文章"
      : state.todayFilter === "unread"
        ? "暂无未读文章"
        : "暂无已读文章";
    wrap.append(
      el(
        "section",
        { className: "state-block" },
        el("h2", { className: "state-title" }, emptyLabel),
        el(
          "button",
          {
            type: "button",
            id: "empty-clear-filters-btn",
            className: "btn",
            onClick: () => clearAllFilters(),
          },
          hasTaxonomyFilter ? "清空筛选" : "查看全部",
        ),
      ),
    );
    mainEl.replaceChildren(wrap);
    return;
  }

  const list = el("ol", { className: "today-list" });
  for (const item of visibleArticles) {
    const isRead = Boolean(item.read);
    const isSelected = state.selectedArticleId === item.id;
    const isBusy = state.busyReadIds.has(item.id) || state.deletingArticleId === item.id;
    const metaParts = [];
    if (item.source && item.source.author) metaParts.push(item.source.author);
    const dur = formatDuration(item.duration_seconds);
    if (dur) metaParts.push(dur);

    const metaRow = el("div", { className: "today-item-meta" });
    if (metaParts.length > 0) {
      metaRow.append(el("span", null, metaParts.join(" · ")));
    }
    if (item.status === "needs_review") {
      metaRow.append(el("span", { className: "status-tag is-muted" }, "待复核"));
    }
    metaRow.append(
      el(
        "span",
        {
          className: isRead ? "status-tag is-read" : "status-tag is-unread",
          dataset: { readState: isRead ? "read" : "unread" },
        },
        isRead ? "已读" : "未读",
      ),
    );

    const itemCategory = getArticleCategory(item);
    const itemTags = getArticleTags(item);
    let taxonomyRow = null;
    if (itemCategory || itemTags.length > 0) {
      const displayTags = [];
      const activeTagLower = state.tagFilter ? state.tagFilter.toLowerCase() : "";
      for (const tag of itemTags) {
        if (displayTags.length < LIST_VISIBLE_TAGS_LIMIT) {
          displayTags.push(tag);
        }
      }
      if (
        activeTagLower &&
        itemTags.length > LIST_VISIBLE_TAGS_LIMIT &&
        !displayTags.some((t) => t.toLowerCase() === activeTagLower)
      ) {
        const matched = itemTags.find((t) => t.toLowerCase() === activeTagLower);
        if (matched) {
          displayTags[LIST_VISIBLE_TAGS_LIMIT - 1] = matched;
        }
      }
      const hiddenTagCount = Math.max(0, itemTags.length - displayTags.length);
      taxonomyRow = el(
        "div",
        { className: "item-taxonomy" },
        itemCategory ? el("span", { className: "cat-badge", title: itemCategory }, itemCategory) : null,
        ...displayTags.map((tag) => el("span", { className: "tag-badge", title: tag }, `#${tag}`)),
        hiddenTagCount > 0
          ? el("span", { className: "tag-more", title: itemTags.join("、") }, `+${hiddenTagCount}`)
          : null,
      );
    }

    const link = el(
      "a",
      {
        className: "today-link",
        href: articleUrl(item.id),
        onClick: (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          loadArticle(item.id);
        },
      },
      metaRow,
      el("h2", { className: "today-item-title" }, item.title),
      taxonomyRow,
      item.summary ? el("p", { className: "today-item-summary" }, item.summary) : null,
    );

    const selectBtn = el(
      "button",
      {
        type: "button",
        className: isSelected ? "btn btn-sm today-select-btn is-selected" : "btn btn-quiet btn-sm today-select-btn",
        "aria-pressed": isSelected ? "true" : "false",
        disabled: Boolean(state.deletingArticleId),
        dataset: { action: "select", articleId: item.id },
        onClick: () => toggleSelectArticle(item.id),
      },
      isSelected ? iconSvg("check") : null,
      isSelected ? "已选" : "选择",
    );

    const readToggleBtn = el(
      "button",
      {
        type: "button",
        className: "btn btn-quiet btn-sm today-read-btn",
        "aria-pressed": isRead ? "true" : "false",
        disabled: isBusy,
        dataset: { action: "toggle-read", articleId: item.id },
        onClick: () => handleListReadToggle(item),
      },
      state.busyReadIds.has(item.id) ? "更新中…" : isRead ? "标为未读" : "标为已读",
    );

    const itemActions = el("div", { className: "today-item-actions" }, selectBtn, readToggleBtn);

    list.append(
      el(
        "li",
        {
          className: isSelected ? "today-item is-selected" : "today-item",
          dataset: { articleId: item.id, read: isRead ? "true" : "false" },
        },
        link,
        itemActions,
      ),
    );
  }

  wrap.append(list);

  if (remainingCount > 0) {
    wrap.append(
      el(
        "div",
        { className: "list-pagination" },
        el(
          "span",
          { className: "pagination-meta" },
          `已显示 ${visibleArticles.length} / ${filteredArticles.length} 篇`,
        ),
        el(
          "button",
          {
            type: "button",
            id: "load-more-btn",
            className: "btn",
            onClick: () => {
              state.visibleCount += LIST_PAGE_SIZE;
              renderToday();
            },
          },
          `继续查看（剩余 ${remainingCount} 篇）`,
        ),
      ),
    );
  }

  const confirmTarget = state.confirmDeleteId
    ? articles.find((item) => item.id === state.confirmDeleteId) || null
    : null;
  let cancelBtnEl = null;
  if (confirmTarget) {
    const isDeleting = state.deletingArticleId === confirmTarget.id;
    cancelBtnEl = el(
      "button",
      {
        type: "button",
        id: "confirm-delete-cancel",
        className: "btn",
        disabled: isDeleting,
        onClick: closeDeleteConfirm,
      },
      "取消",
    );
    const confirmBtnEl = el(
      "button",
      {
        type: "button",
        id: "confirm-delete-ok",
        className: "btn btn-danger-solid",
        disabled: isDeleting,
        onClick: confirmDeleteArticle,
      },
      isDeleting ? "删除中…" : "确认删除",
    );
    const dialog = el(
      "div",
      {
        className: "confirm-backdrop",
        onClick: (event) => {
          if (event.target === event.currentTarget) closeDeleteConfirm();
        },
      },
      el(
        "div",
        {
          id: "delete-confirm-dialog",
          className: "confirm-dialog",
          role: "alertdialog",
          "aria-modal": "true",
          "aria-labelledby": "delete-dialog-title",
          "aria-describedby": "delete-dialog-desc",
        },
        el("h2", { id: "delete-dialog-title", className: "confirm-title" }, "确认删除这篇文章？"),
        el("p", { id: "delete-dialog-desc", className: "confirm-article-title" }, confirmTarget.title),
        el("p", { className: "confirm-note" }, "删除后将从列表移除，不会重复拉取。"),
        el("div", { className: "confirm-actions" }, cancelBtnEl, confirmBtnEl),
      ),
    );
    wrap.append(dialog);
  }

  mainEl.replaceChildren(wrap);
  if (cancelBtnEl) {
    cancelBtnEl.focus();
  }
}

function renderArticle() {
  if (state.articleError) {
    mainEl.replaceChildren(
      el(
        "div",
        { className: "narrow" },
        el(
          "section",
          { className: "state-block" },
          el("h1", { className: "state-title" }, state.articleError),
          el("button", { type: "button", className: "btn", onClick: () => goHome() }, state.listScope === "today" ? "返回今日推荐" : "返回全部收藏"),
        ),
      ),
    );
    return;
  }

  const article = state.article;
  if (!article) {
    mainEl.replaceChildren(
      el("div", { className: "narrow" }, el("section", { className: "state-block" }, el("p", { className: "state-text" }, "加载中…"))),
    );
    return;
  }

  const isReviewed = article.status === "reviewed";
  const segments = (article.evidence && article.evidence.segments) || [];
  const frames = (article.evidence && article.evidence.frames) || [];
  const segmentMap = new Map(segments.map((s) => [s.id, s]));
  const frameMap = new Map(frames.map((f) => [f.id, f]));
  const videoUrl = article.assets && article.assets.video;
  const srtUrl = article.assets && article.assets.srt;
  const sourceHref = article.source ? safeExternalUrl(article.source.url) : null;
  const durText = formatDuration(article.duration_seconds);
  const { isTranscriptSlices, items: chapters } = resolveChapters(article, segments);
  const timedChapters = chapters.filter((ch) => ch.startSeconds !== null);

  // Interactive playback & highlight state for this rendered article
  let videoEl = null;
  let pendingSeek = null;
  let pendingAutoplay = false;
  let currentTimeSnapshot = 0;
  let lastFollowTime = -999;

  const nowTimeEl = el("span", { id: "now-time", className: "ps-time" }, "0:00");
  const nowLabelEl = el("span", { id: "now-label", className: "ps-label", "aria-live": "polite" }, "未播放");
  const followInputEl = el("input", { id: "follow-toggle", type: "checkbox", checked: true });
  const nowTitleEl = el("strong", { id: "now-title", className: "now-chapter-title" }, "尚未开始播放");
  const nowSummaryEl = el("p", { id: "now-summary", className: "now-chapter-sum" }, "点击章节、观点证据、关键帧或字幕即可跳到对应时间。");

  const chapterButtons = [];
  const tocButtons = [];
  const progressButtons = [];
  const segmentButtons = [];

  let framesDetailsEl = null;
  let transcriptDetailsEl = null;
  let filterInputEl = null;
  let filterStatusEl = null;

  function canSeekTo(target) {
    if (!videoEl) return false;
    try {
      if (videoEl.seekable && videoEl.seekable.length > 0) {
        for (let i = 0; i < videoEl.seekable.length; i += 1) {
          if (target >= videoEl.seekable.start(i) - 0.1 && target <= videoEl.seekable.end(i) + 0.1) {
            return true;
          }
        }
        return false;
      }
    } catch {
      return false;
    }
    return Number.isFinite(videoEl.duration) && videoEl.duration > 0;
  }

  function applySeek(target) {
    if (!videoEl || videoEl.readyState < 1) return false;
    const limit = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : Infinity;
    let clamped = Math.max(0, target);
    if (clamped > limit - 0.25) {
      clamped = Math.max(0, limit - 0.3);
    }
    if (!canSeekTo(clamped)) return false;
    videoEl.currentTime = clamped;
    currentTimeSnapshot = clamped;
    return true;
  }

  function findActiveChapter(t) {
    let hit = null;
    for (const ch of timedChapters) {
      if (ch.startSeconds <= t + 0.4) hit = ch;
      else break;
    }
    return hit;
  }

  function findActiveSegment(t) {
    let hit = null;
    for (const seg of segments) {
      if (seg.start <= t + 0.35) hit = seg;
      else break;
    }
    return hit;
  }

  function syncTimeHighlights(t, { allowFollow = false } = {}) {
    currentTimeSnapshot = Math.max(0, t || 0);
    nowTimeEl.textContent = formatDuration(currentTimeSnapshot);

    const activeChapter = findActiveChapter(currentTimeSnapshot);
    const activeChapterIdx = activeChapter ? activeChapter.index : -1;

    chapterButtons.forEach(({ chapter, btn }) => {
      btn.classList.toggle("is-active", chapter.index === activeChapterIdx);
    });
    tocButtons.forEach(({ chapter, btn }) => {
      btn.classList.toggle("is-active", chapter.index === activeChapterIdx);
    });
    progressButtons.forEach(({ chapter, btn }) => {
      btn.classList.toggle("is-active", chapter.index === activeChapterIdx);
    });

    if (activeChapter) {
      nowLabelEl.textContent = `${activeChapter.title} · ${formatDuration(currentTimeSnapshot)}`;
      nowTitleEl.textContent = activeChapter.title;
      nowSummaryEl.textContent = activeChapter.text;
    } else if (currentTimeSnapshot > 0) {
      nowLabelEl.textContent = `播放中 · ${formatDuration(currentTimeSnapshot)}`;
    }

    const activeSeg = findActiveSegment(currentTimeSnapshot);
    let activeSegBtn = null;
    for (const entry of segmentButtons) {
      const isHit = Boolean(activeSeg && entry.segment.id === activeSeg.id);
      entry.btn.classList.toggle("is-active", isHit);
      if (isHit) activeSegBtn = entry.btn;
    }

    if (
      allowFollow &&
      followInputEl.checked &&
      transcriptDetailsEl &&
      transcriptDetailsEl.open &&
      activeSegBtn &&
      !activeSegBtn.hidden &&
      Math.abs(currentTimeSnapshot - lastFollowTime) > 4
    ) {
      lastFollowTime = currentTimeSnapshot;
      const box = activeSegBtn.getBoundingClientRect();
      if (box.top < 90 || box.bottom > window.innerHeight - 60) {
        activeSegBtn.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
  }

  function seekTo(seconds, { autoplay = false, updateUrl = false } = {}) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return;
    syncTimeHighlights(seconds, { allowFollow: false });
    if (updateUrl) {
      window.history.replaceState({ articleId: article.id, timeSeconds: Math.floor(seconds) }, "", articleUrl(article.id, seconds));
    }
    if (!videoEl) return;

    if (applySeek(seconds)) {
      pendingSeek = null;
      pendingAutoplay = false;
      if (autoplay && videoEl.paused) {
        const playPromise = videoEl.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {});
        }
      }
      return;
    }

    // Metadata not ready yet: persist target and seek as soon as loadedmetadata/canplay fires.
    pendingSeek = seconds;
    pendingAutoplay = autoplay;
    if (videoEl.readyState === 0) {
      videoEl.preload = "metadata";
      videoEl.load();
    }
  }

  function clearEvidenceHighlights() {
    mainEl.querySelectorAll(".is-highlighted").forEach((node) => node.classList.remove("is-highlighted"));
  }

  function applyTranscriptFilter(query) {
    if (!filterStatusEl) return;
    const term = String(query || "").trim().toLowerCase();
    let visibleCount = 0;
    for (const { segment, btn } of segmentButtons) {
      const matched = !term || segment.text.toLowerCase().includes(term) || formatDuration(segment.start).includes(term);
      btn.hidden = !matched;
      if (matched) visibleCount += 1;
    }
    filterStatusEl.textContent = term ? `匹配 ${visibleCount} / ${segmentButtons.length} 条` : `共 ${segmentButtons.length} 条`;
  }

  function locateSegment(segmentId, { seek = true } = {}) {
    const seg = segmentMap.get(segmentId);
    if (seek && seg && typeof seg.start === "number") {
      seekTo(seg.start, { autoplay: false, updateUrl: true });
    }
    if (!transcriptDetailsEl) return;
    transcriptDetailsEl.open = true;
    if (filterInputEl && filterInputEl.value.trim()) {
      filterInputEl.value = "";
      applyTranscriptFilter("");
    }
    const target = transcriptDetailsEl.querySelector(`[data-segment-id="${CSS.escape(String(segmentId))}"]`);
    if (!target) return;
    clearEvidenceHighlights();
    target.classList.add("is-highlighted");
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    announce(`已定位到字幕 ${seg ? formatDuration(seg.start) : ""}`);
  }

  function locateFrame(frameId, { seek = true } = {}) {
    const frame = frameMap.get(frameId);
    if (seek && frame && typeof frame.seconds === "number") {
      seekTo(frame.seconds, { autoplay: false, updateUrl: true });
    }
    if (!framesDetailsEl) return;
    framesDetailsEl.open = true;
    const target = framesDetailsEl.querySelector(`[data-frame-id="${CSS.escape(String(frameId))}"]`);
    if (!target) return;
    clearEvidenceHighlights();
    target.classList.add("is-highlighted");
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    announce(`已定位到关键帧 ${frame ? formatDuration(frame.seconds) : ""}`);
  }

  function scrollToSection(node, openDetails = false) {
    if (!node) return;
    if (openDetails) {
      const details = node.tagName === "DETAILS" ? node : node.querySelector("details");
      if (details) details.open = true;
    }
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // === 1. Article Header ===
  const metaBits = [];
  if (article.source && article.source.author) metaBits.push(article.source.author);
  if (durText) metaBits.push(durText);

  const metaEl = el("div", { className: "article-meta" });
  if (metaBits.length) metaEl.append(el("span", null, metaBits.join(" · ")));
  metaEl.append(
    el("span", { className: isReviewed ? "status-tag" : "status-tag is-muted" }, isReviewed ? "已核对原文" : "转录待复核"),
  );
  const articleReadStatusEl = el(
    "span",
    {
      id: "article-read-status",
      className: article.read ? "status-tag is-read" : "status-tag is-unread",
      dataset: { readState: article.read ? "read" : "unread" },
    },
    article.read ? "已读" : "未读",
  );
  metaEl.append(articleReadStatusEl);

  const jumpbar = el("nav", { className: "article-jumpbar", "aria-label": "文内跳转" });

  // Chapter progress bar (only when >=2 chapters have verifiable startSeconds)
  let progressWrapEl = null;
  if (timedChapters.length >= 2) {
    const totalDur =
      typeof article.duration_seconds === "number" && article.duration_seconds > 0
        ? article.duration_seconds
        : Math.max(...timedChapters.map((c) => c.startSeconds), 1) + 1;
    const bar = el("div", { className: "progress-bar", role: "group", "aria-label": "章节进度条" });
    timedChapters.forEach((ch, idx) => {
      const nextStart = idx + 1 < timedChapters.length ? timedChapters[idx + 1].startSeconds : totalDur;
      const weight = Math.max(1, nextStart - ch.startSeconds);
      const segBtn = el("button", {
        type: "button",
        className: "prog-seg",
        title: `${formatDuration(ch.startSeconds)} ${ch.title}`,
        "aria-label": `跳到 ${formatDuration(ch.startSeconds)} ${ch.title}`,
        dataset: { seek: ch.startSeconds },
        onClick: () => seekTo(ch.startSeconds, { autoplay: false, updateUrl: true }),
      });
      segBtn.style.flexGrow = String(weight);
      progressButtons.push({ chapter: ch, btn: segBtn });
      bar.append(segBtn);
    });
    progressWrapEl = el("div", { className: "progress-wrap" }, bar);
  }

  // Article classification display & inline editor
  const taxonomyValuesEl = el("div", { id: "article-taxonomy-values", className: "article-taxonomy-values" });
  const savedStatusEl = el("span", {
    id: "classification-saved-status",
    className: "taxonomy-saved-status",
    "aria-live": "polite",
    hidden: true,
  });
  const editClassificationBtn = el(
    "button",
    {
      type: "button",
      id: "edit-classification-btn",
      className: "btn btn-quiet btn-sm",
      "aria-expanded": "false",
      "aria-controls": "classification-editor",
    },
    "分类和标签",
  );
  const taxonomyBarEl = el(
    "div",
    { className: "article-taxonomy-bar" },
    taxonomyValuesEl,
    editClassificationBtn,
  );
  const editorContainerEl = el("div", {
    id: "classification-editor",
    className: "classification-editor",
    role: "region",
    "aria-label": "编辑分类和标签",
    hidden: true,
  });

  function renderArticleTaxonomyDisplay(savedMessage = "") {
    const cat = getArticleCategory(article);
    const tags = getArticleTags(article);
    taxonomyValuesEl.replaceChildren();
    if (cat) {
      taxonomyValuesEl.append(el("span", { className: "cat-badge", dataset: { articleCategory: cat } }, cat));
    } else if (tags.length === 0) {
      taxonomyValuesEl.append(el("span", { className: "taxonomy-empty" }, "未分类"));
    }
    for (const tag of tags) {
      taxonomyValuesEl.append(el("span", { className: "tag-badge", dataset: { articleTag: tag } }, `#${tag}`));
    }
    if (savedMessage) {
      savedStatusEl.textContent = savedMessage;
      savedStatusEl.hidden = false;
      taxonomyValuesEl.append(savedStatusEl);
    } else {
      savedStatusEl.textContent = "";
      savedStatusEl.hidden = true;
    }
  }
  renderArticleTaxonomyDisplay();

  let draftCategory = "";
  let draftTags = [];
  let draftTagInput = "";
  let editorError = "";
  let isSavingClassification = false;

  function markClassificationDirty() {
    const currentCat = getArticleCategory(article) || "";
    const currentTags = getArticleTags(article);
    const catChanged = (normalizeCategoryValue(draftCategory) || "") !== currentCat;
    const tagsChanged =
      draftTags.length !== currentTags.length ||
      draftTags.some((t, idx) => t !== currentTags[idx]) ||
      Boolean(draftTagInput.trim());
    state.classificationDirty = catChanged || tagsChanged;
  }

  function addDraftTagsFromString(rawText) {
    const parts = String(rawText || "")
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      draftTagInput = "";
      return true;
    }
    const nextTags = [...draftTags];
    const seen = new Set(nextTags.map((t) => t.toLowerCase()));
    for (const part of parts) {
      if (charLen(part) > MAX_TAG_LENGTH) {
        editorError = `单个标签最多 ${MAX_TAG_LENGTH} 个字符。`;
        return false;
      }
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      if (nextTags.length >= MAX_TAGS_COUNT) {
        editorError = `最多只能添加 ${MAX_TAGS_COUNT} 个标签。`;
        return false;
      }
      seen.add(key);
      nextTags.push(part);
    }
    draftTags = nextTags;
    draftTagInput = "";
    editorError = "";
    markClassificationDirty();
    return true;
  }

  let catSuggestionWrapRef = null;
  let tagSuggestionWrapRef = null;

  function populateSuggestionChips() {
    if (catSuggestionWrapRef) {
      catSuggestionWrapRef.replaceChildren();
      for (const catName of state.knownCategories) {
        const isSelected = draftCategory.trim() === catName;
        catSuggestionWrapRef.append(
          el(
            "button",
            {
              type: "button",
              className: isSelected ? "suggestion-chip is-selected" : "suggestion-chip",
              "aria-pressed": isSelected ? "true" : "false",
              disabled: isSavingClassification,
              dataset: { categorySuggestion: catName },
              onClick: () => {
                draftCategory = draftCategory.trim() === catName ? "" : catName;
                editorError = "";
                markClassificationDirty();
                renderClassificationEditor();
              },
            },
            catName,
          ),
        );
      }
      catSuggestionWrapRef.hidden = catSuggestionWrapRef.childNodes.length === 0;
    }
    if (tagSuggestionWrapRef) {
      const draftTagsLower = new Set(draftTags.map((t) => t.toLowerCase()));
      tagSuggestionWrapRef.replaceChildren();
      for (const tagName of state.knownTags) {
        const isSelected = draftTagsLower.has(tagName.toLowerCase());
        tagSuggestionWrapRef.append(
          el(
            "button",
            {
              type: "button",
              className: isSelected ? "suggestion-chip is-selected" : "suggestion-chip",
              "aria-pressed": isSelected ? "true" : "false",
              disabled: isSavingClassification,
              dataset: { tagSuggestion: tagName },
              onClick: () => {
                const key = tagName.toLowerCase();
                if (draftTagsLower.has(key)) {
                  draftTags = draftTags.filter((t) => t.toLowerCase() !== key);
                  editorError = "";
                } else if (draftTags.length >= MAX_TAGS_COUNT) {
                  editorError = `最多只能添加 ${MAX_TAGS_COUNT} 个标签。`;
                } else {
                  draftTags = [...draftTags, tagName];
                  editorError = "";
                }
                markClassificationDirty();
                renderClassificationEditor();
              },
            },
            `#${tagName}`,
          ),
        );
      }
      tagSuggestionWrapRef.hidden = tagSuggestionWrapRef.childNodes.length === 0;
    }
  }

  function closeClassificationEditor({ restoreFocus = true } = {}) {
    if (isSavingClassification) return;
    state.classificationEditorOpen = false;
    state.classificationDirty = false;
    closeActiveClassificationEditor = null;
    catSuggestionWrapRef = null;
    tagSuggestionWrapRef = null;
    editorContainerEl.hidden = true;
    editorContainerEl.replaceChildren();
    editClassificationBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus) {
      editClassificationBtn.focus();
    }
  }

  function renderClassificationEditor({ focusSelector = null } = {}) {
    const catCount = charLen(draftCategory.trim());
    const catCounterEl = el(
      "span",
      { className: catCount > MAX_CATEGORY_LENGTH ? "field-hint is-over" : "field-hint" },
      `${catCount} / ${MAX_CATEGORY_LENGTH}`,
    );

    const catClearBtn = el(
      "button",
      {
        type: "button",
        id: "classification-clear-category-btn",
        className: "btn-link-clear",
        disabled: isSavingClassification || !draftCategory,
        onClick: () => {
          draftCategory = "";
          editorError = "";
          markClassificationDirty();
          renderClassificationEditor({ focusSelector: "#classification-category-input" });
        },
      },
      "设为未分类",
    );

    const catInputEl = el("input", {
      id: "classification-category-input",
      className: "input input-sm",
      type: "text",
      value: draftCategory,
      placeholder: "输入分类，留空为未分类",
      disabled: isSavingClassification,
      onInput: (event) => {
        draftCategory = event.target.value;
        editorError = "";
        markClassificationDirty();
        const len = charLen(draftCategory.trim());
        catCounterEl.textContent = `${len} / ${MAX_CATEGORY_LENGTH}`;
        catCounterEl.className = len > MAX_CATEGORY_LENGTH ? "field-hint is-over" : "field-hint";
        catClearBtn.disabled = isSavingClassification || !draftCategory;
        if (!errorEl.hidden) {
          errorEl.hidden = true;
          errorEl.textContent = "";
        }
        catSuggestionWrap
          .querySelectorAll(".suggestion-chip")
          .forEach((chip) => {
            const matched = chip.dataset.categorySuggestion === draftCategory.trim();
            chip.classList.toggle("is-selected", matched);
            chip.setAttribute("aria-pressed", matched ? "true" : "false");
          });
      },
      onKeydown: (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          saveClassification();
        }
      },
    });

    const catSuggestionWrap = el("div", {
      id: "classification-category-suggestions",
      className: "taxonomy-suggestions",
      role: "group",
      "aria-label": "已有分类",
    });
    catSuggestionWrapRef = catSuggestionWrap;

    const draftTagsWrap = el("div", { id: "classification-draft-tags", className: "draft-tags-list" });
    for (const tag of draftTags) {
      draftTagsWrap.append(
        el(
          "span",
          { className: "draft-tag-chip", dataset: { draftTag: tag } },
          el("span", { className: "draft-tag-text" }, `#${tag}`),
          el(
            "button",
            {
              type: "button",
              className: "draft-tag-remove",
              "aria-label": `移除标签 ${tag}`,
              disabled: isSavingClassification,
              onClick: () => {
                draftTags = draftTags.filter((t) => t !== tag);
                editorError = "";
                markClassificationDirty();
                renderClassificationEditor();
              },
            },
            "×",
          ),
        ),
      );
    }

    const tagInputEl = el("input", {
      id: "classification-tag-input",
      className: "input input-sm",
      type: "text",
      value: draftTagInput,
      placeholder: "输入标签，回车添加",
      disabled: isSavingClassification,
      onInput: (event) => {
        draftTagInput = event.target.value;
        editorError = "";
        markClassificationDirty();
        if (!errorEl.hidden) {
          errorEl.hidden = true;
          errorEl.textContent = "";
        }
      },
      onKeydown: (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          if (addDraftTagsFromString(tagInputEl.value)) {
            renderClassificationEditor({ focusSelector: "#classification-tag-input" });
          } else {
            renderClassificationEditor({ focusSelector: "#classification-tag-input" });
          }
        }
      },
    });

    const addTagBtn = el(
      "button",
      {
        type: "button",
        id: "classification-add-tag-btn",
        className: "btn btn-sm",
        disabled: isSavingClassification,
        onClick: () => {
          addDraftTagsFromString(tagInputEl.value);
          renderClassificationEditor({ focusSelector: "#classification-tag-input" });
        },
      },
      "添加",
    );

    const clearTagsBtn = el(
      "button",
      {
        type: "button",
        id: "classification-clear-tags-btn",
        className: "btn-link-clear",
        disabled: isSavingClassification || (draftTags.length === 0 && !draftTagInput),
        onClick: () => {
          draftTags = [];
          draftTagInput = "";
          editorError = "";
          markClassificationDirty();
          renderClassificationEditor();
        },
      },
      "清空标签",
    );

    const tagSuggestionWrap = el("div", {
      id: "classification-tag-suggestions",
      className: "taxonomy-suggestions",
      role: "group",
      "aria-label": "已有标签",
    });
    tagSuggestionWrapRef = tagSuggestionWrap;
    populateSuggestionChips();

    const errorEl = el(
      "p",
      { id: "classification-error", className: "form-error", role: "alert", hidden: !editorError },
      editorError,
    );
    const statusEl = el(
      "p",
      {
        id: "classification-status",
        className: "taxonomy-saving-status",
        role: "status",
        "aria-live": "polite",
        hidden: !isSavingClassification,
      },
      isSavingClassification ? "正在保存…" : "",
    );

    const saveBtn = el(
      "button",
      {
        type: "button",
        id: "classification-save-btn",
        className: "btn btn-primary btn-sm",
        disabled: isSavingClassification,
        onClick: saveClassification,
      },
      isSavingClassification ? "保存中…" : "保存",
    );
    const cancelBtn = el(
      "button",
      {
        type: "button",
        id: "classification-cancel-btn",
        className: "btn btn-sm",
        disabled: isSavingClassification,
        onClick: () => closeClassificationEditor({ restoreFocus: true }),
      },
      "取消",
    );

    editorContainerEl.replaceChildren(
      el(
        "div",
        { className: "classification-field" },
        el(
          "div",
          { className: "classification-field-head" },
          el("label", { className: "classification-field-label", for: "classification-category-input" }, "分类"),
          el("div", { className: "classification-field-tools" }, catCounterEl, catClearBtn),
        ),
        catInputEl,
        catSuggestionWrap,
      ),
      el(
        "div",
        { className: "classification-field" },
        el(
          "div",
          { className: "classification-field-head" },
          el("label", { className: "classification-field-label", for: "classification-tag-input" }, "标签"),
          el(
            "div",
            { className: "classification-field-tools" },
            el(
              "span",
              { className: draftTags.length > MAX_TAGS_COUNT ? "field-hint is-over" : "field-hint" },
              `${draftTags.length} / ${MAX_TAGS_COUNT}`,
            ),
            clearTagsBtn,
          ),
        ),
        draftTagsWrap.childNodes.length > 0 ? draftTagsWrap : null,
        el("div", { className: "tag-input-row" }, tagInputEl, addTagBtn),
        tagSuggestionWrap,
      ),
      errorEl,
      statusEl,
      el("div", { className: "classification-editor-actions" }, saveBtn, cancelBtn),
    );

    if (focusSelector) {
      const target = editorContainerEl.querySelector(focusSelector);
      if (target) target.focus();
    }
  }

  async function saveClassification() {
    if (isSavingClassification) return;
    if (draftTagInput.trim()) {
      const ok = addDraftTagsFromString(draftTagInput);
      if (!ok) {
        renderClassificationEditor({ focusSelector: "#classification-tag-input" });
        return;
      }
    }
    const validated = validateClassificationDraft(draftCategory, draftTags);
    if (validated.error) {
      editorError = validated.error;
      renderClassificationEditor();
      return;
    }

    isSavingClassification = true;
    state.classificationSaving = true;
    editorError = "";
    renderClassificationEditor();

    const saveSession = sessionSeq;
    const targetArticleId = article.id;
    try {
      const confirmed = await patchArticleClassification(targetArticleId, validated.category, validated.tags);
      if (saveSession !== sessionSeq || !state.authenticated || !state.article || state.article.id !== targetArticleId) {
        return;
      }
      isSavingClassification = false;
      state.classificationSaving = false;
      renderArticleTaxonomyDisplay("已保存");
      closeClassificationEditor({ restoreFocus: true });
      announce("已保存分类和标签");
    } catch (err) {
      if (saveSession !== sessionSeq) return;
      isSavingClassification = false;
      state.classificationSaving = false;
      if (err instanceof ApiError && err.status === 401) {
        handleUnauthorized();
        return;
      }
      if (err instanceof ApiError && err.status === 404) {
        editorError = "未找到这篇文章，可能已移除。";
      } else if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
        editorError = "分类或标签格式不符合要求，请检查后重试。";
      } else {
        editorError = "保存失败，草稿已保留，请重试。";
      }
      renderClassificationEditor();
      announce(editorError);
    }
  }

  async function ensureLibraryTaxonomyLoaded() {
    if (state.knownLibraryLoaded) return;
    const reqSession = sessionSeq;
    try {
      const data = await apiRequest("/api/library");
      if (reqSession !== sessionSeq || !state.authenticated) return;
      const list = Array.isArray(data && data.articles) ? data.articles : [];
      mergeKnownTaxonomy(list);
      state.knownLibraryLoaded = true;
      if (state.classificationEditorOpen && !isSavingClassification && state.article && state.article.id === article.id) {
        populateSuggestionChips();
      }
    } catch {
      // Non-blocking: editing still works with manual input even if suggestion fetch fails.
    }
  }

  editClassificationBtn.addEventListener("click", () => {
    if (state.classificationEditorOpen) {
      closeClassificationEditor({ restoreFocus: true });
      return;
    }
    draftCategory = getArticleCategory(article) || "";
    draftTags = [...getArticleTags(article)];
    draftTagInput = "";
    editorError = "";
    state.classificationEditorOpen = true;
    state.classificationDirty = false;
    closeActiveClassificationEditor = () => closeClassificationEditor({ restoreFocus: true });
    savedStatusEl.hidden = true;
    savedStatusEl.textContent = "";
    editorContainerEl.hidden = false;
    editClassificationBtn.setAttribute("aria-expanded", "true");
    renderClassificationEditor({ focusSelector: "#classification-category-input" });
    ensureLibraryTaxonomyLoaded();
  });

  const headerEl = el(
    "header",
    { className: "article-header" },
    metaEl,
    el("h1", { className: "article-title" }, article.title),
    taxonomyBarEl,
    editorContainerEl,
    jumpbar,
    progressWrapEl,
  );

  // === 2. Media & Side TOC Column ===
  const mediaCol = el("aside", { className: "media-col", "aria-label": "视频与章节导航" });

  if (videoUrl) {
    videoEl = el("video", {
      id: "source-video",
      className: "source-video",
      controls: true,
      playsinline: true,
      preload: "metadata",
      src: videoUrl,
      poster: frames[0] ? frames[0].url : null,
      "aria-label": "原视频播放器",
    });

    const stageEl = el("div", { className: "video-stage" }, videoEl);
    const runPending = () => {
      if (pendingSeek === null) return;
      const target = pendingSeek;
      const shouldPlay = pendingAutoplay;
      if (applySeek(target)) {
        pendingSeek = null;
        pendingAutoplay = false;
        syncTimeHighlights(target, { allowFollow: false });
        if (shouldPlay && videoEl.paused) {
          const p = videoEl.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      }
    };

    videoEl.addEventListener("loadedmetadata", runPending);
    videoEl.addEventListener("canplay", runPending);
    videoEl.addEventListener("seeked", () => syncTimeHighlights(videoEl.currentTime, { allowFollow: false }));

    let rafPending = false;
    videoEl.addEventListener("timeupdate", () => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        syncTimeHighlights(videoEl.currentTime, { allowFollow: true });
        rafPending = false;
      });
    });

    const fallbackMsg = el("p", { className: "video-missing", hidden: true }, "原片暂时无法播放，仍可查看字幕、关键帧与来源。");
    videoEl.addEventListener("error", () => {
      stageEl.hidden = true;
      fallbackMsg.hidden = false;
    });

    const copyLinkBtn = el(
      "button",
      {
        type: "button",
        id: "copy-time-link-btn",
        className: "btn btn-quiet btn-sm",
        onClick: async () => {
          const sec = Math.floor(videoEl ? videoEl.currentTime || currentTimeSnapshot : currentTimeSnapshot);
          const relUrl = articleUrl(article.id, sec);
          const fullUrl = new URL(relUrl, window.location.origin).href;
          window.history.replaceState({ articleId: article.id, timeSeconds: sec }, "", relUrl);
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              await navigator.clipboard.writeText(fullUrl);
              showBanner(`已复制 ${formatDuration(sec)} 时间戳链接。`);
            } else {
              showBanner(`链接已更新到 ${formatDuration(sec)}。`);
            }
          } catch {
            showBanner(`链接已更新到 ${formatDuration(sec)}。`);
          }
          announce(`已更新时间戳链接 ${formatDuration(sec)}`);
        },
      },
      iconSvg("link"),
      "复制时间链接",
    );

    const playStateEl = el(
      "div",
      { className: "play-state" },
      nowTimeEl,
      nowLabelEl,
      el("label", { className: "follow-label" }, followInputEl, "跟随"),
      copyLinkBtn,
    );

    const nowChapterEl = el("div", { className: "now-chapter", hidden: timedChapters.length === 0 }, nowTitleEl, nowSummaryEl);
    mediaCol.append(stageEl, fallbackMsg, playStateEl, nowChapterEl);
  } else {
    mediaCol.append(
      el("p", { className: "video-missing" }, "当前条目暂无原片，仍可查看字幕、画面证据与原始来源。"),
    );
  }

  // Desktop sticky side TOC
  const sideTocEl = el("nav", { className: "side-toc", "aria-label": "章节快速定位" });
  if (chapters.length > 0) {
    for (const ch of chapters) {
      const tocBtn = el(
        "button",
        {
          type: "button",
          className: "toc-item",
          dataset: ch.startSeconds !== null ? { seek: ch.startSeconds, toc: ch.index } : { toc: ch.index },
          onClick: () => {
            if (ch.startSeconds !== null) {
              seekTo(ch.startSeconds, { autoplay: false, updateUrl: true });
            }
            const targetChapter = document.getElementById(ch.id);
            if (targetChapter) {
              targetChapter.scrollIntoView({ behavior: "smooth", block: "center" });
              targetChapter.focus({ preventScroll: true });
            }
          },
        },
        el("span", { className: "toc-time" }, ch.startSeconds !== null ? formatDuration(ch.startSeconds) : String(ch.index).padStart(2, "0")),
        el("span", { className: "toc-title" }, ch.title),
      );
      tocButtons.push({ chapter: ch, btn: tocBtn });
      sideTocEl.append(tocBtn);
    }
    mediaCol.append(sideTocEl);
  }

  // === 3. Reading Column ===
  const readingCol = el("div", { className: "reading-col" });

  if (article.error) {
    readingCol.append(
      el(
        "div",
        { className: "article-notice is-error", role: "alert" },
        `处理失败（${article.error.stage} · ${article.error.code}）`,
      ),
    );
  }

  // 3.1 核心概括
  const summarySectionEl = el("section", { id: "sec-summary", className: "reading-section" });
  summarySectionEl.append(
    el(
      "div",
      { className: "section-head" },
      el("h2", { className: "section-heading" }, article.summary ? "核心概括" : "字幕摘录"),
      !isReviewed ? el("span", { className: "section-meta" }, article.summary ? "待人工复核" : "仅机器转录，未经人工复核") : null,
    ),
  );
  if (article.summary) {
    summarySectionEl.append(el("p", { className: "lede" }, article.summary));
    const claims = Array.isArray(article.claims) ? article.claims : [];
    if (claims.length > 0) {
      summarySectionEl.append(
        el(
          "div",
          { className: "takeaways" },
          el(
            "ol",
            { className: "takeaways-list" },
            ...claims.slice(0, 4).map((c) => el("li", null, c.text)),
          ),
        ),
      );
    }
  } else if (segments.length > 0) {
    const excerptText = segments
      .slice(0, 2)
      .map((s) => s.text)
      .join(" ");
    summarySectionEl.append(el("p", { className: "lede" }, excerptText));
  } else if (article.transcript_text) {
    summarySectionEl.append(el("p", { className: "lede" }, article.transcript_text.slice(0, 140)));
  } else {
    summarySectionEl.append(el("p", { className: "state-text" }, "暂无可用字幕内容。"));
  }
  readingCol.append(summarySectionEl);

  // 3.2 结构化摘要 & 精读全文
  let structuredSectionEl = null;
  if (article.body_markdown || (article.structured && typeof article.structured === "object")) {
    structuredSectionEl = el(
      "section",
      { id: "sec-structured", className: "reading-section" },
      el("div", { className: "section-head" }, el("h2", { className: "section-heading" }, "结构化摘要与全文")),
    );
    if (article.structured && typeof article.structured === "object") {
      const entries = Object.entries(article.structured).filter(([, v]) => typeof v === "string" && v.trim());
      if (entries.length > 0) {
        structuredSectionEl.append(
          el(
            "div",
            { className: "structured-grid" },
            ...entries.map(([k, v]) => el("div", { className: "structured-item" }, el("h3", null, k), el("p", null, v))),
          ),
        );
      }
    }
    if (article.body_markdown) {
      structuredSectionEl.append(renderMarkdown(article.body_markdown));
    }
    readingCol.append(structuredSectionEl);
  }

  // 3.3 章节（已审核章节 或 仅转录按实际时间段生成的字幕摘录导航）
  let chaptersSectionEl = null;
  if (chapters.length > 0) {
    const chList = el("div", { className: "chapters-list" });
    for (const ch of chapters) {
      const hasTime = ch.startSeconds !== null;
      const chBtn = el(
        "button",
        {
          type: "button",
          id: ch.id,
          className: "chapter-row",
          dataset: hasTime ? { seek: ch.startSeconds } : null,
          onClick: () => {
            chapterButtons.forEach(({ btn }) => btn.classList.remove("is-active"));
            chBtn.classList.add("is-active");
            if (hasTime) {
              seekTo(ch.startSeconds, { autoplay: false, updateUrl: true });
            }
            if (isTranscriptSlices && ch.segmentId !== null) {
              locateSegment(ch.segmentId, { seek: false });
            }
            announce(hasTime ? `已定位到 ${ch.title} ${formatDuration(ch.startSeconds)}` : ch.title);
          },
        },
        el("span", { className: "chapter-no" }, String(ch.index).padStart(2, "0")),
        el("span", { className: hasTime ? "chapter-time" : "chapter-time is-empty" }, hasTime ? formatDuration(ch.startSeconds) : "—"),
        el("span", { className: "chapter-body" }, el("span", { className: "chapter-title" }, ch.title), el("span", { className: "chapter-text" }, ch.text)),
      );
      chapterButtons.push({ chapter: ch, btn: chBtn });
      chList.append(chBtn);
    }

    chaptersSectionEl = el(
      "section",
      { id: "sec-chapters", className: "reading-section" },
      el(
        "div",
        { className: "section-head" },
        el("h2", { className: "section-heading" }, isTranscriptSlices ? "时间段导航（字幕摘录）" : "章节"),
        el("span", { className: "section-meta" }, `${chapters.length} 段`),
      ),
      chList,
    );
    readingCol.append(chaptersSectionEl);
  }

  // 3.4 核心观点（含原文引文直跳与画面证据）
  let claimsSectionEl = null;
  if (isReviewed && Array.isArray(article.claims) && article.claims.length > 0) {
    const claimsList = el("div", { className: "claims-list" });
    article.claims.forEach((claim, idx) => {
      const refs = claim.evidence || {};
      const segIds = Array.isArray(refs.segment_ids) ? refs.segment_ids : [];
      const frmIds = Array.isArray(refs.frame_ids) ? refs.frame_ids : [];

      const proofsWrap = el("div", { className: "claim-proofs" });
      for (const sid of segIds) {
        const seg = segmentMap.get(sid);
        if (!seg) continue;
        proofsWrap.append(
          el(
            "button",
            {
              type: "button",
              className: "proof-btn",
              dataset: { jumpSegment: sid, seek: seg.start },
              onClick: () => locateSegment(sid, { seek: true }),
            },
            el("span", { className: "proof-time" }, formatDuration(seg.start)),
            el("span", { className: "proof-quote" }, seg.text),
          ),
        );
      }

      const refBtns = el("div", { className: "claim-refs" });
      for (const sid of segIds) {
        const seg = segmentMap.get(sid);
        const timeLabel = seg ? formatDuration(seg.start) : `#${sid}`;
        refBtns.append(
          el(
            "button",
            {
              type: "button",
              className: "ref-btn",
              dataset: seg ? { jumpSegment: sid, seek: seg.start } : { jumpSegment: sid },
              onClick: () => locateSegment(sid, { seek: true }),
            },
            `展开字幕 ${timeLabel}`,
          ),
        );
      }
      for (const fid of frmIds) {
        const frame = frameMap.get(fid);
        const timeLabel = frame ? formatDuration(frame.seconds) : fid;
        refBtns.append(
          el(
            "button",
            {
              type: "button",
              className: "ref-btn",
              dataset: frame ? { jumpFrame: fid, seek: frame.seconds } : { jumpFrame: fid },
              onClick: () => locateFrame(fid, { seek: true }),
            },
            `查看画面 ${timeLabel}`,
          ),
        );
      }

      claimsList.append(
        el(
          "article",
          { className: "claim-card" },
          el(
            "div",
            { className: "claim-head" },
            el("span", { className: "claim-no" }, String(idx + 1).padStart(2, "0")),
            el("p", { className: "claim-text" }, claim.text),
          ),
          proofsWrap.childNodes.length ? proofsWrap : null,
          refBtns.childNodes.length ? refBtns : null,
        ),
      );
    });

    claimsSectionEl = el(
      "section",
      { id: "sec-points", className: "reading-section" },
      el("div", { className: "section-head" }, el("h2", { className: "section-heading" }, "核心观点")),
      claimsList,
    );
    readingCol.append(claimsSectionEl);
  }

  // 3.5 思维导图（仅明确结构数据时启用，默认收起）
  const mindmapTree = buildMindmapTree(article);
  if (mindmapTree) {
    readingCol.append(renderMindmapSection(mindmapTree));
  }

  // 3.6 画面证据（关键帧）
  const framesSectionEl = el("section", { id: "sec-frames-section", className: "reading-section" });
  if (frames.length > 0) {
    const framesList = el("div", { className: "frames-list" });
    for (const frame of frames) {
      const timeText = formatDuration(frame.seconds);
      framesList.append(
        el(
          "figure",
          {
            className: "frame-figure",
            tabindex: "-1",
            dataset: { frameId: frame.id },
          },
          el("img", {
            className: "frame-img",
            src: frame.url,
            alt: `关键帧 ${timeText}`,
            loading: "lazy",
          }),
          el(
            "figcaption",
            { className: "frame-caption" },
            el("span", null, timeText),
            videoUrl
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "jump-link",
                    dataset: { seek: frame.seconds },
                    onClick: () => seekTo(frame.seconds, { autoplay: false, updateUrl: true }),
                  },
                  "跳到原片",
                )
              : null,
          ),
        ),
      );
    }

    framesDetailsEl = el(
      "details",
      { id: "sec-frames", className: "disclosure", open: !isReviewed },
      el(
        "summary",
        { className: "disclosure-summary" },
        el("span", { className: "disclosure-label" }, iconSvg("chevron", "chevron-icon"), "画面证据"),
        el("span", { className: "disclosure-count" }, `${frames.length} 张`),
      ),
      el("div", { className: "disclosure-body" }, framesList),
    );
    framesSectionEl.append(framesDetailsEl);
  } else {
    framesSectionEl.append(
      el("div", { className: "section-head" }, el("h2", { className: "section-heading" }, "画面证据")),
      el("p", { className: "state-text" }, "当前条目暂无关键帧。"),
    );
  }
  readingCol.append(framesSectionEl);

  // 3.7 完整字幕（含长字幕关键词过滤与快速定位）
  const transcriptSectionEl = el("section", { id: "sec-transcript-section", className: "reading-section" });
  if (segments.length > 0 || article.transcript_text) {
    const bodyChildren = [];
    if (segments.length > 0) {
      filterInputEl = el("input", {
        id: "transcript-filter",
        className: "transcript-filter",
        type: "search",
        placeholder: "筛选字幕关键词…",
        "aria-label": "筛选字幕关键词",
        onInput: () => applyTranscriptFilter(filterInputEl.value),
      });
      filterStatusEl = el("span", { id: "transcript-filter-status", className: "filter-status" }, `共 ${segments.length} 条`);
      const locateCurrentBtn = videoUrl
        ? el(
            "button",
            {
              type: "button",
              className: "btn btn-sm",
              onClick: () => {
                const seg = findActiveSegment(videoEl ? videoEl.currentTime : currentTimeSnapshot);
                if (seg) locateSegment(seg.id, { seek: false });
              },
            },
            "定位当前",
          )
        : null;

      bodyChildren.push(el("div", { className: "transcript-tools" }, filterInputEl, filterStatusEl, locateCurrentBtn));

      const segList = el("div", { className: "segments-list", role: "list" });
      for (const seg of segments) {
        const timeText = formatDuration(seg.start);
        const rowBtn = el(
          "button",
          {
            type: "button",
            className: "segment-row",
            role: "listitem",
            dataset: { segmentId: seg.id, seek: seg.start },
            onClick: () => {
              clearEvidenceHighlights();
              rowBtn.classList.add("is-highlighted");
              seekTo(seg.start, { autoplay: false, updateUrl: true });
              announce(`已跳到字幕 ${timeText}`);
            },
          },
          el("span", { className: "segment-time" }, timeText),
          el("span", { className: "segment-text" }, seg.text),
        );
        segmentButtons.push({ segment: seg, btn: rowBtn });
        segList.append(rowBtn);
      }
      bodyChildren.push(segList);
    } else {
      bodyChildren.push(el("p", { className: "chapter-text" }, article.transcript_text));
    }

    transcriptDetailsEl = el(
      "details",
      { id: "sec-transcript", className: "disclosure", open: !isReviewed },
      el(
        "summary",
        { className: "disclosure-summary" },
        el("span", { className: "disclosure-label" }, iconSvg("chevron", "chevron-icon"), "完整字幕"),
        segments.length > 0 ? el("span", { className: "disclosure-count" }, `${segments.length} 条`) : null,
      ),
      el("div", { className: "disclosure-body" }, ...bodyChildren),
    );
    transcriptSectionEl.append(transcriptDetailsEl);
  } else {
    transcriptSectionEl.append(
      el("div", { className: "section-head" }, el("h2", { className: "section-heading" }, "完整字幕")),
      el("p", { className: "state-text" }, "暂无可用字幕。"),
    );
  }
  readingCol.append(transcriptSectionEl);

  // 3.8 原始来源
  const sourceDl = el("dl", { className: "source-dl" });
  if (article.source && article.source.author) {
    sourceDl.append(el("dt", null, "作者"), el("dd", null, article.source.author));
  }
  sourceDl.append(el("dt", null, "来源"), el("dd", null, article.source?.platform === "douyin" ? "抖音" : "本地导入"));
  if (durText) {
    sourceDl.append(el("dt", null, "时长"), el("dd", null, durText));
  }
  if (article.source && article.source.description) {
    sourceDl.append(el("dt", null, "简介"), el("dd", null, article.source.description));
  }
  if (sourceHref) {
    sourceDl.append(
      el("dt", null, "原链接"),
      el("dd", null, el("a", { href: sourceHref, target: "_blank", rel: "noopener noreferrer" }, "查看原作 ↗")),
    );
  }
  const sourceSectionEl = el(
    "section",
    { id: "sec-source", className: "reading-section" },
    el("div", { className: "section-head" }, el("h2", { className: "section-heading" }, "原始来源")),
    sourceDl,
  );
  readingCol.append(sourceSectionEl);

  // Populate header quick jumpbar
  if (chaptersSectionEl) {
    jumpbar.append(el("button", { type: "button", className: "jump-link", onClick: () => scrollToSection(chaptersSectionEl) }, "章节"));
  }
  if (claimsSectionEl) {
    jumpbar.append(el("button", { type: "button", className: "jump-link", onClick: () => scrollToSection(claimsSectionEl) }, "核心观点"));
  }
  if (framesDetailsEl) {
    jumpbar.append(el("button", { type: "button", className: "jump-link", onClick: () => scrollToSection(framesDetailsEl, true) }, "画面证据"));
  }
  if (transcriptDetailsEl) {
    jumpbar.append(el("button", { type: "button", className: "jump-link", onClick: () => scrollToSection(transcriptDetailsEl, true) }, "完整字幕"));
  }
  if (sourceHref) {
    jumpbar.append(el("a", { className: "jump-link", href: sourceHref, target: "_blank", rel: "noopener noreferrer" }, "原作 ↗"));
  }

  // 3.9 Bottom Action Bar (Toggle Read/Unread, Download SRT, Download Obsidian ZIP)
  const feedbackEl = el("span", { className: "action-feedback", "aria-live": "polite" });
  const readBtn = el(
    "button",
    {
      type: "button",
      id: "mark-read-btn",
      className: article.read ? "btn" : "btn btn-primary",
      "aria-pressed": article.read ? "true" : "false",
    },
    article.read ? iconSvg("check") : null,
    article.read ? "标为未读" : "标为已读",
  );

  function syncArticleReadControls() {
    const isRead = Boolean(article.read);
    articleReadStatusEl.textContent = isRead ? "已读" : "未读";
    articleReadStatusEl.className = isRead ? "status-tag is-read" : "status-tag is-unread";
    articleReadStatusEl.dataset.readState = isRead ? "read" : "unread";
    readBtn.disabled = false;
    readBtn.className = isRead ? "btn" : "btn btn-primary";
    readBtn.setAttribute("aria-pressed", isRead ? "true" : "false");
    readBtn.replaceChildren(...(isRead ? [iconSvg("check"), "标为未读"] : ["标为已读"]));
  }

  readBtn.addEventListener("click", async () => {
    const nextRead = !article.read;
    readBtn.disabled = true;
    readBtn.textContent = "更新中…";
    feedbackEl.textContent = "";
    feedbackEl.classList.remove("is-error");
    try {
      const res = await patchArticleRead(article.id, nextRead);
      syncArticleReadControls();
      announce(res.read ? "已标记为已读" : "已标记为未读");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleUnauthorized();
        return;
      }
      syncArticleReadControls();
      feedbackEl.textContent = "更新已读状态失败，请重试。";
      feedbackEl.classList.add("is-error");
    }
  });

  const actionsBar = el("div", { className: "article-actions" }, readBtn);
  if (srtUrl) {
    actionsBar.append(
      el(
        "a",
        {
          id: "download-srt-link",
          className: "btn",
          href: srtUrl,
          download: `douyin-${article.id}.srt`,
        },
        iconSvg("download"),
        "下载 SRT",
      ),
    );
  }
  if (article.stage === "material_ready") {
    actionsBar.append(
      el(
        "a",
        {
          id: "download-zip-link",
          className: "btn",
          href: `/api/exports/${encodeURIComponent(article.id)}`,
          download: `douyin-${article.id}.zip`,
        },
        iconSvg("download"),
        "下载 Obsidian ZIP",
      ),
    );
  }
  actionsBar.append(feedbackEl);
  readingCol.append(actionsBar);

  // Assemble full article shell
  mainEl.replaceChildren(
    el(
      "article",
      { className: "article-shell" },
      headerEl,
      el("div", { className: "article-body-grid" }, mediaCol, readingCol),
    ),
  );

  // If URL had ?t=SECONDS, queue seek now that DOM and video are mounted
  if (typeof state.pendingTimeSeconds === "number") {
    const initialT = state.pendingTimeSeconds;
    state.pendingTimeSeconds = null;
    seekTo(initialT, { autoplay: false, updateUrl: false });
  }
}

function render() {
  renderTopbar();
  if (state.view === "login") {
    renderLogin();
  } else if (state.view === "today") {
    renderToday();
  } else if (state.view === "article") {
    renderArticle();
  } else {
    mainEl.replaceChildren(
      el("div", { className: "narrow" }, el("section", { className: "state-block" }, el("p", { className: "state-text" }, "加载中…"))),
    );
  }
}

// --- Boot & events ---

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    lastResumeTriggerAt = 0;
    return;
  }
  if (document.visibilityState === "visible") {
    handleResumeRefresh("visibilitychange");
  }
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    handleResumeRefresh("pageshow");
  }
});

window.addEventListener("pagehide", () => {
  lastResumeTriggerAt = 0;
});

window.addEventListener("focus", () => {
  handleResumeRefresh("focus");
});

window.addEventListener("popstate", () => {
  if (!state.authenticated) return;
  const { articleId, timeSeconds, filter, scope, categoryFilter, tagFilter } = parseLocationParams();
  state.listScope = scope;
  state.todayFilter = filter;
  state.categoryFilter = categoryFilter;
  state.tagFilter = tagFilter;
  state.visibleCount = LIST_PAGE_SIZE;
  if (articleId) {
    loadArticle(articleId, { pushHistory: false, timeSeconds });
  } else {
    loadToday();
  }
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.view === "today" && state.confirmDeleteId && !state.deletingArticleId) {
    event.preventDefault();
    closeDeleteConfirm();
  } else if (
    event.key === "Escape" &&
    state.view === "article" &&
    state.classificationEditorOpen &&
    !state.classificationSaving &&
    typeof closeActiveClassificationEditor === "function"
  ) {
    event.preventDefault();
    closeActiveClassificationEditor();
  }
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === "shell-updated" && typeof data.version === "string" && data.version !== SHELL_VERSION) {
      pendingShellReload = true;
      maybeApplyPendingShellReload();
      return;
    }
    if (data.type !== "open-url" || typeof data.url !== "string") return;
    const parsed = new URL(data.url, window.location.origin);
    if (parsed.origin !== window.location.origin) return;
    const { articleId, timeSeconds, filter, scope, categoryFilter, tagFilter } = parseLocationParams(parsed.search);
    state.listScope = scope;
    state.todayFilter = filter;
    state.categoryFilter = categoryFilter;
    state.tagFilter = tagFilter;
    state.visibleCount = LIST_PAGE_SIZE;
    if (state.authenticated) {
      if (articleId) {
        loadArticle(articleId, { pushHistory: true, timeSeconds });
      } else {
        goHome({ pushHistory: true });
      }
    } else if (articleId) {
      state.pendingArticleId = articleId;
      state.pendingTimeSeconds = timeSeconds;
    }
  });
}

async function boot() {
  render();
  const { articleId, timeSeconds, filter, scope, categoryFilter, tagFilter } = parseLocationParams();
  state.listScope = scope;
  state.todayFilter = filter;
  state.categoryFilter = categoryFilter;
  state.tagFilter = tagFilter;
  try {
    await apiRequest("/api/session");
    sessionSeq += 1;
    state.authenticated = true;
    preparePush();
    if (articleId) {
      await loadArticle(articleId, { pushHistory: false, timeSeconds });
    } else {
      await loadToday();
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      state.pendingArticleId = articleId;
      state.pendingTimeSeconds = timeSeconds;
      state.view = "login";
      render();
      return;
    }
    state.view = "login";
    showBanner("无法连接服务，请稍后重试。", true);
    render();
  }
}

boot();
