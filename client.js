(() => {
  // src/client/rt.js
  var binding = { React: void 0, h: void 0 };
  function initRt(React2) {
    if (React2 === void 0 || React2 === null || typeof React2.createElement !== "function") {
      throw new Error('protocol-reader: require("react") did not return a React instance');
    }
    binding.React = React2;
    binding.h = React2.createElement;
  }
  var React = new Proxy({}, {
    get(_target, key) {
      if (binding.React === void 0) {
        throw new Error("protocol-reader: React was used before initRt() ran");
      }
      return binding.React[key];
    },
    has(_target, key) {
      return binding.React !== void 0 && key in binding.React;
    }
  });
  function h(...args) {
    if (binding.h === void 0) {
      throw new Error("protocol-reader: h() was used before initRt() ran");
    }
    return binding.h(...args);
  }

  // src/client/constants.js
  var IMPL_ID = "@local/dsh-protocol-reader";
  var KIND = "protocol-reader";
  var PREFIX = "/protocol-reader";
  var CLAIMED_EXT = /\.(pdf|docx|doc)$/i;
  var FILE_ADDRESS_PREFIX = "dsh-resource://file/";
  var PAGE_GAP = 12;
  var COLUMN_INSET = 16;
  var ZOOM_MIN = 0.35;
  var ZOOM_MAX = 4;

  // src/client/api.js
  var api = (() => {
    const token = typeof window !== "undefined" && window.__PROTOCOL_READER__ && window.__PROTOCOL_READER__.token || "";
    const headers = token ? { "x-pr-token": token } : {};
    async function get(path, params, signal) {
      const url = new URL(PREFIX + path, window.location.origin);
      for (const entry of Object.entries(params || {})) {
        const key = entry[0];
        const value = entry[1];
        if (value !== void 0 && value !== null && value !== "") url.searchParams.set(key, String(value));
      }
      const res = await fetch(url.toString(), { headers, signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    async function fetchAuthed(url, options) {
      const merged = Object.assign({}, options);
      merged.headers = { ...headers, ...options && options.headers || {} };
      return await fetch(url, merged);
    }
    function pageUrl(address, page, dpi) {
      const url = new URL(PREFIX + "/api/page", window.location.origin);
      url.searchParams.set("address", address);
      url.searchParams.set("p", String(page));
      url.searchParams.set("dpi", String(Math.round(dpi)));
      return url.toString();
    }
    function rawUrl(address) {
      const url = new URL(PREFIX + "/api/raw", window.location.origin);
      url.searchParams.set("address", address);
      return url.toString();
    }
    async function postJson(path, body, signal) {
      const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body === void 0 ? {} : body),
        signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    async function postStream(path, body, onEvent, signal) {
      const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
        body: JSON.stringify(body === void 0 ? {} : body),
        signal
      });
      if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (; ; ) {
        const step = await reader.read();
        if (step.done) break;
        buffer += decoder.decode(step.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "") continue;
            try {
              onEvent(JSON.parse(payload));
            } catch {
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    }
    return { get, postJson, postStream, pageUrl, rawUrl, fetchAuthed, token };
  })();

  // src/client/sources.js
  var MODEL_CACHE = /* @__PURE__ */ new Map();
  var MODEL_LIMIT = 300;
  var PINNED_MODELS = /* @__PURE__ */ new Set();
  var MODEL_PENDING = /* @__PURE__ */ new Map();
  var SCROLL_MEMORY = /* @__PURE__ */ new Map();
  var SELECTION_CACHE = /* @__PURE__ */ new Map();
  var SOURCES = /* @__PURE__ */ new Map();
  var SOURCE_LIMIT = 2;
  var PDFJS = void 0;
  var PDFJS_PENDING = void 0;
  function loadPdfjs() {
    if (PDFJS !== void 0) return Promise.resolve(PDFJS);
    if (PDFJS_PENDING !== void 0) return PDFJS_PENDING;
    PDFJS_PENDING = (async () => {
      const existing = window.__PROTOCOL_READER_PDFJS__;
      if (existing !== void 0) {
        PDFJS = existing;
        return existing;
      }
      const response = await api.fetchAuthed(new URL(PREFIX + "/api/chunk", window.location.origin).toString());
      if (!response.ok) throw new Error("HTTP " + response.status);
      const source = await response.text();
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = url;
          script.async = true;
          const timer = setTimeout(() => reject(new Error("pdf.js chunk timed out")), 3e4);
          script.onload = () => {
            clearTimeout(timer);
            resolve();
          };
          script.onerror = () => {
            clearTimeout(timer);
            reject(new Error("pdf.js chunk failed to evaluate"));
          };
          document.head.appendChild(script);
        });
      } finally {
        URL.revokeObjectURL(url);
      }
      const loaded = window.__PROTOCOL_READER_PDFJS__;
      if (loaded === void 0) throw new Error("pdf.js chunk loaded but registered nothing");
      PDFJS = loaded;
      report("pdfjs-loaded", new Error(JSON.stringify(loaded.info || {})));
      return loaded;
    })().catch((error) => {
      PDFJS_PENDING = void 0;
      report("pdfjs-load", error);
      throw error;
    });
    return PDFJS_PENDING;
  }
  async function openHostSource(address) {
    let reply;
    try {
      reply = await api.get("/api/doc", { address });
    } catch (error) {
      return { status: "error", message: String(error && error.message ? error.message : error) };
    }
    if (reply.status !== "ready" || reply.doc === void 0) return { status: reply.status, progress: reply.progress, error: reply.error, converted: reply.converted };
    const doc = reply.doc;
    return {
      kind: "host",
      docId: doc.docId,
      pages: doc.pages,
      pageSizes: doc.pageSizes,
      outline: doc.outline,
      stats: doc.stats,
      bodyFontSize: doc.bodyFontSize,
      hasTextLayer: doc.hasTextLayer,
      fileName: doc.fileName,
      cache: doc.cache,
      converted: reply.converted,
      async pageModel(page, signal) {
        const answer = await api.get("/api/model", { address, pages: page }, signal);
        const model = answer && answer.pages && answer.pages[0];
        if (model === void 0) throw new Error("page model unavailable");
        return model;
      },
      async pageImage(page, dpi) {
        const response = await api.fetchAuthed(api.pageUrl(address, page, dpi));
        if (!response.ok) throw new Error("HTTP " + response.status);
        const blob = await response.blob();
        return { url: URL.createObjectURL(blob), bytes: blob.size };
      },
      async search(query, limit, options = {}, signal) {
        return await api.get("/api/search", {
          address,
          q: query,
          limit,
          case: options.caseSensitive ? 1 : 0,
          regex: options.regex ? 1 : 0,
          word: options.wholeWord ? 1 : 0
        }, signal);
      },
      dispose() {
      }
    };
  }
  async function openBrowserSource(address, onProgress) {
    const pdfjs = await loadPdfjs();
    const response = await api.fetchAuthed(api.rawUrl(address));
    if (!response.ok) throw new Error("HTTP " + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (onProgress !== void 0) onProgress({ stage: "parsing", bytes: bytes.length });
    const document2 = await pdfjs.open(bytes, {
      onProgress: (progress) => {
        if (onProgress !== void 0 && progress && progress.total > 0) {
          onProgress({ stage: "parsing", loaded: progress.loaded, total: progress.total });
        }
      }
    });
    const pageSizes = await document2.pageSizes();
    const outline = await document2.outline();
    const total = document2.pages;
    return {
      kind: "browser",
      docId: "pdfjs-" + total + "-" + (bytes.length || 0),
      pages: total,
      pageSizes,
      outline,
      stats: { words: 0, blocks: 0, headings: outline.length },
      bodyFontSize: 10.5,
      hasTextLayer: true,
      fileName: String(address).split("/").pop(),
      converted: false,
      async pageModel(page) {
        return await document2.model(page);
      },
      async pageImage(page, dpi) {
        return await document2.render(page, dpi);
      },
      async search(query, limit, options = {}, signal) {
        const needle = String(query === void 0 || query === null ? "" : query);
        let pattern = needle;
        if (options.regex !== true) {
          pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (options.wholeWord === true) pattern = `(?<![\\w])${pattern}(?![\\w])`;
        }
        let expression;
        try {
          expression = new RegExp(pattern, options.caseSensitive === true ? "g" : "gi");
        } catch (error) {
          return { hits: [], total: 0, truncated: false, error: "bad-regex", message: String(error && error.message ? error.message : error) };
        }
        const hits = [];
        let count = 0;
        for (let page = 1; page <= total; page += 1) {
          if (signal !== void 0 && signal.aborted) throw Object.assign(new Error("search aborted"), { name: "AbortError" });
          const model = await document2.model(page);
          if (signal !== void 0 && signal.aborted) throw Object.assign(new Error("search aborted"), { name: "AbortError" });
          const words = Array.isArray(model.words) ? model.words : [];
          const text = words.map((word) => word.t).join(" ");
          if (text === "") continue;
          expression.lastIndex = 0;
          let perPage = 0;
          let match = expression.exec(text);
          while (match !== null) {
            if (match[0] === "") {
              expression.lastIndex += 1;
              match = expression.exec(text);
              continue;
            }
            count += 1;
            if (hits.length < limit && perPage < 60) {
              const start = match.index;
              const end = start + match[0].length;
              const from = Math.max(0, start - 40);
              const to = Math.min(text.length, end + 60);
              hits.push({
                page,
                start,
                end,
                text: match[0],
                snippet: `${from > 0 ? "\u2026" : ""}${text.slice(from, to)}${to < text.length ? "\u2026" : ""}`
              });
              perPage += 1;
            }
            match = expression.exec(text);
          }
          if (hits.length >= limit) break;
        }
        return { hits, total: count, truncated: count > hits.length };
      },
      dispose() {
        try {
          document2.destroy();
        } catch {
        }
      }
    };
  }
  function rememberSource(key, source) {
    SOURCES.delete(key);
    SOURCES.set(key, source);
    while (SOURCES.size > SOURCE_LIMIT) {
      const oldestKey = SOURCES.keys().next().value;
      const evicted = SOURCES.get(oldestKey);
      SOURCES.delete(oldestKey);
      try {
        if (evicted !== void 0 && typeof evicted.dispose === "function") evicted.dispose();
      } catch (error) {
        report("source-dispose", error);
      }
    }
  }
  async function openSource(address, preference, onProgress) {
    const cacheKey = address + "|" + preference;
    const cached = SOURCES.get(cacheKey);
    if (cached !== void 0) {
      rememberSource(cacheKey, cached);
      return cached;
    }
    const isPdf = /\.pdf$/i.test(address);
    if (preference === "browser") {
      if (!isPdf) return { status: "unsupported-format", message: "pdf.js \u53EA\u80FD\u6E32\u67D3 PDF" };
      const source = await openBrowserSource(address, onProgress);
      rememberSource(cacheKey, source);
      return source;
    }
    const host = await openHostSource(address);
    if (host.status === void 0) {
      rememberSource(cacheKey, host);
      return host;
    }
    const fallBack = preference === "auto" && isPdf && (host.status === "unsupported-format" || host.status === "converter-unavailable" || host.status === "conversion-failed" || host.status === "failed" || host.status === "error");
    if (fallBack) {
      report("renderer-fallback", new Error(`host model unusable (${host.status}), using pdf.js`));
      const source = await openBrowserSource(address, onProgress);
      rememberSource(cacheKey, source);
      return source;
    }
    return host;
  }
  function rememberModel(key, model) {
    MODEL_CACHE.delete(key);
    MODEL_CACHE.set(key, model);
    while (MODEL_CACHE.size > MODEL_LIMIT) {
      let evicted = false;
      for (const candidate of MODEL_CACHE.keys()) {
        if (PINNED_MODELS.has(candidate)) continue;
        MODEL_CACHE.delete(candidate);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }
  function touchModel(key) {
    const model = MODEL_CACHE.get(key);
    if (model === void 0) return void 0;
    MODEL_CACHE.delete(key);
    MODEL_CACHE.set(key, model);
    return model;
  }
  function loadPageModel(source, page, signal) {
    const key = `${source.kind}:${source.docId}:${page}`;
    const cached = touchModel(key);
    if (cached !== void 0) return Promise.resolve(cached);
    const pending = MODEL_PENDING.get(key);
    if (pending !== void 0) return pending;
    const task = source.pageModel(page, signal).then((model) => {
      rememberModel(key, model);
      return model;
    }).finally(() => {
      MODEL_PENDING.delete(key);
    });
    MODEL_PENDING.set(key, task);
    return task;
  }

  // src/client/diagnostics.js
  var REPORTED = /* @__PURE__ */ new Set();
  function report(kind, error, extra) {
    const message = error && error.message ? String(error.message) : String(error);
    const key = kind + "|" + message;
    if (REPORTED.has(key) || REPORTED.size > 40) return;
    REPORTED.add(key);
    const payload = {
      kind,
      message,
      stack: error && error.stack ? String(error.stack).slice(0, 4e3) : void 0,
      extra: extra === void 0 ? void 0 : String(extra).slice(0, 2e3),
      location: typeof window !== "undefined" && window.location ? window.location.href : void 0,
      ua: typeof navigator !== "undefined" ? navigator.userAgent : void 0,
      time: Date.now()
    };
    try {
      console.error("[protocol-reader]", kind, payload);
    } catch {
    }
    try {
      api.fetchAuthed(PREFIX + "/api/log", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(() => void 0);
    } catch {
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("error", (event) => report("window-error", event.error || event.message));
    window.addEventListener("unhandledrejection", (event) => report("unhandled-rejection", event.reason));
  }
  function resourceStats() {
    const sources = [];
    for (const [key, source] of SOURCES) sources.push({ key: key.split("|").pop(), kind: source.kind, pages: source.pages });
    return {
      sources,
      sourceLimit: SOURCE_LIMIT,
      models: MODEL_CACHE.size,
      modelLimit: MODEL_LIMIT,
      pinned: PINNED_MODELS.size,
      selectionCache: SELECTION_CACHE.size,
      pdfjsLoaded: PDFJS !== void 0
    };
  }
  function reportStats(label) {
    let body;
    try {
      body = JSON.stringify({
        kind: "stats",
        message: label,
        extra: JSON.stringify(resourceStats()),
        time: Date.now()
      });
    } catch {
      return;
    }
    try {
      api.fetchAuthed(PREFIX + "/api/log", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: true
      }).catch(() => void 0);
    } catch {
    }
  }
  var LAYOUT_REPORTED = { done: false };
  function ensureStyles() {
    if (typeof document === "undefined") return;
    const id = "protocol-reader-styles";
    const css = [
      ".pr-text-layer span::selection { background: transparent; color: transparent; }",
      ".pr-text-layer span::-moz-selection { background: transparent; color: transparent; }",
      ".pr-text-layer::selection { background: transparent; }",
      // Buttons carry their chrome in CSS rather than inline styles: hover and
      // focus cannot be expressed inline, and a per-button border made every
      // control look permanently "selected".
      ".pr-btn { appearance: none; border: 1px solid transparent; background: transparent; color: inherit; border-radius: 6px; font: inherit; font-size: 12px; line-height: 20px; padding: 2px 8px; cursor: pointer; transition: background-color .12s ease, border-color .12s ease; }",
      ".pr-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }",
      ".pr-btn:active:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.24)); }",
      // The mouse must not leave a ring behind; the keyboard must still show one.
      ".pr-btn:focus { outline: none; }",
      ".pr-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4c8bf5); outline-offset: 1px; }",
      ".pr-btn:disabled { opacity: .45; cursor: default; }",
      // An "on" toggle has to be unmistakable at a glance: tint plus an inset
      // ring plus weight, because a subtle tint alone disappears on some themes.
      ".pr-btn--active { background: var(--dsw-alias-bg-layer-2, rgba(64,120,200,.30)); border-color: var(--dsw-alias-brand-primary, #4c8bf5); box-shadow: inset 0 0 0 1px var(--dsw-alias-brand-primary, rgba(76,139,245,.85)); font-weight: 700; }",
      ".pr-btn--active:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(64,120,200,.40)); }",
      // Scoped to the reader so the rest of the shell keeps its own focus styling.
      ".pr-root button:focus { outline: none; }",
      ".pr-root button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4c8bf5); outline-offset: 1px; }"
    ].join("\n");
    const existing = document.getElementById(id);
    if (existing !== null) {
      if (existing.textContent !== css) existing.textContent = css;
      return;
    }
    const tag = document.createElement("style");
    tag.id = id;
    tag.textContent = css;
    document.head.appendChild(tag);
  }

  // src/client/state.js
  var SIDEBAR = null;
  function setSidebar(value) {
    SIDEBAR = value;
  }
  var ACTIVE_READER = { current: null };

  // src/client/utils.js
  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }
  function parseFileAddress(address) {
    if (typeof address !== "string" || !address.startsWith(FILE_ADDRESS_PREFIX)) return void 0;
    const end = address.search(/[?#]/);
    const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? void 0 : end);
    const parts = body.split("/");
    const scope = parts.shift();
    if (scope === "session") {
      const id = parts.shift();
      if (!id || parts.length === 0) return void 0;
      return { scope, sessionId: decodeSegment(id), path: parts.map(decodeSegment).join("/") };
    }
    if (scope === "absolute") {
      const unc = parts[0] === "" && parts.length > 1;
      const segments = (unc ? parts.slice(1) : parts).map(decodeSegment);
      if (segments.length === 0 || segments[0] === "") return void 0;
      if (unc) return { scope, path: `//${segments.join("/")}` };
      return { scope, path: /^[A-Za-z]:$/.test(segments[0]) ? segments.join("/") : `/${segments.join("/")}` };
    }
    return void 0;
  }
  function titleOf(address) {
    const text = String(address);
    const name = text.slice(text.lastIndexOf("/") + 1);
    if (!name) return text;
    return decodeSegment(name);
  }
  function sx() {
    const out = {};
    for (let index = 0; index < arguments.length; index += 1) {
      const part = arguments[index];
      if (part) Object.assign(out, part);
    }
    return out;
  }
  var clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  function buildOutlineTree(rows) {
    const roots = [];
    const stack = [];
    for (const row of rows) {
      const node = { title: row.title, page: row.page, level: row.level, children: [] };
      while (stack.length > 0 && stack[stack.length - 1].level >= row.level) stack.pop();
      if (stack.length === 0) roots.push(node);
      else stack[stack.length - 1].children.push(node);
      stack.push(node);
    }
    return roots;
  }
  function mergeRectRows(boxes) {
    const selected = boxes.filter((box) => Array.isArray(box) && box.length === 4);
    if (selected.length === 0) return [];
    const ordered = [...selected].sort((left, right) => left[1] - right[1] || left[0] - right[0]);
    const rows = [];
    for (const box of ordered) {
      const height = Math.max(4e-3, box[3] - box[1]);
      const row = rows.find((candidate) => Math.abs(candidate.top - box[1]) <= height * 0.55);
      if (row === void 0) {
        rows.push({ top: box[1], bottom: box[3], left: box[0], right: box[2] });
      } else {
        row.top = Math.min(row.top, box[1]);
        row.bottom = Math.max(row.bottom, box[3]);
        row.left = Math.min(row.left, box[0]);
        row.right = Math.max(row.right, box[2]);
      }
    }
    rows.sort((left, right) => left.top - right.top);
    for (let index = 0; index < rows.length - 1; index += 1) {
      const current = rows[index];
      const next = rows[index + 1];
      if (current.bottom > next.top) {
        const edge = (current.bottom + next.top) / 2;
        current.bottom = edge;
        next.top = edge;
      }
    }
    return rows.map((row) => [row.left, row.top, row.right, row.bottom]);
  }
  function normalizeTokens(text) {
    return String(text === void 0 || text === null ? "" : text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((token) => token !== "");
  }
  function headingOffset(words, title) {
    if (!Array.isArray(words) || words.length === 0) return void 0;
    const wanted = normalizeTokens(title);
    if (wanted.length === 0) return void 0;
    const flat = [];
    for (let index = 0; index < words.length; index += 1) {
      const tokens = normalizeTokens(words[index] && words[index].t);
      for (const token of tokens) flat.push({ token, index });
    }
    if (flat.length === 0) return void 0;
    for (let need = Math.min(wanted.length, 6); need >= 1; need -= 1) {
      const prefix = wanted.slice(0, need);
      if (prefix.every((token) => /^\d+$/.test(token))) continue;
      for (let start = 0; start + need <= flat.length; start += 1) {
        let matched = true;
        for (let offset = 0; offset < need; offset += 1) {
          if (flat[start + offset].token !== wanted[offset]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        const box = words[flat[start].index] && words[flat[start].index].b;
        if (!Array.isArray(box) || box.length !== 4) continue;
        if (box[1] <= 0.06) continue;
        if (need === 1 && box[1] > 0.7) continue;
        return box[1];
      }
    }
    return void 0;
  }
  function isPressOutside(target, selector) {
    if (target === null || target === void 0) return true;
    if (typeof target.closest !== "function") return true;
    return target.closest(selector) === null;
  }
  function adjacentSectionRow(outline, fromPage, direction) {
    const rows = (Array.isArray(outline) ? outline : []).filter((row) => row && Number.isFinite(row.page) && row.page > 0 && Number.isFinite(row.level)).sort((left, right) => left.page - right.page || left.level - right.level);
    if (rows.length === 0) return void 0;
    let cap = 2;
    if (!rows.some((row) => row.level <= 2)) cap = Math.min(...rows.map((row) => row.level)) + 1;
    if (direction > 0) {
      const next = rows.find((row) => row.level <= cap && row.page > fromPage);
      if (next !== void 0) return next;
      return rows.find((row) => row.page > fromPage);
    }
    let previous;
    for (const row of rows) {
      if (row.page >= fromPage) break;
      if (row.level <= cap) previous = row;
    }
    return previous;
  }
  function wordRangeForOffsets(words, start, end) {
    if (!Array.isArray(words) || words.length === 0) return { fromWord: 0, toWord: 0 };
    const textOf = (word) => {
      if (typeof word === "string") return word;
      if (word !== null && typeof word === "object" && typeof word.t === "string") return word.t;
      return "";
    };
    let offset = 0;
    let fromWord = -1;
    let toWord = -1;
    for (let index = 0; index < words.length; index += 1) {
      const length = textOf(words[index]).length;
      if (fromWord === -1 && start < offset + length) fromWord = index;
      if (end <= offset + length) {
        toWord = index;
        break;
      }
      offset += length + 1;
    }
    if (fromWord === -1) fromWord = words.length - 1;
    if (toWord === -1 || toWord < fromWord) toWord = fromWord;
    return { fromWord, toWord };
  }
  function rangeRects(words, from, to) {
    const start = Math.max(0, from);
    const end = Math.min(words.length - 1, to);
    if (end < start) return [];
    const boxes = [];
    for (let index = start; index <= end; index += 1) {
      const box = words[index] && words[index].b;
      if (Array.isArray(box) && box.length === 4) boxes.push(box);
    }
    return mergeRectRows(boxes);
  }
  function buildRefLookup(refs) {
    const lookup = /* @__PURE__ */ new Map();
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (ref === null || typeof ref !== "object") continue;
      const from = Number(ref.fromWord);
      const to = Number(ref.toWord);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
      for (let index = from; index <= to; index += 1) {
        if (!lookup.has(index)) lookup.set(index, ref);
      }
    }
    return lookup;
  }
  function scrollAnchor(pageOffsets, top) {
    const offsets = Array.isArray(pageOffsets) ? pageOffsets : [];
    const pages = Math.max(0, offsets.length - 1);
    if (pages === 0) return { page: 1, fraction: 0 };
    let low = 0;
    let high = offsets.length - 1;
    let page = 0;
    const offset = Math.max(0, Number(top) || 0);
    while (low <= high) {
      const mid = low + high >> 1;
      if (offsets[mid] <= offset) {
        page = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    const start = offsets[page] || 0;
    const end = offsets[page + 1] || start + 1;
    return {
      page: Math.min(page + 1, pages),
      fraction: clamp((offset - start) / Math.max(1, end - start), 0, 1)
    };
  }
  function anchorScrollTop(pageOffsets, anchor) {
    const offsets = Array.isArray(pageOffsets) ? pageOffsets : [];
    const pages = Math.max(0, offsets.length - 1);
    if (pages === 0 || anchor === null || typeof anchor !== "object") return 0;
    const page = clamp(Math.round(Number(anchor.page) || 1), 1, pages);
    const start = offsets[page - 1] || 0;
    const end = offsets[page] === void 0 ? start : offsets[page];
    const fraction = clamp(Number(anchor.fraction) || 0, 0, 1);
    return Math.max(0, start + fraction * Math.max(1, end - start));
  }
  function addressOfPath(path) {
    const normalized = String(path || "").replace(/\\/g, "/");
    const unc = normalized.startsWith("//");
    const stripped = normalized.replace(/^\/+/, "");
    const encoded = stripped.split("/").map((segment) => {
      try {
        return encodeURIComponent(segment).replace(/%3A/gi, ":");
      } catch {
        return segment;
      }
    }).join("/");
    return `${FILE_ADDRESS_PREFIX}absolute/${unc ? "/" : ""}${encoded}`;
  }

  // src/client/styles.js
  var S = {
    root: {
      display: "flex",
      flexDirection: "column",
      height: "100%",
      minHeight: 0,
      font: "inherit",
      color: "var(--dsw-alias-label-primary, inherit)",
      background: "var(--dsw-alias-bg-base, transparent)",
      position: "relative"
    },
    toolbar: {
      display: "flex",
      alignItems: "center",
      gap: 6,
      flex: "0 0 auto",
      flexWrap: "wrap",
      padding: "6px 10px",
      borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
      background: "var(--dsw-alias-bg-base, transparent)"
    },
    spacer: { flex: "1 1 auto" },
    main: { display: "flex", flex: "1 1 auto", minHeight: 0 },
    side: {
      flex: "0 0 260px",
      minWidth: 180,
      maxWidth: "60%",
      overflow: "auto",
      borderRight: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
      padding: "8px 6px",
      display: "flex",
      flexDirection: "column",
      gap: 2
    },
    scroller: {
      flex: "1 1 auto",
      minWidth: 0,
      overflow: "auto",
      position: "relative",
      scrollbarGutter: "stable",
      background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))"
    },
    sheet: {
      position: "relative",
      margin: `0 auto ${PAGE_GAP}px auto`,
      overflow: "hidden",
      background: "#fff",
      boxShadow: "0 1px 3px rgba(0,0,0,.28)",
      borderRadius: 2
    },
    image: { display: "block", width: "100%", height: "auto", userSelect: "none" },
    textLayer: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      overflow: "hidden",
      lineHeight: 1,
      color: "transparent",
      zIndex: 2
    },
    word: {
      position: "absolute",
      whiteSpace: "pre",
      color: "transparent",
      transformOrigin: "0 0",
      cursor: "text"
    },
    placeholder: {
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      color: "var(--dsw-alias-label-secondary, rgba(127,127,127,.9))",
      fontSize: 12,
      background: "var(--dsw-alias-bg-base, #fafafa)"
    },
    btn: {
      appearance: "none",
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
      background: "transparent",
      color: "inherit",
      borderRadius: 6,
      fontSize: 12,
      lineHeight: "20px",
      padding: "2px 8px",
      cursor: "pointer",
      font: "inherit"
    },
    btnActive: {
      background: "var(--dsw-alias-bg-layer-2, rgba(64,120,200,.16))",
      borderColor: "var(--dsw-alias-brand-primary, rgba(64,120,200,.6))"
    },
    input: {
      flex: "0 1 180px",
      minWidth: 80,
      fontSize: 12,
      padding: "3px 7px",
      borderRadius: 6,
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
      background: "var(--dsw-alias-bg-base, transparent)",
      color: "inherit",
      font: "inherit"
    },
    pageInput: {
      width: 52,
      textAlign: "center",
      fontSize: 12,
      padding: "2px 4px",
      borderRadius: 6,
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
      background: "transparent",
      color: "inherit",
      font: "inherit"
    },
    muted: { fontSize: 11, opacity: 0.62 },
    outlineRow: {
      display: "block",
      width: "100%",
      textAlign: "left",
      background: "transparent",
      border: "none",
      color: "inherit",
      font: "inherit",
      fontSize: 12,
      lineHeight: "18px",
      padding: "2px 6px",
      borderRadius: 4,
      cursor: "pointer",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    },
    hit: {
      display: "block",
      width: "100%",
      textAlign: "left",
      background: "transparent",
      border: "none",
      borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))",
      color: "inherit",
      font: "inherit",
      fontSize: 12,
      lineHeight: "17px",
      padding: "5px 6px",
      cursor: "pointer"
    },
    card: {
      margin: "16px auto",
      maxWidth: 560,
      padding: "14px 16px",
      borderRadius: 10,
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
      background: "var(--dsw-alias-bg-base, transparent)",
      fontSize: 12,
      lineHeight: "19px"
    },
    bar: {
      height: 4,
      borderRadius: 2,
      background: "var(--dsw-alias-bg-layer-2, rgba(64,120,200,.2))",
      overflow: "hidden",
      marginTop: 8
    },
    barFill: { height: "100%", background: "var(--dsw-alias-brand-primary, #4078c8)", transition: "width .25s linear" },
    badge: {
      display: "inline-block",
      padding: "0 6px",
      borderRadius: 4,
      fontSize: 11,
      lineHeight: "18px",
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))"
    }
  };
  var HIGHLIGHT_COLORS = {
    yellow: { fill: "rgba(246,196,69,.38)", solid: "#f6c445", solidHover: "#efb02a", line: "rgba(214,160,20,.85)" },
    green: { fill: "rgba(110,200,130,.32)", solid: "#6ec882", solidHover: "#4fbc68", line: "rgba(40,150,80,.85)" },
    blue: { fill: "rgba(90,150,230,.30)", solid: "#5a96e6", solidHover: "#3d80dd", line: "rgba(50,110,200,.85)" },
    pink: { fill: "rgba(240,140,180,.32)", solid: "#f08cb4", solidHover: "#e86b9e", line: "rgba(200,80,130,.85)" },
    purple: { fill: "rgba(170,140,230,.30)", solid: "#aa8ce6", solidHover: "#9470dd", line: "rgba(120,90,200,.85)" }
  };
  var HIGHLIGHT_GROUP_OPACITY = 0.34;

  // src/client/boundary.js
  var BoundaryClass;
  function Boundary(props) {
    if (BoundaryClass === void 0) {
      BoundaryClass = class extends React.Component {
        constructor(innerProps) {
          super(innerProps);
          this.state = { error: void 0 };
        }
        static getDerivedStateFromError(error) {
          return { error };
        }
        componentDidCatch(error, info) {
          report("render", error, info && info.componentStack ? info.componentStack : void 0);
        }
        render() {
          const error = this.state.error;
          if (error === void 0) return this.props.children;
          return h(
            "div",
            { style: S.root },
            h(
              "div",
              { style: S.card },
              h("div", { style: { fontWeight: 600, marginBottom: 6 } }, "\u9605\u8BFB\u5668\u6E32\u67D3\u5931\u8D25"),
              h("div", { style: { color: "var(--dsw-alias-state-error-primary, #c62828)" } }, String(error && error.message ? error.message : error)),
              h("div", {
                style: sx(S.muted, {
                  marginTop: 8,
                  whiteSpace: "pre-wrap",
                  maxHeight: 220,
                  overflow: "auto",
                  fontFamily: "ui-monospace, Menlo, Consolas, monospace"
                })
              }, String(error && error.stack ? error.stack : "").slice(0, 2e3)),
              h(
                "div",
                { style: sx(S.muted, { marginTop: 8 }) },
                "\u9519\u8BEF\u5DF2\u4E0A\u62A5\u5230 Host\uFF08/protocol-reader/api/diag\uFF09\uFF0C\u53EF\u636E\u6B64\u4FEE\u590D\u3002"
              )
            )
          );
        }
      };
    }
    return h(BoundaryClass, props);
  }

  // src/client/components/common.js
  function Btn(props) {
    return h("button", {
      type: "button",
      className: props.active === true ? "pr-btn pr-btn--active" : "pr-btn",
      title: props.title,
      onClick: props.onClick,
      disabled: props.disabled,
      style: props.style
    }, props.children);
  }
  function StatusCard(props) {
    const doc = props.doc;
    if (doc.status === "loading") {
      return h("div", { style: S.card }, h("div", { style: { fontWeight: 600 } }, "\u6B63\u5728\u8FDE\u63A5\u6587\u6863\u670D\u52A1\u2026"));
    }
    if (doc.status === "building") {
      const progress = doc.progress || {};
      const pages = progress.pages || 0;
      const done = progress.page || 0;
      const percent = pages > 0 ? Math.round(done / pages * 100) : 0;
      return h(
        "div",
        { style: S.card },
        h("div", { style: { fontWeight: 600, marginBottom: 4 } }, "\u6B63\u5728\u89E3\u6790\u6587\u6863\u2026"),
        h("div", { style: S.muted }, pages > 0 ? `\u5DF2\u5904\u7406 ${done} / ${pages} \u9875` : "\u6B63\u5728\u8BFB\u53D6 PDF \u76EE\u5F55\u4E0E\u5B57\u4F53\u2026"),
        h("div", { style: S.bar }, h("div", { style: sx(S.barFill, { width: percent + "%" }) })),
        h(
          "div",
          { style: sx(S.muted, { marginTop: 8 }) },
          "\u9996\u6B21\u6253\u5F00\u9700\u8981\u5EFA\u7ACB\u9875/\u8BCD/\u5757\u6A21\u578B\uFF081981 \u9875\u7EA6 45 \u79D2\uFF09\uFF0C\u4E4B\u540E\u6253\u5F00\u662F\u6BEB\u79D2\u7EA7\u3002"
        )
      );
    }
    const reasons = {
      unresolved: "\u65E0\u6CD5\u89E3\u6790\u8FD9\u4E2A\u6587\u4EF6\u5730\u5740",
      "unsupported-format": "\u4E0D\u652F\u6301\u7684\u683C\u5F0F\uFF08Host \u652F\u6301 PDF/DOCX/DOC\uFF0Cpdf.js \u53EA\u652F\u6301 PDF\uFF09",
      "converter-unavailable": "\u672C profile \u672A\u6302\u8F7D Office \u8F6C\u6362\u5668\uFF0CDOCX \u65E0\u6CD5\u8F6C\u4E3A PDF",
      "conversion-failed": "DOCX \u8F6C PDF \u5931\u8D25",
      "missing-file": "\u6E90\u6587\u4EF6\u4E0D\u53EF\u8BFB\u6216\u5DF2\u88AB\u79FB\u52A8",
      "not-a-file": "\u8FD9\u4E2A\u5730\u5740\u4E0D\u662F\u666E\u901A\u6587\u4EF6",
      "no-address": "\u6CA1\u6709\u62FF\u5230\u6587\u4EF6\u5730\u5740\uFF08\u5DF2\u81EA\u52A8\u4E0A\u62A5\u6807\u7B7E\u9875\u53C2\u6570\u5F62\u72B6\uFF09",
      error: "\u8BFB\u53D6\u6587\u6863\u5931\u8D25",
      failed: "\u89E3\u6790\u6587\u6863\u5931\u8D25"
    };
    const reason = reasons[doc.status] || doc.status;
    return h(
      "div",
      { style: S.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, reason),
      doc.resolved && doc.resolved.resolvedPath ? h("div", { style: sx(S.muted, { fontFamily: "ui-monospace, Menlo, Consolas, monospace", wordBreak: "break-all" }) }, doc.resolved.resolvedPath) : null,
      doc.resolved && doc.resolved.reason ? h("div", { style: sx(S.muted, { marginTop: 4 }) }, "\u539F\u56E0\uFF1A" + doc.resolved.reason) : null,
      doc.message ? h("div", { style: sx(S.muted, { marginTop: 4 }) }, doc.message) : null,
      doc.error ? h("div", { style: sx(S.muted, { marginTop: 4, color: "var(--dsw-alias-state-error-primary, #c62828)" }) }, doc.error) : null
    );
  }
  function PageBox(props) {
    const page = props.page;
    const pages = props.pages;
    const onJump = props.onJump;
    const [draft, setDraft] = React.useState(String(page));
    React.useEffect(() => {
      setDraft(String(page));
    }, [page]);
    const commit = () => {
      const value = Number.parseInt(draft, 10);
      if (Number.isFinite(value)) onJump(clamp(value, 1, pages));
      else setDraft(String(page));
    };
    return h("input", {
      style: S.pageInput,
      value: draft,
      inputMode: "numeric",
      title: "\u5F53\u524D\u9875 / \u603B\u9875\u6570",
      onChange: (event) => setDraft(event.target.value.replace(/[^0-9]/g, "")),
      onBlur: commit,
      onKeyDown: (event) => {
        if (event.key === "Enter") {
          commit();
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          setDraft(String(page));
          event.currentTarget.blur();
        }
      }
    });
  }
  var SHAPE_REPORTED = { done: false };
  function reportShapeOnce(props) {
    if (SHAPE_REPORTED.done) return;
    SHAPE_REPORTED.done = true;
    try {
      const shape = {
        keys: props ? Object.keys(props).slice(0, 40) : null,
        hooks: props && props.hooks ? Object.keys(props.hooks) : null,
        sessionId: typeof (props && props.sessionId),
        tabKeys: props && props.tab ? Object.keys(props.tab) : null
      };
      report("props-shape", new Error(JSON.stringify(shape)));
    } catch (error) {
      report("props-shape", error);
    }
  }
  function resolveTabAddress(props) {
    const hooks = props && props.hooks;
    const readers = [hooks && hooks.tabInfo, props && props.useTabInfo, props && props.tabInfo];
    for (let index = 0; index < readers.length; index += 1) {
      const reader = readers[index];
      if (typeof reader !== "function") continue;
      try {
        const info = reader();
        const tab = info && info.tab;
        const address = tab && (tab.navigation && tab.navigation.address || tab.contentId || tab.address);
        if (typeof address === "string" && address !== "") return { address, info };
      } catch (error) {
        report("tab-info", error, "reader#" + index);
      }
    }
    const direct = props && (props.tab && (props.tab.contentId || props.tab.address) || props.contentId);
    if (typeof direct === "string" && direct !== "") return { address: direct, info: void 0 };
    return { address: "", info: void 0 };
  }
  function ConfirmInline(props) {
    return h(
      "div",
      {
        style: {
          display: "flex",
          gap: 4,
          alignItems: "center",
          flexWrap: "wrap",
          padding: "3px 5px",
          marginTop: 4,
          borderRadius: 5,
          background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))",
          border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
          fontSize: 11
        }
      },
      h("span", null, props.message),
      h("div", { style: { flex: "1 1 auto" } }),
      h(Btn, { onClick: props.onConfirm }, props.confirmLabel || "\u5220\u9664"),
      h(Btn, { onClick: props.onCancel }, "\u53D6\u6D88")
    );
  }

  // src/client/components/explain.js
  function ExplainCard(props) {
    const state = props.state;
    const onJump = props.onJump;
    if (state.status === "idle") {
      return h("div", { style: S.muted }, "\u9009\u4E2D\u4E00\u6BB5\u6761\u6B3E\uFF0C\u70B9\u300C\u89E3\u91CA\u300D\u5373\u53EF\u3002");
    }
    if (state.status === "loading") {
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h("div", { style: S.muted }, state.streamText ? "\u6B63\u5728\u5206\u6790\u2026" : "\u6B63\u5728\u8BFB\u53D6\u6761\u6B3E\u2026"),
        state.streamText ? h("div", { style: { fontSize: 13, lineHeight: "20px", whiteSpace: "pre-wrap" } }, state.streamText) : h("div", { style: S.bar }, h("div", { style: sx(S.barFill, { width: "45%" }) }))
      );
    }
    if (state.status === "error") {
      return h(
        "div",
        { style: S.card },
        h("div", { style: { fontWeight: 600, marginBottom: 4, color: "var(--dsw-alias-state-error-primary, #c62828)" } }, "\u89E3\u91CA\u5931\u8D25"),
        h("div", { style: S.muted }, state.message || "")
      );
    }
    const data = state.data;
    const chip = (label, value) => h("span", {
      style: sx(S.badge, { marginRight: 4, marginBottom: 4, display: "inline-block" })
    }, label + (value ? "\uFF1A" + value : ""));
    const section = (title, children) => h(
      "div",
      { style: { marginTop: 8 } },
      h("div", { style: sx(S.muted, { fontWeight: 600, marginBottom: 2 }) }, title),
      children
    );
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 2, fontSize: 12, lineHeight: "18px" } },
      h(
        "div",
        { style: { display: "flex", gap: 6, alignItems: "baseline", flexWrap: "wrap" } },
        h("span", { style: { fontWeight: 600 } }, data.section ? data.section : "p." + data.page),
        h("span", { style: S.muted }, "p." + data.page),
        h("div", { style: S.spacer }),
        h("button", {
          type: "button",
          onClick: props.onRerun,
          style: { border: "none", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 11, opacity: 0.7 },
          title: "\u91CD\u65B0\u5206\u6790"
        }, "\u21BB")
      ),
      h("div", { style: { fontSize: 13, lineHeight: "20px", marginTop: 2 } }, data.plain || ""),
      h(
        "div",
        { style: { marginTop: 6 } },
        chip("\u6761\u6B3E\u7C7B\u578B", data.clauseType),
        data.obligation && data.obligation.verb ? chip("\u5F3A\u5EA6", data.obligation.verb) : null,
        data.obligation && data.obligation.strength ? chip(data.obligation.strength) : null,
        data.obligation && data.obligation.subject ? chip("\u4E3B\u4F53", data.obligation.subject) : null
      ),
      (data.conditions || []).length > 0 ? section("\u524D\u7F6E\u6761\u4EF6", h(
        "ul",
        { style: { margin: 0, paddingLeft: 16 } },
        data.conditions.map((item, index) => h("li", { key: index }, item))
      )) : null,
      (data.crossRefs || []).length > 0 ? section("\u4EA4\u53C9\u5F15\u7528", h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 3 } },
        data.crossRefs.map((ref, index) => h(
          "div",
          { key: index, style: { display: "flex", gap: 6, alignItems: "baseline" } },
          ref.page !== null && ref.page !== void 0 ? h("button", {
            type: "button",
            onClick: () => onJump(ref.page),
            style: {
              border: "none",
              background: "transparent",
              color: "var(--dsw-alias-brand-primary, #4078c8)",
              cursor: "pointer",
              padding: 0,
              fontSize: 12,
              textDecoration: "underline"
            },
            title: "\u8DF3\u5230 p." + ref.page
          }, ref.ref) : h("span", { style: S.muted }, ref.ref + "\uFF08\u672A\u627E\u5230\uFF09"),
          ref.why ? h("span", { style: sx(S.muted, { flex: "1 1 auto" }) }, ref.why) : null
        ))
      )) : null,
      (data.terms || []).length > 0 ? section("\u672F\u8BED", h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
        data.terms.map((term, index) => h("span", { key: index, style: S.badge }, `${term.en} = ${term.zh}`))
      )) : null,
      (data.ambiguities || []).length > 0 ? section("\u6B67\u4E49 / \u6613\u8BFB\u9519", h(
        "ul",
        { style: { margin: 0, paddingLeft: 16 } },
        data.ambiguities.map((item, index) => h("li", { key: index }, item))
      )) : null,
      (data.next || []).length > 0 ? section("\u5EFA\u8BAE\u4E0B\u4E00\u6B65", h(
        "ul",
        { style: { margin: 0, paddingLeft: 16 } },
        data.next.map((item, index) => h("li", { key: index }, item))
      )) : null,
      h("div", { style: sx(S.muted, { marginTop: 8, fontSize: 10 }) }, data.model || "")
    );
  }

  // src/client/components/outline.js
  function isNodeOpen(mode, depth, toggled, path) {
    const base = mode === "all" ? true : mode === "none" ? false : depth < 1;
    const flipped = toggled !== void 0 && toggled !== null && typeof toggled.has === "function" && toggled.has(path);
    return flipped ? !base : base;
  }
  function OutlineNode(props) {
    const node = props.node;
    const depth = props.depth;
    const path = props.path;
    const onJump = props.onJump;
    const onToggle = props.onToggle;
    const expansion = props.expansion;
    const mode = expansion === void 0 ? "default" : expansion.mode;
    const toggled = expansion === void 0 ? void 0 : expansion.toggled;
    const open = isNodeOpen(mode, depth, toggled, path);
    const hasChildren = node.children.length > 0;
    return h(
      "div",
      null,
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 2 } },
        hasChildren ? h("button", {
          type: "button",
          onClick: () => {
            if (onToggle !== void 0) onToggle(path);
          },
          className: "pr-btn",
          style: { padding: "0 3px", fontSize: 10, lineHeight: "16px" },
          title: open ? "\u6298\u53E0" : "\u5C55\u5F00"
        }, open ? "\u25BE" : "\u25B8") : h("span", { style: { width: 14, display: "inline-block" } }),
        h("button", {
          type: "button",
          // The title travels with the page so the reader can scroll the heading
          // itself into view instead of stopping at the page's top edge.
          onClick: () => onJump(node.page, node.title),
          style: sx(S.outlineRow, { paddingLeft: 0 }),
          title: `${node.title}  (p.${node.page})`
        }, node.title),
        h("span", { style: sx(S.muted, { marginLeft: "auto", paddingLeft: 6 }) }, String(node.page))
      ),
      hasChildren && open ? h("div", { style: { paddingLeft: 12 } }, node.children.map((child, childIndex) => h(OutlineNode, {
        key: childIndex,
        node: child,
        depth: depth + 1,
        path: `${path}.${childIndex}`,
        onJump,
        onToggle,
        expansion
      }))) : null
    );
  }

  // src/client/components/ref-preview.js
  var PREVIEW_CACHE = /* @__PURE__ */ new Map();
  async function loadPreview(address, preview) {
    const page = preview.targetPage;
    const key = `${address}|${page}|${preview.targetBlockId || ""}`;
    const cached = PREVIEW_CACHE.get(key);
    if (cached !== void 0) return cached;
    const [modelReply, imageBlob] = await Promise.all([
      api.get("/api/model", { address, pages: page }).catch(() => void 0),
      api.fetchAuthed(api.pageUrl(address, page, 110)).then((response) => response.ok ? response.blob() : void 0).catch(() => void 0)
    ]);
    const model = modelReply && modelReply.pages ? modelReply.pages[0] : void 0;
    const blocks = model && model.blocks || [];
    let target;
    if (preview.targetBlockId) target = blocks.find((block) => block.id === preview.targetBlockId);
    if (target === void 0) {
      target = blocks.find((block) => block.kind === "heading") || blocks.find((block) => String(block.text || "").trim() !== "");
    }
    let text = target && target.text ? String(target.text).trim() : "";
    if (text === "" && preview.targetTitle) text = String(preview.targetTitle);
    const value = { image: imageBlob, text: text.slice(0, 420) };
    PREVIEW_CACHE.set(key, value);
    if (PREVIEW_CACHE.size > 60) {
      const first = PREVIEW_CACHE.keys().next();
      if (!first.done) PREVIEW_CACHE.delete(first.value);
    }
    return value;
  }
  function RefPreview(props) {
    const preview = props.preview;
    const ref = preview.ref;
    const [state, setState] = React.useState({ status: "loading", text: "", url: void 0 });
    React.useEffect(() => {
      let cancelled = false;
      let objectUrl;
      setState({ status: "loading", text: "", url: void 0 });
      void (async () => {
        try {
          const loaded = await loadPreview(props.address, ref);
          if (cancelled) return;
          if (loaded.image !== void 0 && typeof URL !== "undefined" && URL.createObjectURL) {
            objectUrl = URL.createObjectURL(loaded.image);
          }
          if (cancelled) {
            if (objectUrl !== void 0) URL.revokeObjectURL(objectUrl);
            return;
          }
          setState({ status: "ready", text: loaded.text, url: objectUrl });
        } catch {
          if (!cancelled) setState({ status: "error", text: "", url: void 0 });
        }
      })();
      return () => {
        cancelled = true;
        if (objectUrl !== void 0) URL.revokeObjectURL(objectUrl);
      };
    }, [props.address, ref.targetPage, ref.targetBlockId]);
    const kindLabel = ref.kind === "figure" ? "\u56FE" : ref.kind === "table" ? "\u8868" : ref.kind === "clause" ? "\u6761\u6B3E" : "\u7AE0\u8282";
    return h(
      "div",
      {
        "data-pr-ref-preview": "1",
        onMouseEnter: props.onEnter,
        onMouseLeave: props.onLeave,
        onMouseDown: (event) => event.stopPropagation(),
        onContextMenu: (event) => event.preventDefault(),
        style: {
          position: "fixed",
          left: preview.x + "px",
          top: preview.y + "px",
          zIndex: 45,
          width: 300,
          maxWidth: "calc(100vw - 16px)",
          padding: 8,
          background: "var(--dsw-alias-bg-overlay, Canvas)",
          color: "var(--dsw-alias-label-primary, CanvasText)",
          border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))",
          borderRadius: 8,
          boxShadow: "0 8px 28px rgba(0,0,0,.3)",
          fontSize: 12,
          lineHeight: "17px",
          display: "flex",
          flexDirection: "column",
          gap: 6
        }
      },
      h(
        "div",
        { style: { display: "flex", gap: 6, alignItems: "baseline" } },
        h("span", { style: sx(S.badge) }, kindLabel),
        h("span", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 auto" } }, ref.label),
        h("span", { style: S.muted }, "p." + ref.targetPage),
        h("button", {
          type: "button",
          onClick: props.onClose,
          title: "\u5173\u95ED\u9884\u89C8",
          style: { border: "none", background: "transparent", color: "inherit", cursor: "pointer", padding: 0, fontSize: 12 }
        }, "\u2715")
      ),
      state.url !== void 0 ? h("img", {
        src: state.url,
        alt: "",
        draggable: false,
        style: {
          width: "100%",
          maxHeight: 250,
          objectFit: "contain",
          objectPosition: "top center",
          background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08))",
          borderRadius: 4,
          border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))"
        }
      }) : null,
      state.status === "loading" ? h("div", { style: S.muted }, "\u6B63\u5728\u8F7D\u5165\u76EE\u6807\u9875\u2026") : null,
      state.status === "error" ? h("div", { style: sx(S.muted, { color: "var(--dsw-alias-state-error-primary, #c62828)" }) }, "\u9884\u89C8\u4E0D\u53EF\u7528") : null,
      state.text !== "" ? h("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 110, overflow: "hidden" } }, state.text) : null,
      h(
        "div",
        { style: { display: "flex", gap: 6, alignItems: "center" } },
        h("button", {
          type: "button",
          onClick: props.onJump,
          style: { border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 11, padding: "2px 8px", borderRadius: 5 }
        }, "\u8DF3\u5230\u6B64\u9875"),
        state.text !== "" && ref.targetTitle ? h("span", { style: sx(S.muted, { fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }, ref.targetTitle) : null
      )
    );
  }

  // src/client/components/selection.js
  function SelectionBar(props) {
    const selection = props.selection;
    const result = props.result;
    const onTranslate = props.onTranslate;
    const onCopy = props.onCopy;
    const onClose = props.onClose;
    const [palette, setPalette] = React.useState(false);
    return h(
      "div",
      {
        style: {
          position: "absolute",
          left: Math.max(4, Math.min(props.left, props.maxLeft)) + "px",
          top: Math.max(4, props.top) + "px",
          zIndex: 30,
          width: 340,
          maxWidth: "calc(100% - 16px)",
          maxHeight: "70vh",
          overflow: "auto",
          background: "var(--dsw-alias-bg-overlay, Canvas)",
          color: "var(--dsw-alias-label-primary, CanvasText)",
          border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
          borderRadius: 8,
          boxShadow: "0 6px 24px rgba(0,0,0,.28)",
          fontSize: 12,
          lineHeight: "18px"
        },
        onMouseDown: (event) => event.preventDefault()
      },
      h(
        "div",
        { style: { display: "flex", gap: 4, padding: "6px 8px", alignItems: "center" } },
        h(
          Btn,
          { onClick: onTranslate, title: "\u91CD\u65B0\u7FFB\u8BD1\u9009\u4E2D\u6587\u672C" },
          result.status === "ready" ? "\u91CD\u8BD1" : "\u7FFB\u8BD1"
        ),
        h(Btn, { onClick: onCopy, title: "\u590D\u5236\u9009\u4E2D\u6587\u672C" }, "\u590D\u5236"),
        h(Btn, { onClick: () => setPalette((value) => !value), active: palette, title: "\u9AD8\u4EAE\u6807\u6CE8" }, "\u9AD8\u4EAE"),
        h(Btn, { onClick: props.onExplain, title: "\u8BA9 AI \u89E3\u91CA\u8FD9\u6BB5\u6761\u6B3E\uFF08\u4E49\u52A1\u5F3A\u5EA6 / \u4E3B\u4F53 / \u6761\u4EF6 / \u4EA4\u53C9\u5F15\u7528\uFF09" }, "\u89E3\u91CA"),
        h("div", { style: S.spacer }),
        h(Btn, { onClick: onClose, title: "\u5173\u95ED" }, "\u2715")
      ),
      palette ? h(
        "div",
        {
          style: {
            display: "flex",
            gap: 8,
            padding: "2px 8px 8px",
            alignItems: "center",
            borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.16))"
          }
        },
        Object.keys(HIGHLIGHT_COLORS).map((color) => h("button", {
          key: color,
          type: "button",
          title: color,
          onClick: () => {
            props.onHighlight(color);
            setPalette(false);
          },
          style: {
            width: 22,
            height: 22,
            borderRadius: 4,
            cursor: "pointer",
            border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.4))",
            background: HIGHLIGHT_COLORS[color].fill
          }
        }))
      ) : null,
      result.status === "loading" ? h("div", { style: { padding: "8px" } }, "\u7FFB\u8BD1\u4E2D\u2026") : null,
      result.status === "ready" ? h("div", { style: { padding: "8px", maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap" } }, result.text) : null,
      result.status === "error" ? h("div", { style: { padding: "8px", color: "var(--dsw-alias-state-error-primary, #c62828)" } }, result.message) : null
    );
  }

  // src/client/hooks.js
  function useDoc(address, preference) {
    const [state, setState] = React.useState({ status: "loading" });
    React.useEffect(() => {
      if (!address) {
        setState({ status: "no-address" });
        return void 0;
      }
      let cancelled = false;
      let timer;
      setState({ status: "loading" });
      const run = async () => {
        try {
          const source = await openSource(address, preference, (progress) => {
            if (!cancelled) setState({ status: "building", progress, renderer: "browser" });
          });
          if (cancelled) return;
          if (source.status !== void 0) {
            setState(source);
            if (source.status === "building") {
              timer = setTimeout(run, 700);
              return;
            }
            return;
          }
          setState({
            status: "ready",
            // `docId` and `kind` are part of the document identity: reading-position
            // memory, model pinning, the page-model cache keys and annotations all
            // key on them. They were dropped here once, which silently disabled the
            // per-document scroll restore and pinned no models at all.
            docId: source.docId,
            kind: source.kind,
            pages: source.pages,
            pageSizes: source.pageSizes,
            outline: source.outline,
            stats: source.stats,
            bodyFontSize: source.bodyFontSize,
            hasTextLayer: source.hasTextLayer,
            fileName: source.fileName,
            cache: source.cache,
            converted: source.converted,
            renderer: source.kind,
            source
          });
        } catch (error) {
          if (!cancelled) {
            report("open-source", error, preference);
            setState({ status: "error", message: String(error && error.message ? error.message : error) });
          }
        }
      };
      run();
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [address, preference]);
    return state;
  }
  function usePageModel(source, page, wanted) {
    const key = source === void 0 ? null : `${source.kind}:${source.docId}:${page}`;
    const [state, setState] = React.useState({ key: null });
    React.useEffect(() => {
      if (!wanted || source === void 0 || key === null) return void 0;
      const cached = touchModel(key);
      if (cached !== void 0) {
        setState({ key, status: "ready", model: cached });
        return void 0;
      }
      const controller = new AbortController();
      setState({ key, status: "loading" });
      loadPageModel(source, page, controller.signal).then((model) => {
        if (!controller.signal.aborted) setState({ key, status: "ready", model });
      }).catch((error) => {
        if (!controller.signal.aborted) {
          setState({ key, status: "error", error: String(error && error.message ? error.message : error) });
        }
      });
      return () => controller.abort();
    }, [wanted, key, source, page]);
    return state.key === key ? state : { key, status: "idle" };
  }
  function usePageImage(source, page, dpi, active, attempt) {
    const [state, setState] = React.useState({ status: "idle" });
    React.useEffect(() => {
      if (!active || source === void 0) {
        setState({ status: "idle" });
        return void 0;
      }
      let cancelled = false;
      let objectUrl;
      setState({ status: "loading" });
      source.pageImage(page, dpi).then((image) => {
        objectUrl = image.url;
        if (cancelled) {
          URL.revokeObjectURL(image.url);
          return;
        }
        setState({ status: "ready", url: image.url });
      }).catch((error) => {
        if (cancelled) return;
        report("page-image", error, `page ${page} dpi ${dpi}`);
        setState({ status: "error", message: String(error && error.message ? error.message : error) });
      });
      return () => {
        cancelled = true;
        if (objectUrl !== void 0) URL.revokeObjectURL(objectUrl);
      };
    }, [active, source, page, dpi, attempt]);
    return state;
  }
  var EMPTY_BLOCKS = {};
  function useBlocksByPage(source, from, to, enabled) {
    const [state, setState] = React.useState({ key: "", map: {} });
    const key = source === void 0 ? "" : `${source.kind}:${source.docId}:${from}-${to}`;
    React.useEffect(() => {
      if (!enabled || source === void 0) return void 0;
      let cancelled = false;
      const pages = [];
      for (let page = from; page <= to; page += 1) pages.push(page);
      void (async () => {
        const map = {};
        await Promise.all(pages.map(async (page) => {
          let model = MODEL_CACHE.get(`${source.kind}:${source.docId}:${page}`);
          if (model === void 0) {
            try {
              model = await loadPageModel(source, page);
            } catch {
              return;
            }
          }
          const blocks = [];
          for (const block of model.blocks || []) {
            const text = String(block.textNorm || block.text || "").trim();
            if (text.length < 2) continue;
            if (/^[\d\s.,;:()\-–—_/|]+$/.test(text)) continue;
            blocks.push({
              id: block.id,
              text,
              page,
              section: block.section,
              kind: block.kind,
              rect: block.rect,
              fontSize: block.fontSize
            });
          }
          map[page] = blocks;
        }));
        if (!cancelled) setState({ key, map });
      })();
      return () => {
        cancelled = true;
      };
    }, [source, from, to, enabled, key]);
    return state.key === key ? state.map : EMPTY_BLOCKS;
  }
  function useTranslations(address, source, blocksByPage, lang, from, to, enabled, revision) {
    const [state, setState] = React.useState({ translations: {}, missing: [], termMisses: [], status: { state: "idle" } });
    const rangeKey = `${from}-${to}`;
    const browser = source !== void 0 && source.kind === "browser";
    React.useEffect(() => {
      if (!enabled || !address) return void 0;
      let cancelled = false;
      let timer;
      let started = false;
      let failures = 0;
      const fail = (error) => {
        const message = String(error && error.message ? error.message : error || "\u7FFB\u8BD1\u8BF7\u6C42\u5931\u8D25");
        setState((previous) => ({ ...previous, status: { state: "failed", errors: [{ id: "", error: message }] } }));
      };
      const collectBlocks = () => {
        const blocks = [];
        for (let page = from; page <= to; page += 1) {
          for (const block of blocksByPage[page] || []) blocks.push({ id: block.id, text: block.text });
        }
        return blocks;
      };
      const load = async () => {
        try {
          if (!browser) {
            const reply2 = await api.get("/api/translate/blocks", { address, lang, from, to });
            if (cancelled || !reply2.ok) return;
            failures = 0;
            setState({
              translations: reply2.translations || {},
              missing: reply2.missing || [],
              termMisses: reply2.termMisses || [],
              status: reply2.status || { state: "idle" }
            });
            const status = reply2.status || { state: "idle" };
            const hasMissing = (reply2.missing || []).length > 0;
            if (hasMissing && !started) {
              started = true;
              let accepted;
              try {
                accepted = await api.postJson("/api/translate/start", { address, from, to, lang });
              } catch (error) {
                if (!cancelled) fail(error);
                return;
              }
              if (cancelled) return;
              if (accepted === void 0 || accepted === null || accepted.ok !== true) {
                fail(accepted && (accepted.message || accepted.code) || "\u7FFB\u8BD1\u65E0\u6CD5\u542F\u52A8");
                return;
              }
              timer = setTimeout(load, 600);
              return;
            }
            if (status.state === "running") timer = setTimeout(load, 900);
            return;
          }
          const blocks = collectBlocks();
          if (blocks.length === 0) return;
          const reply = await api.postJson("/api/lite/translate", { address, blocks, lang });
          if (cancelled) return;
          if (!reply.ok) {
            setState({ translations: {}, missing: [], status: { state: "failed", error: reply.code } });
            return;
          }
          failures = 0;
          const missing = [];
          for (const block of blocks) if (reply.translations[block.id] === void 0) missing.push(block.id);
          setState({
            translations: reply.translations || {},
            missing,
            termMisses: reply.termMisses || [],
            status: missing.length === 0 ? { state: "done" } : { state: "partial", failed: missing.length }
          });
        } catch (error) {
          if (cancelled) return;
          report("translate", error, rangeKey);
          failures += 1;
          if (failures <= 3) {
            timer = setTimeout(load, 800 * failures);
            return;
          }
          fail(error);
        }
      };
      load();
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [address, lang, from, to, enabled, rangeKey, browser, blocksByPage, revision]);
    return state;
  }
  function useAnnotations(address, source, enabled) {
    const [state, setState] = React.useState({ items: [], loaded: false });
    const [nonce, setNonce] = React.useState(0);
    const browser = source !== void 0 && source.kind === "browser";
    React.useEffect(() => {
      if (!enabled || !address) return void 0;
      let cancelled = false;
      void (async () => {
        try {
          const reply = browser ? await api.get("/api/lite/annotations", { address }) : await api.get("/api/annotations", { address });
          if (cancelled || !reply.ok) return;
          setState({ items: reply.items || [], loaded: true });
        } catch (error) {
          report("annotations", error);
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [address, enabled, nonce, browser]);
    return { items: state.items, loaded: state.loaded, reload: () => setNonce((value) => value + 1) };
  }
  function usePageRefs(address, page, enabled) {
    const [refs, setRefs] = React.useState([]);
    React.useEffect(() => {
      if (!enabled || !address) return void 0;
      let cancelled = false;
      void (async () => {
        try {
          const reply = await api.get("/api/refs", { address, page });
          if (!cancelled && reply && reply.ok) setRefs(Array.isArray(reply.refs) ? reply.refs : []);
        } catch {
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [address, page, enabled]);
    return refs;
  }

  // src/client/components/sheet.js
  function AnnotationLayer(props) {
    const width = props.width;
    const height = props.height;
    const annotations = props.annotations || [];
    const [hovered, setHovered] = React.useState(void 0);
    const [editing, setEditing] = React.useState(void 0);
    const [draft, setDraft] = React.useState("");
    React.useEffect(() => {
      if (hovered === void 0) return void 0;
      const onPointerDown = (event) => {
        const target = event.target;
        if (target !== null && typeof target.closest === "function") {
          if (target.closest("[data-pr-card]") !== null) return;
          if (target.closest("[data-pr-ann]") !== null) return;
        }
        if (editing !== void 0) return;
        setHovered(void 0);
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      return () => document.removeEventListener("pointerdown", onPointerDown, true);
    }, [hovered, editing]);
    if (annotations.length === 0) return null;
    const beginEdit = (annotation) => {
      setEditing(annotation.id);
      setDraft(annotation.comment || "");
      setHovered(annotation.id);
    };
    const commit = async (annotation) => {
      if (props.onComment) {
        try {
          await props.onComment(annotation, draft);
        } catch {
          return;
        }
      }
      setEditing(void 0);
    };
    return h(
      "div",
      {
        style: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none", zIndex: 4 }
      },
      // Highlights live in one wrapper whose transparency is applied to the whole
      // group. Each band inside is a fully opaque colour, so two annotations that
      // overlap paint the same shade as one — per-band alpha used to multiply and
      // leave a visibly darker patch wherever they crossed.
      h("div", {
        style: {
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          opacity: HIGHLIGHT_GROUP_OPACITY,
          // Hit testing must not go through the group: the bands below re-enable it
          // individually so only actual highlights are clickable.
          pointerEvents: "none",
          zIndex: 0
        }
      }, annotations.map((annotation) => {
        const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow;
        const rects = mergeRectRows(annotation.rects || []);
        if (rects.length === 0) return null;
        const isActive = hovered === annotation.id || editing === annotation.id;
        return rects.map((rect, rectIndex) => h("div", {
          key: annotation.id + "-r" + rectIndex,
          "data-pr-ann": annotation.id,
          onMouseEnter: () => setHovered(annotation.id),
          onClick: (event) => {
            event.stopPropagation();
            beginEdit(annotation);
          },
          style: {
            position: "absolute",
            left: rect[0] * width + "px",
            top: rect[1] * height + "px",
            width: Math.max(2, (rect[2] - rect[0]) * width) + "px",
            height: Math.max(2, (rect[3] - rect[1]) * height) + "px",
            // A saturated solid, not a more opaque one: the group opacity is fixed,
            // so hovering changes hue intensity instead of stacking alpha.
            background: isActive ? palette.solidHover : palette.solid,
            borderRadius: 1,
            pointerEvents: "auto",
            cursor: "pointer"
          }
        }));
      })),
      annotations.map((annotation) => {
        const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow;
        const rects = mergeRectRows(annotation.rects || []);
        if (rects.length === 0) return null;
        const isEditing = editing === annotation.id;
        const isHovered = hovered === annotation.id;
        const cardVisible = isEditing || isHovered;
        const anchor = rects[0];
        const anchorTop = anchor[1] * height;
        const anchorBottom = rects[rects.length - 1][3] * height;
        const anchorLeft = Math.min(Math.max(4, anchor[0] * width), Math.max(4, width - 300));
        const estimated = isEditing ? 140 : 64;
        const placeAbove = anchorBottom + 8 + estimated > height && anchorTop - 8 - estimated > 0;
        const cardPosition = placeAbove ? { left: anchorLeft, bottom: Math.max(0, height - anchorTop + 8) + "px" } : { left: anchorLeft, top: Math.min(anchorBottom + 8, Math.max(4, height - 24)) + "px" };
        return h(
          "div",
          { key: annotation.id },
          // The note marker used to sit on top of the text it annotates. It is now
          // invisible until the highlight is hovered, which keeps the page legible
          // while still advertising that a comment exists.
          h("button", {
            key: "marker",
            type: "button",
            "data-pr-ann": annotation.id,
            title: annotation.comment ? "\u67E5\u770B / \u7F16\u8F91\u6279\u6CE8" : "\u6DFB\u52A0\u6279\u6CE8",
            onMouseEnter: () => setHovered(annotation.id),
            onClick: (event) => {
              event.stopPropagation();
              beginEdit(annotation);
            },
            style: {
              position: "absolute",
              left: Math.min(Math.max(0, anchor[0] * width), width - 16) + "px",
              top: Math.max(0, anchor[1] * height - 17) + "px",
              width: 15,
              height: 15,
              padding: 0,
              borderRadius: 3,
              border: "1px solid " + palette.line,
              background: annotation.comment ? palette.solid : "rgba(255,255,255,.92)",
              color: annotation.comment ? "#fff" : palette.line,
              fontSize: 9,
              lineHeight: "13px",
              textAlign: "center",
              cursor: "pointer",
              // Hidden and inert until the highlight is hovered: it must never hide
              // the text underneath, nor swallow a click meant for the page.
              opacity: isHovered || isEditing ? 1 : 0,
              pointerEvents: isHovered || isEditing ? "auto" : "none",
              transition: "opacity .1s ease",
              zIndex: 6
            }
          }, "\u25AD"),
          cardVisible ? h(
            "div",
            {
              key: "card",
              "data-pr-card": "1",
              onMouseEnter: () => setHovered(annotation.id),
              onMouseLeave: () => setHovered((current) => current === annotation.id && !isEditing ? void 0 : current),
              style: {
                position: "absolute",
                ...cardPosition,
                width: 280,
                background: "var(--dsw-alias-bg-overlay, Canvas)",
                color: "var(--dsw-alias-label-primary, CanvasText)",
                border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))",
                borderRadius: 8,
                boxShadow: "0 6px 20px rgba(0,0,0,.22)",
                padding: "7px 9px",
                fontSize: 11.5,
                lineHeight: "17px",
                pointerEvents: "auto",
                zIndex: 7
              }
            },
            isEditing ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 5 } },
              h(
                "div",
                { style: { fontSize: 10, color: "var(--dsw-alias-label-secondary, #666)" } },
                "\u6B63\u5728\u7F16\u8F91\u6279\u6CE8"
              ),
              h("textarea", {
                autoFocus: true,
                value: draft,
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === "Escape") {
                    setEditing(void 0);
                    setHovered(void 0);
                  }
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void commit(annotation);
                },
                style: {
                  width: "100%",
                  minHeight: 56,
                  resize: "vertical",
                  boxSizing: "border-box",
                  font: "inherit",
                  fontSize: 11.5,
                  lineHeight: "17px",
                  padding: "4px 6px",
                  border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.45))",
                  borderRadius: 5,
                  background: "var(--dsw-alias-bg-layer-1, Canvas)",
                  color: "inherit"
                }
              }),
              h(
                "div",
                { style: { display: "flex", gap: 4, alignItems: "center" } },
                h(Btn, { onClick: () => {
                  void commit(annotation);
                } }, "\u4FDD\u5B58"),
                h(Btn, { onClick: () => {
                  setEditing(void 0);
                  setHovered(void 0);
                } }, "\u53D6\u6D88"),
                h("div", { style: { flex: "1 1 auto" } }),
                h(Btn, {
                  title: "\u5220\u9664\u8FD9\u6761\u6807\u6CE8",
                  onClick: () => {
                    setEditing(void 0);
                    setHovered(void 0);
                    if (props.onDelete) void props.onDelete(annotation);
                  }
                }, "\u5220\u9664")
              ),
              h(
                "div",
                { style: { fontSize: 10, color: "var(--dsw-alias-label-secondary, #666)" } },
                "Ctrl+Enter \u4FDD\u5B58 \xB7 Esc \u53D6\u6D88"
              )
            ) : h(
              "div",
              null,
              // No quoted text here: the passage is right under the card, so
              // repeating it only pushes the comment out of the way.
              annotation.comment ? h("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, annotation.comment) : h(
                "div",
                { style: { color: "var(--dsw-alias-label-secondary, #666)" } },
                "\u8FD8\u6CA1\u6709\u6279\u6CE8\uFF0C\u70B9\u51FB\u6DFB\u52A0"
              )
            )
          ) : null
        );
      })
    );
  }
  function PageSheet(props) {
    const source = props.source;
    const doc = props.doc;
    const index = props.index;
    const width = props.width;
    const active = props.active;
    const page = index + 1;
    const size = doc.pageSizes[index] || doc.pageSizes[0] || [612, 792];
    const aspect = size[1] / size[0];
    const cssHeight = Math.max(40, Math.round(width * aspect));
    const dpr = typeof window !== "undefined" ? clamp(window.devicePixelRatio || 1, 1, 2) : 1;
    const dpi = Math.round(72 * width * dpr / size[0]);
    const [retry, setRetry] = React.useState(0);
    const model = usePageModel(source, page, active);
    const image = usePageImage(source, page, dpi, active, retry);
    const words = model.status === "ready" ? model.model.words : void 0;
    const refs = usePageRefs(props.address, page, active && props.refJumpEnabled !== false && source !== void 0 && source.kind === "host");
    const refForWord = buildRefLookup(refs);
    return h(
      "div",
      {
        style: sx(S.sheet, { width: width + "px", height: cssHeight + "px" }),
        "data-page": page,
        "data-page-index": index
      },
      image.status === "ready" && image.url !== void 0 ? h("img", {
        src: image.url,
        alt: "",
        draggable: false,
        decoding: "async",
        style: S.image
      }) : h(
        "div",
        { style: sx(S.placeholder, { width: "100%", height: "100%" }) },
        image.status === "error" ? "\u7B2C " + page + " \u9875\u52A0\u8F7D\u5931\u8D25" : String(page)
      ),
      words !== void 0 ? h(
        "div",
        { className: "pr-text-layer", style: S.textLayer, "data-text-layer": page },
        words.map((word, wordIndex) => {
          const b = word.b;
          const wordWidth = Math.max(1, (b[2] - b[0]) * width);
          const wordHeight = Math.max(1, (b[3] - b[1]) * cssHeight);
          const ref = refForWord.get(wordIndex);
          return h("span", {
            key: wordIndex + ":" + retry,
            "data-w": word.i,
            "data-page": page,
            "data-ref": ref === void 0 ? void 0 : ref.kind,
            title: ref === void 0 ? void 0 : `${ref.label} \u2192 p.${ref.targetPage}${ref.targetTitle ? " \xB7 " + ref.targetTitle : ""}`,
            onClick: ref === void 0 ? void 0 : (event) => {
              const selection = window.getSelection();
              if (selection !== null && selection !== void 0 && !selection.isCollapsed) return;
              event.stopPropagation();
              if (props.onRefJump !== void 0) props.onRefJump(ref.targetPage, ref.label);
            },
            // Hover shows a small preview card (target page + text). The reader
            // debounces show/hide so moving across the words of one label does
            // not flicker.
            onMouseEnter: ref === void 0 || props.onRefHover === void 0 ? void 0 : (event) => props.onRefHover(ref, event.currentTarget.getBoundingClientRect()),
            onMouseLeave: ref === void 0 || props.onRefLeave === void 0 ? void 0 : () => props.onRefLeave(),
            style: sx(S.word, {
              left: (b[0] * width).toFixed(2) + "px",
              top: (b[1] * cssHeight).toFixed(2) + "px",
              width: wordWidth.toFixed(2) + "px",
              height: wordHeight.toFixed(2) + "px",
              fontSize: Math.round(wordHeight) + "px",
              lineHeight: Math.round(wordHeight) + "px",
              cursor: ref === void 0 ? void 0 : "pointer",
              textDecoration: ref === void 0 ? void 0 : "underline",
              textDecorationColor: ref === void 0 ? void 0 : "rgba(64,128,255,.75)",
              textUnderlineOffset: ref === void 0 ? void 0 : "2px"
            })
          }, word.t);
        })
      ) : null,
      // Search matches, drawn under the selection so a selection stays readable.
      // All hits on the page are painted, the active one more strongly, which is
      // what makes "next / previous" legible at a glance.
      words !== void 0 && Array.isArray(props.searchMatches) && props.searchMatches.length > 0 ? h(
        "div",
        { style: { position: "absolute", inset: 0, pointerEvents: "none", zIndex: 1 } },
        props.searchMatches.map((match, matchIndex) => {
          const range = wordRangeForOffsets(words, match.start, match.end);
          return rangeRects(words, range.fromWord, range.toWord).map((rect, rectIndex) => h("div", {
            key: "m" + matchIndex + "-" + rectIndex,
            style: {
              position: "absolute",
              left: (rect[0] * width).toFixed(2) + "px",
              top: (rect[1] * cssHeight).toFixed(2) + "px",
              width: Math.max(2, (rect[2] - rect[0]) * width).toFixed(2) + "px",
              height: Math.max(2, (rect[3] - rect[1]) * cssHeight).toFixed(2) + "px",
              background: match.active ? "rgba(255,150,0,.55)" : "rgba(255,214,0,.42)",
              boxShadow: match.active ? "0 0 0 1px rgba(214,120,0,.9)" : "none",
              borderRadius: 2
            }
          }));
        })
      ) : null,
      // Our own selection highlight: one translucent band per line, drawn after
      // the text layer so it sits under nothing but the flash/annotation layers.
      words !== void 0 && props.selection !== void 0 && props.selection.page === page ? h(
        "div",
        { style: { position: "absolute", inset: 0, pointerEvents: "none", zIndex: 2 } },
        rangeRects(words, props.selection.fromWord, props.selection.toWord).map((rect, rectIndex) => h("div", {
          key: "sel" + rectIndex,
          style: {
            position: "absolute",
            left: (rect[0] * width).toFixed(2) + "px",
            top: (rect[1] * cssHeight).toFixed(2) + "px",
            width: Math.max(2, (rect[2] - rect[0]) * width).toFixed(2) + "px",
            height: Math.max(2, (rect[3] - rect[1]) * cssHeight).toFixed(2) + "px",
            background: "rgba(64,128,255,.32)"
          }
        }))
      ) : null,
      props.flash !== void 0 && props.flash.page === page ? h("div", {
        style: {
          position: "absolute",
          left: props.flash.rect[0] * width + "px",
          top: props.flash.rect[1] * cssHeight + "px",
          width: Math.max(4, (props.flash.rect[2] - props.flash.rect[0]) * width) + "px",
          height: Math.max(4, (props.flash.rect[3] - props.flash.rect[1]) * cssHeight) + "px",
          background: "rgba(246,196,69,.34)",
          border: "1px solid rgba(214,160,20,.85)",
          borderRadius: 2,
          pointerEvents: "none",
          zIndex: 3
        }
      }) : null,
      (props.annotations || []).length > 0 ? h(AnnotationLayer, {
        width,
        height: cssHeight,
        annotations: props.annotations,
        onComment: props.onAnnotationComment,
        onDelete: props.onAnnotationDelete
      }) : null,
      image.status === "error" ? h("div", {
        style: sx(S.placeholder, {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(220,80,80,.08)",
          cursor: "pointer"
        }),
        onClick: () => setRetry((value) => value + 1),
        title: "\u70B9\u51FB\u91CD\u8BD5"
      }, "\u7B2C " + page + " \u9875\u6E32\u67D3\u5931\u8D25\uFF0C\u70B9\u51FB\u91CD\u8BD5") : null
    );
  }

  // src/client/components/translation.js
  function TranslationPage(props) {
    const page = props.page;
    const size = props.size || [612, 792];
    const sheetWidth = props.sheetWidth;
    const blocks = props.blocks || [];
    const translations = props.translations;
    const textScale = props.textScale;
    const onJump = props.onJump;
    const bodySize = props.bodySize || 10.5;
    const termMisses = props.termMisses instanceof Map ? props.termMisses : new Map(Object.entries(props.termMisses || {}));
    const naturalHeight = Math.round(sheetWidth * (size[1] / size[0]));
    const scale = sheetWidth / Math.max(1, size[0]);
    let previousBottom = null;
    const rows = [];
    for (const block of blocks) {
      const rect = block.rect || [0, 0, 1, 1];
      const left = Math.round(rect[0] * sheetWidth);
      const originalWidth = Math.round((rect[2] - rect[0]) * sheetWidth);
      const width = Math.max(56, Math.min(sheetWidth - left - 4, Math.max(originalWidth, sheetWidth * 0.3)));
      const top = rect[1] * naturalHeight;
      const bottom = rect[3] * naturalHeight;
      const gap = previousBottom === null ? Math.round(top) : Math.round(Math.max(1, top - previousBottom));
      previousBottom = bottom;
      const heading = block.kind === "heading";
      const fontSize = Math.max(2, (block.fontSize || bodySize) * scale) * textScale;
      rows.push({ block, left, width, gap, fontSize, bold: heading });
    }
    if (page === 1 && !LAYOUT_REPORTED.done) {
      LAYOUT_REPORTED.done = true;
      try {
        const first = rows[0];
        report("translate-layout", new Error(JSON.stringify({
          sheetWidth,
          pageSize: size,
          scale: Math.round(scale * 1e3) / 1e3,
          blocks: rows.length,
          bodySize,
          textScale,
          firstFontSize: first ? Math.round(first.fontSize * 10) / 10 : null,
          firstRect: first ? first.block.rect : null,
          firstGap: first ? first.gap : null
        })));
      } catch {
      }
    }
    return h(
      "div",
      {
        "data-trans-page": page,
        style: sx(S.sheet, {
          width: sheetWidth + "px",
          minHeight: naturalHeight + "px",
          height: "auto",
          overflow: "visible",
          padding: "0 0 18px",
          color: "#111",
          display: "flex",
          flexDirection: "column"
        })
      },
      h("div", {
        style: sx(S.muted, { position: "absolute", right: 8, top: 4, color: "#9aa", fontSize: 10 })
      }, String(page)),
      rows.map((row) => {
        const text = translations[row.block.id];
        const misses = termMisses.get(row.block.id) || [];
        return h("div", {
          key: row.block.id,
          "data-trans-block": row.block.id,
          style: {
            marginLeft: row.left + "px",
            marginTop: row.gap + "px",
            width: row.width + "px",
            fontSize: row.fontSize + "px",
            lineHeight: 1.5,
            fontWeight: row.bold ? 600 : 400,
            color: text === void 0 ? "#b9bec6" : "#111",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            cursor: "pointer",
            // A translation that ignored a confirmed term is marked, so the
            // warning in the toolbar has something to point at.
            boxShadow: misses.length > 0 ? "inset 2px 0 0 var(--dsw-alias-state-warn-primary, #d9a400)" : void 0,
            paddingLeft: misses.length > 0 ? 4 : void 0
          },
          onClick: () => onJump(row.block.page, row.block.id),
          title: `p.${row.block.page}${row.block.section ? " \xB7 " + row.block.section : ""}` + (misses.length > 0 ? `
\u672F\u8BED\u672A\u547D\u4E2D\uFF1A${misses.map((m) => `${m.en} \u2192 ${m.zh}`).join("\uFF1B")}` : "")
        }, text === void 0 ? "\u5F85\u7FFB\u8BD1\u2026" : text);
      })
    );
  }
  function TranslationColumn(props) {
    const pageSizes = props.pageSizes;
    const sheetWidth = props.sheetWidth;
    const blocksByPage = props.blocksByPage;
    const translations = props.translations;
    const onJump = props.onJump;
    const scrollerRef = props.scrollerRef;
    const onScroll = props.onScroll;
    const textScale = props.textScale;
    const bodySize = props.bodySize;
    const firstSize = pageSizes[0] || [612, 792];
    const approxBodyPx = (bodySize || 10.5) * (sheetWidth / Math.max(1, firstSize[0])) * textScale;
    const missesById = /* @__PURE__ */ new Map();
    for (const miss of props.termMisses || []) {
      if (!missesById.has(miss.id)) missesById.set(miss.id, []);
      missesById.get(miss.id).push(miss);
    }
    return h(
      "div",
      {
        ref: scrollerRef,
        style: sx(S.scroller, {
          flex: "1 1 0",
          borderLeft: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
          background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))"
        }),
        onScroll
      },
      approxBodyPx < 7.5 ? h("div", {
        style: {
          position: "sticky",
          top: 0,
          zIndex: 5,
          padding: "4px 8px",
          fontSize: 11,
          lineHeight: "16px",
          background: "var(--dsw-alias-state-warn-primary, #8a6d00)",
          color: "#fff"
        }
      }, `\u5F53\u524D\u5BBD\u5EA6\u4E0B\u539F\u6587\u5B57\u53F7\u7EA6 ${approxBodyPx.toFixed(1)}px\uFF1A\u7528 A+ \u653E\u5927\u8BD1\u6587\uFF08\u4F1A\u504F\u79BB\u539F\u7248\u5F0F\uFF09\uFF0C\u6216\u5C06\u4FA7\u680F\u62D6\u5BBD / \u9762\u677F\u5168\u5C4F\u540E\u4E24\u680F\u540C\u6B65\u53D8\u5927\u3002`) : null,
      h(
        "div",
        { style: { padding: `${COLUMN_INSET}px 0 24px` } },
        pageSizes.map((size, index) => h("div", {
          key: index,
          style: { marginBottom: PAGE_GAP + "px" }
        }, h(TranslationPage, {
          page: index + 1,
          size,
          sheetWidth,
          blocks: blocksByPage[index + 1] || [],
          translations,
          termMisses: missesById,
          textScale,
          bodySize,
          onJump
        })))
      )
    );
  }

  // src/client/panels/kb.js
  function KbPanel(props) {
    const address = props.address;
    const onOpenPath = props.onOpenPath;
    const [status, setStatus] = React.useState({ status: "loading" });
    const [list, setList] = React.useState({ items: [], root: "" });
    const [busy, setBusy] = React.useState(false);
    const [pendingDelete, setPendingDelete] = React.useState(void 0);
    const [error, setError] = React.useState("");
    const [semantic, setSemantic] = React.useState(void 0);
    const [semanticBusy, setSemanticBusy] = React.useState(false);
    const reload = React.useCallback(async () => {
      try {
        const [nextStatus, nextList] = await Promise.all([
          address ? api.get("/api/kb/status", { address }) : Promise.resolve({ status: "absent" }),
          api.get("/api/kb/list")
        ]);
        setStatus(nextStatus);
        setList({ items: nextList.items || [], root: nextList.root || "" });
        if (nextStatus && nextStatus.status === "ready" && nextStatus.kbId) {
          try {
            const nextSemantic = await api.get("/api/kb/semantic", { kbId: nextStatus.kbId });
            setSemantic(nextSemantic && nextSemantic.ok ? nextSemantic : { available: false });
          } catch {
            setSemantic({ available: false });
          }
        } else {
          setSemantic(void 0);
        }
      } catch (caught) {
        report("kb-panel", caught);
        setError(String(caught && caught.message ? caught.message : caught));
      }
    }, [address]);
    const embedSemantic = async () => {
      const kbId = status && status.kbId;
      if (!kbId) return;
      setSemanticBusy(true);
      setError("");
      try {
        const reply = await api.postJson("/api/kb/embed", { kbId });
        if (!reply.ok) {
          setError(reply.code === "model-missing" ? "\u672A\u68C0\u6D4B\u5230\u672C\u5730\u5D4C\u5165\u6A21\u578B\uFF08multilingual-e5-small\uFF09\uFF0C\u8BF7\u5148\u5B89\u88C5\u6A21\u578B\u6587\u4EF6" : reply.message || "\u8BED\u4E49\u7D22\u5F15\u6784\u5EFA\u5931\u8D25");
        }
        await reload();
      } catch (caught) {
        report("kb-semantic", caught);
        setError(String(caught && caught.message ? caught.message : caught));
      } finally {
        setSemanticBusy(false);
      }
    };
    React.useEffect(() => {
      let cancelled = false;
      const tick = async () => {
        if (cancelled) return;
        await reload();
      };
      void tick();
      return () => {
        cancelled = true;
      };
    }, [reload]);
    React.useEffect(() => {
      if (status === void 0 || status === null || status.status !== "building") return void 0;
      const timer = setTimeout(() => {
        void reload();
      }, 1200);
      return () => clearTimeout(timer);
    }, [status, reload]);
    const build = async (force) => {
      if (!address) return;
      setBusy(true);
      setError("");
      try {
        const reply = await api.postJson("/api/kb/build", { address, force: Boolean(force) });
        if (!reply.ok) setError(reply.message || reply.code || "\u5EFA\u5E93\u5931\u8D25");
        setStatus({ status: "building", progress: {} });
        await reload();
      } catch (caught) {
        setError(String(caught && caught.message ? caught.message : caught));
      } finally {
        setBusy(false);
      }
    };
    const remove = async (item) => {
      setPendingDelete(void 0);
      setBusy(true);
      setError("");
      try {
        const reply = await api.postJson("/api/kb/remove", { kbId: item.kbId, path: item.sourcePath });
        if (reply.ok === false) setError(reply.reason || reply.code || "\u5220\u9664\u5931\u8D25");
        await reload();
      } catch (caught) {
        report("kb-remove", caught);
        setError(String(caught && caught.message ? caught.message : caught));
      } finally {
        setBusy(false);
      }
    };
    const chip = (label, value) => h("span", {
      style: sx(S.badge, { marginRight: 4, marginBottom: 4, display: "inline-block" })
    }, label + (value ? "\uFF1A" + value : ""));
    const current = status.status;
    let body = null;
    if (current === "loading") body = h("div", { style: S.muted }, "\u8BFB\u53D6\u77E5\u8BC6\u5E93\u72B6\u6001\u2026");
    else if (current === "building") {
      const progress = status.progress || {};
      body = h(
        "div",
        null,
        h("div", { style: S.muted }, `\u6B63\u5728\u5EFA\u5E93\uFF1A${progress.stage || "building"}`),
        h("div", { style: S.bar }, h("div", { style: sx(S.barFill, { width: "60%" }) }))
      );
    } else if (current === "ready") {
      const stats = status.stats || {};
      body = h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h(
          "div",
          { style: { display: "flex", gap: 6, alignItems: "baseline" } },
          h("span", { style: { fontWeight: 600 } }, "\u5DF2\u5EFA\u5E93"),
          h("span", { style: S.muted }, status.kbId),
          status.fresh === false ? h("span", { style: { fontSize: 10, color: "var(--dsw-alias-state-warn-primary, #8a6d00)" } }, "\u6587\u6863\u5DF2\u53D8\u5316\uFF0C\u5EFA\u8BAE\u91CD\u5EFA") : null
        ),
        h(
          "div",
          null,
          chip("\u7AE0\u8282", String(stats.sections || 0)),
          chip("\u6761\u6B3E\u6BB5\u843D", String(stats.clauses || 0)),
          chip("\u56FE", String(stats.figures || 0)),
          chip("\u8868", String(stats.tables || 0)),
          chip("\u672F\u8BED", String(stats.glossary || 0))
        ),
        status.profile ? h(
          "div",
          { style: { fontSize: 11, lineHeight: "17px" } },
          h("div", { style: S.muted }, "\u8BC6\u522B\u5230\u7684\u6587\u6863\u7EA6\u5B9A"),
          h("div", null, "\u6761\u6B3E\u53F7\uFF1A" + ((status.profile.clauseIds || []).join(", ") || "\u672A\u8BC6\u522B")),
          h("div", null, "\u4E49\u52A1\u8BCD\uFF1A" + ((status.profile.normativeWords || []).join(", ") || "\u672A\u8BC6\u522B")),
          h("div", null, "\u56FE\u6CE8\uFF1A" + (status.profile.figureCaption || "\u672A\u8BC6\u522B") + " \xB7 \u8868\u6CE8\uFF1A" + (status.profile.tableCaption || "\u672A\u8BC6\u522B")),
          h("div", null, "\u672F\u8BED\u7AE0\uFF1A" + (status.profile.glossary || "\u672A\u8BC6\u522B"))
        ) : null,
        h(
          "div",
          { style: { display: "flex", gap: 4 } },
          h(Btn, { onClick: () => {
            void build(true);
          }, disabled: busy || semanticBusy }, "\u91CD\u5EFA")
        ),
        h(
          "div",
          { style: { fontSize: 11, lineHeight: "17px", borderTop: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))", paddingTop: 6 } },
          h("div", { style: S.muted }, "\u8BED\u4E49\u7D22\u5F15\uFF08\u53EF\u9009\uFF1A\u7528\u4E8E\u540C\u4E49\u6539\u5199\u4E0E\u8DE8\u8BED\u8A00\u53EC\u56DE\uFF0C\u4E0E\u5173\u952E\u8BCD\u68C0\u7D22 RRF \u878D\u5408\uFF09"),
          semantic === void 0 ? h("div", { style: S.muted }, "\u8BFB\u53D6\u4E2D\u2026") : semantic.available === true && semantic.stale !== true ? h("div", null, `\u5DF2\u5C31\u7EEA \xB7 ${semantic.clauses} \u6761 \xB7 ${semantic.dim} \u7EF4 \xB7 ${semantic.model || "embedding"}`) : h(
            "div",
            { style: S.muted },
            semantic.stale === true ? "\u5DF2\u8FC7\u671F\uFF08\u77E5\u8BC6\u5E93\u91CD\u5EFA\u8FC7\uFF09\uFF0C\u9700\u8981\u91CD\u5EFA" : semantic.modelPresent === false ? "\u672A\u6784\u5EFA \xB7 \u672A\u68C0\u6D4B\u5230\u672C\u5730\u5D4C\u5165\u6A21\u578B\uFF0C\u53EA\u80FD\u5173\u952E\u8BCD\u68C0\u7D22" : "\u672A\u6784\u5EFA\uFF08\u4E0D\u5F71\u54CD\u5173\u952E\u8BCD\u68C0\u7D22\uFF09"
          ),
          h(
            "div",
            { style: { display: "flex", gap: 4, marginTop: 4, alignItems: "center" } },
            h(Btn, {
              onClick: () => {
                void embedSemantic();
              },
              disabled: busy || semanticBusy || semantic !== void 0 && semantic.modelPresent === false,
              title: "\u628A\u5F53\u524D\u77E5\u8BC6\u5E93\u7684\u6761\u6B3E\u9010\u6761\u5411\u91CF\u5316\uFF08\u672C\u5730 CPU \u8BA1\u7B97\uFF0C\u5343\u9875\u6587\u6863\u7EA6 5\u5206\u949F\uFF09\uFF1B\u5B8C\u6210\u540E protocol_kb \u7684 hybrid \u67E5\u8BE2\u5373\u53EF\u7528"
            }, semanticBusy ? "\u8BED\u4E49\u7D22\u5F15\u6784\u5EFA\u4E2D\u2026\uFF08\u5927\u6587\u6863\u7EA6 5 \u5206\u949F\uFF09" : semantic !== void 0 && semantic.available === true && semantic.stale !== true ? "\u91CD\u5EFA\u8BED\u4E49\u7D22\u5F15" : "\u6784\u5EFA\u8BED\u4E49\u7D22\u5F15")
          )
        )
      );
    } else {
      body = h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h(
          "div",
          { style: S.muted },
          current === "failed" ? "\u4E0A\u6B21\u5EFA\u5E93\u5931\u8D25" + (status.error ? "\uFF1A" + status.error : "") : "\u8FD9\u4E2A\u6587\u6863\u8FD8\u6CA1\u6709\u77E5\u8BC6\u5E93"
        ),
        h(
          "div",
          { style: { display: "flex", gap: 4 } },
          h(Btn, { onClick: () => {
            void build(false);
          }, disabled: busy || semanticBusy || !address }, busy ? "\u5EFA\u5E93\u4E2D\u2026" : "\u4E3A\u5F53\u524D\u6587\u6863\u5EFA\u5E93")
        ),
        h("div", { style: S.muted }, "\u5EFA\u5E93\u4F1A\u81EA\u52A8\u8BC6\u522B\u8FD9\u4EFD\u6807\u51C6\u7684\u6761\u6B3E\u53F7\u3001\u56FE\u8868\u6807\u6CE8\u3001\u4E49\u52A1\u8BCD\u4E0E\u672F\u8BED\u7AE0\uFF0C\u4E0D\u9650\u5B9A\u4E8E\u67D0\u4E00\u4E2A\u6807\u51C6\u3002")
      );
    }
    const listRows = (list.items || []).map((item) => h(
      "div",
      {
        key: item.kbId,
        style: {
          border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))",
          borderRadius: 6,
          padding: "4px 6px",
          marginBottom: 6
        }
      },
      h(
        "div",
        { style: { display: "flex", gap: 6, alignItems: "baseline" } },
        h("span", { style: { fontWeight: 600, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, item.title || item.kbId),
        h("div", { style: S.spacer }),
        h("button", {
          type: "button",
          title: "\u5728\u9605\u8BFB\u5668\u4E2D\u6253\u5F00\u6E90\u6587\u6863",
          onClick: () => onOpenPath(item.sourcePath),
          style: { border: "none", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 11 }
        }, "\u6253\u5F00"),
        h("button", {
          type: "button",
          title: "\u5220\u9664\u77E5\u8BC6\u5E93",
          disabled: busy || semanticBusy,
          onClick: () => setPendingDelete(pendingDelete === item.kbId ? void 0 : item.kbId),
          style: { border: "none", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 11 }
        }, "\u2715")
      ),
      pendingDelete === item.kbId ? h(ConfirmInline, {
        message: item.sharedWith > 0 ? "\u53E6\u4E00\u4EFD\u540C\u5185\u5BB9\u6587\u6863\u4ECD\u5728\u7528\uFF0C\u53EA\u5220\u8FD9\u6761\u6CE8\u518C\uFF0C\u76EE\u5F55\u4FDD\u7559\u3002" : `\u5220\u9664\u76EE\u5F55\uFF1A${item.kbDir || item.kbId}`,
        confirmLabel: "\u5220\u9664",
        onConfirm: () => {
          void remove(item);
        },
        onCancel: () => setPendingDelete(void 0)
      }) : null,
      h("div", { style: sx(S.muted, { fontSize: 11, wordBreak: "break-all" }) }, item.sourcePath || ""),
      h(
        "div",
        { style: sx(S.muted, { fontSize: 11 }) },
        `${item.pages || "?"} pages \xB7 ${item.stats ? item.stats.clauses : "?"} clauses` + (item.sharedWith > 0 ? ` \xB7 \u4E0E\u53E6\u5916 ${item.sharedWith} \u4EFD\u540C\u5185\u5BB9\u6587\u6863\u5171\u7528` : "") + (item.available ? "" : " \xB7 \u76EE\u5F55\u7F3A\u5931") + (item.sourceExists ? "" : " \xB7 \u6E90\u6587\u4EF6\u4E0D\u5B58\u5728")
      )
    ));
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 8 } },
      h(
        "div",
        null,
        h("div", { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, "\u5F53\u524D\u6587\u6863"),
        body
      ),
      error ? h("div", { style: { fontSize: 11, color: "var(--dsw-alias-state-error-primary, #c62828)" } }, error) : null,
      h(
        "div",
        { style: { borderTop: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))", paddingTop: 6 } },
        h("div", { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, `\u5168\u90E8\u77E5\u8BC6\u5E93\uFF08${(list.items || []).length}\uFF09`),
        listRows.length > 0 ? listRows : h("div", { style: S.muted }, "\u8FD8\u6CA1\u6709\u4EFB\u4F55\u77E5\u8BC6\u5E93\u3002"),
        list.root ? h("div", { style: sx(S.muted, { fontSize: 10, marginTop: 4, wordBreak: "break-all" }) }, list.root) : null
      )
    );
  }

  // src/client/panels/search.js
  function SearchPanel(props) {
    const source = props.source;
    const onJump = props.onJump;
    const onMatches = props.onMatches;
    const onActive = props.onActive;
    const [query, setQuery] = React.useState("");
    const [caseSensitive, setCaseSensitive] = React.useState(false);
    const [regex, setRegex] = React.useState(false);
    const [wholeWord, setWholeWord] = React.useState(false);
    const [state, setState] = React.useState({ status: "idle" });
    const [activeIndex, setActiveIndex] = React.useState(-1);
    const inputRef = React.useRef(null);
    const runToken = React.useRef(0);
    const searchAbort = React.useRef(null);
    React.useEffect(() => () => {
      runToken.current += 1;
      if (searchAbort.current !== null) {
        try {
          searchAbort.current.abort();
        } catch {
        }
        searchAbort.current = null;
      }
    }, []);
    const cancelSearch = () => {
      runToken.current += 1;
      if (searchAbort.current !== null) {
        try {
          searchAbort.current.abort();
        } catch {
        }
        searchAbort.current = null;
      }
    };
    const publish = (hits2, index) => {
      setActiveIndex(index);
      if (onMatches !== void 0) {
        const byPage = /* @__PURE__ */ new Map();
        for (const hit of hits2) {
          if (!byPage.has(hit.page)) byPage.set(hit.page, []);
          byPage.get(hit.page).push({ start: hit.start, end: hit.end });
        }
        onMatches(byPage);
      }
      if (onActive !== void 0) onActive(index >= 0 && index < hits2.length ? hits2[index] : void 0);
    };
    const run = async (wanted, overrides = {}) => {
      const needle = wanted === void 0 ? query : wanted;
      const flags = {
        caseSensitive: overrides.caseSensitive === void 0 ? caseSensitive : overrides.caseSensitive,
        regex: overrides.regex === void 0 ? regex : overrides.regex,
        wholeWord: overrides.wholeWord === void 0 ? wholeWord : overrides.wholeWord
      };
      cancelSearch();
      if (String(needle).trim() === "") {
        setState({ status: "idle" });
        publish([], -1);
        return;
      }
      if (source === void 0) {
        setState({ status: "error", message: "\u6587\u6863\u5C1A\u672A\u5C31\u7EEA" });
        return;
      }
      const token = runToken.current;
      const controller = new AbortController();
      searchAbort.current = controller;
      const stale = () => controller.signal.aborted || runToken.current !== token;
      setState({ status: "loading" });
      try {
        const reply = await source.search(needle, 500, flags, controller.signal);
        if (stale()) return;
        if (reply && reply.ok === false) {
          setState({ status: "error", message: reply.message || reply.error || "\u641C\u7D22\u5931\u8D25" });
          return;
        }
        if (reply && reply.error === "bad-regex") {
          setState({ status: "error", message: "\u6B63\u5219\u8868\u8FBE\u5F0F\u65E0\u6548\uFF1A" + (reply.message || "") });
          return;
        }
        const hits2 = reply && reply.hits || [];
        setState({ status: "ready", hits: hits2, total: reply && reply.total || 0, truncated: reply && reply.truncated });
        publish(hits2, hits2.length > 0 ? 0 : -1);
        if (hits2.length > 0 && onJump !== void 0) onJump(hits2[0].page);
      } catch (error) {
        if (stale()) return;
        report("search", error);
        setState({ status: "error", message: String(error && error.message ? error.message : error) });
      } finally {
        if (searchAbort.current === controller) searchAbort.current = null;
      }
    };
    const hits = state.hits || [];
    const position = activeIndex;
    const step = (delta) => {
      if (hits.length === 0) return;
      const next = ((position < 0 ? 0 : position) + delta + hits.length) % hits.length;
      publish(hits, next);
      if (onJump !== void 0) onJump(hits[next].page);
    };
    const goTo = (index) => {
      if (index < 0 || index >= hits.length) return;
      publish(hits, index);
      if (onJump !== void 0) onJump(hits[index].page);
    };
    React.useEffect(() => {
      if (inputRef.current !== null) inputRef.current.focus();
    }, []);
    const counter = state.status === "ready" ? `${hits.length === 0 ? 0 : Math.max(0, position) + 1}/${hits.length}${state.truncated ? "+" : ""}` : "";
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 6 } },
      h(
        "div",
        { style: { display: "flex", gap: 4 } },
        h("input", {
          ref: inputRef,
          style: sx(S.input, { flex: "1 1 auto" }),
          placeholder: regex ? "\u6B63\u5219\u8868\u8FBE\u5F0F\u2026" : "\u5728\u6B63\u6587\u4E2D\u641C\u7D22\u2026",
          value: query,
          onChange: (event) => {
            setQuery(event.target.value);
            if (event.target.value.length >= 2) void run(event.target.value);
            else if (event.target.value === "") void run("");
          },
          onKeyDown: (event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (hits.length === 0) void run();
              else step(event.shiftKey ? -1 : 1);
            }
            if (event.key === "Escape") {
              cancelSearch();
              setState({ status: "idle" });
              publish([], -1);
            }
          }
        }),
        h(Btn, { title: "\u4E0A\u4E00\u4E2A\uFF08Shift+Enter\uFF09", onClick: () => step(-1), disabled: hits.length === 0 }, "\u2039"),
        h(Btn, { title: "\u4E0B\u4E00\u4E2A\uFF08Enter\uFF09", onClick: () => step(1), disabled: hits.length === 0 }, "\u203A")
      ),
      h(
        "div",
        { style: { display: "flex", gap: 4, alignItems: "center" } },
        h(Btn, {
          title: "\u533A\u5206\u5927\u5C0F\u5199",
          active: caseSensitive,
          onClick: () => {
            const next = !caseSensitive;
            setCaseSensitive(next);
            if (query.trim() !== "") void run(void 0, { caseSensitive: next });
          }
        }, "Aa"),
        h(Btn, {
          title: "\u4F7F\u7528\u6B63\u5219\u8868\u8FBE\u5F0F",
          active: regex,
          onClick: () => {
            const next = !regex;
            setRegex(next);
            if (query.trim() !== "") void run(void 0, { regex: next });
          }
        }, ".*"),
        h(Btn, {
          // Disabled in regex mode for the same reason editors do it: a pattern is
          // not a word, so wrapping it in boundary assertions would change its
          // meaning rather than narrow it.
          title: regex ? "\u6B63\u5219\u6A21\u5F0F\u4E0B\u4E0D\u9002\u7528\u5168\u5B57\u5339\u914D" : "\u5168\u5B57\u5339\u914D\uFF08\u4E0D\u5339\u914D\u8BCD\u5185\u90E8\uFF09",
          active: wholeWord && !regex,
          disabled: regex,
          onClick: () => {
            const next = !wholeWord;
            setWholeWord(next);
            if (query.trim() !== "") void run(void 0, { wholeWord: next });
          }
        }, "\u5168\u5B57"),
        h("div", { style: S.spacer }),
        counter !== "" ? h("span", { style: sx(S.muted, { fontSize: 11 }) }, counter) : null
      ),
      state.status === "loading" ? h("div", { style: S.muted }, "\u641C\u7D22\u4E2D\u2026") : null,
      state.status === "error" ? h("div", { style: sx(S.muted, { color: "var(--dsw-alias-state-error-primary, #c62828)" }) }, state.message) : null,
      state.status === "ready" && hits.length === 0 ? h("div", { style: S.muted }, "\u6CA1\u6709\u547D\u4E2D") : null,
      // The list is a jump index, not the primary way to move: the page shows the
      // highlight, so the list stays compact and only marks the active row.
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 2, overflowY: "auto" } },
        hits.slice(0, 300).map((hit, index) => h(
          "button",
          {
            key: index,
            type: "button",
            onClick: () => goTo(index),
            title: hit.text,
            style: sx(S.hit, {
              textAlign: "left",
              background: index === position ? "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.18))" : "transparent"
            })
          },
          h(
            "div",
            { style: { display: "flex", gap: 6, alignItems: "baseline" } },
            h("span", { style: { fontWeight: 600, minWidth: 42 } }, "p." + hit.page),
            h("span", { style: sx(S.muted, { textAlign: "left" }) }, hit.snippet)
          )
        ))
      )
    );
  }

  // src/client/panels/terms.js
  function TermsPanel(props) {
    const address = props.address;
    const onApplied = props.onApplied;
    const [state, setState] = React.useState({ status: "loading", entries: [], stats: void 0 });
    const [query, setQuery] = React.useState("");
    const [busy, setBusy] = React.useState("");
    const [pendingDelete, setPendingDelete] = React.useState(void 0);
    const [message, setMessage] = React.useState("");
    const [draft, setDraft] = React.useState({});
    const [onlyPending, setOnlyPending] = React.useState(true);
    const [importing, setImporting] = React.useState(false);
    const [importText, setImportText] = React.useState("");
    const apply = React.useCallback((reply) => {
      if (reply === void 0 || reply.ok !== true) {
        setState({ status: "error", entries: [], stats: void 0, message: reply && (reply.message || reply.code) });
        return;
      }
      setState((previous) => ({
        status: "ready",
        entries: Array.isArray(reply.entries) ? reply.entries : previous.entries,
        stats: reply.stats === void 0 ? previous.stats : reply.stats
      }));
      setDraft({});
    }, []);
    const reload = React.useCallback(async () => {
      try {
        const reply = await api.get("/api/terms", { address });
        apply(reply);
      } catch (error) {
        report("terms", error);
        setState({ status: "error", entries: [], stats: void 0, message: String(error && error.message ? error.message : error) });
      }
    }, [address, apply]);
    React.useEffect(() => {
      if (!address) {
        setState({ status: "no-address", entries: [], stats: void 0 });
        return;
      }
      void reload();
    }, [address, reload]);
    const post = async (body, busyLabel) => {
      setBusy(busyLabel);
      setMessage("");
      try {
        const reply = await api.postJson("/api/terms", Object.assign({ address }, body));
        apply(reply);
        if (reply && reply.ok === false) setMessage(reply.message || reply.code || "\u64CD\u4F5C\u5931\u8D25");
        else if (body.action === "generate") setMessage(`\u751F\u6210 ${reply.proposed || 0} \u6761\u5019\u9009\u8BD1\u540D`);
        else if (body.action === "import") setMessage(`\u5BFC\u5165 ${reply.imported || 0} \u6761`);
        return reply;
      } catch (error) {
        report("terms-post", error);
        setMessage(String(error && error.message ? error.message : error));
        return void 0;
      } finally {
        setBusy("");
      }
    };
    const saveRow = async (entry, patch) => {
      const next = Object.assign({}, entry, patch);
      if (next.zh !== void 0) next.zh = String(next.zh).trim();
      const reply = await post({ action: "merge", entries: [next] }, "save");
      if (reply && reply.ok) onApplied();
    };
    const confirmAll = async () => {
      setBusy("confirm");
      setMessage("");
      try {
        const reply = await api.postJson("/api/terms", { address, action: "confirm" });
        if (reply === void 0 || reply.ok !== true) {
          setMessage(reply && (reply.message || reply.code) || "\u786E\u8BA4\u5931\u8D25");
          return;
        }
        apply(reply);
        setMessage(`\u5DF2\u786E\u8BA4 ${reply.confirmed || 0} \u6761`);
        onApplied();
      } catch (error) {
        report("terms-confirm", error);
        setMessage(String(error && error.message ? error.message : error));
      } finally {
        setBusy("");
      }
    };
    const generateAll = async () => {
      setBusy("generate");
      setMessage("");
      try {
        let previousPending;
        for (let round = 0; round < 40; round += 1) {
          const reply = await api.postJson("/api/terms", { address, action: "generate", limit: 60 });
          if (reply === void 0 || reply.ok !== true) {
            setMessage(reply && (reply.message || reply.code) || "\u751F\u6210\u5931\u8D25");
            return;
          }
          apply(reply);
          const stats2 = reply.stats || {};
          const total = stats2.total || 0;
          const pending = stats2.pending === void 0 ? 0 : stats2.pending;
          setMessage(`\u5DF2\u751F\u6210 ${total - pending} / ${total}`);
          if (pending === 0) {
            setMessage(`\u751F\u6210\u5B8C\u6210\uFF1A${total} \u6761\u5168\u90E8\u6709\u4E2D\u6587\u5019\u9009`);
            return;
          }
          if ((reply.proposed || 0) === 0 || pending === previousPending) {
            setMessage(`\u751F\u6210\u505C\u6B62\uFF1A\u8FD8\u5269 ${pending} \u6761\u672A\u751F\u6210\uFF0C\u53EF\u91CD\u8BD5\u6216\u624B\u52A8\u586B\u5199`);
            return;
          }
          previousPending = pending;
        }
      } catch (error) {
        report("terms-generate", error);
        setMessage(String(error && error.message ? error.message : error));
      } finally {
        setBusy("");
      }
    };
    const entries = state.entries || [];
    const needle = query.trim().toLowerCase();
    let visible = entries;
    if (needle !== "") {
      visible = visible.filter((entry) => entry.en.toLowerCase().includes(needle) || String(entry.zh || "").toLowerCase().includes(needle));
    }
    if (onlyPending) visible = visible.filter((entry) => entry.status !== "confirmed" || String(entry.zh || "").trim() === "");
    const stats = state.stats;
    const header = h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 6 } },
      h(
        "div",
        { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
        h(Btn, {
          title: "\u4E3A\u6240\u6709\u8FD8\u6CA1\u6709\u4E2D\u6587\u7684\u672F\u8BED\u751F\u6210\u5019\u9009\uFF08\u81EA\u52A8\u5206\u6279\u76F4\u5230\u5168\u90E8\u5B8C\u6210\uFF09",
          onClick: () => {
            void generateAll();
          },
          disabled: busy !== "" || stats !== void 0 && stats.pending === 0
        }, busy === "generate" ? "\u751F\u6210\u4E2D\u2026" : stats !== void 0 && stats.pending > 0 ? `\u751F\u6210\u5019\u9009\uFF08${stats.pending}\uFF09` : "\u751F\u6210\u5019\u9009"),
        h(Btn, {
          // Bulk accept is the point: hundreds of proposed terms are not meant to
          // be confirmed one click at a time.
          title: "\u5C06\u6240\u6709\u5DF2\u6709\u4E2D\u6587\u7684\u672F\u8BED\u4E00\u6B21\u786E\u8BA4\u751F\u6548",
          onClick: () => {
            void confirmAll();
          },
          disabled: busy !== "" || stats === void 0 || stats.candidates !== void 0 && stats.candidates === 0
        }, busy === "confirm" ? "\u786E\u8BA4\u4E2D\u2026" : stats !== void 0 && stats.candidates > 0 ? `\u5168\u90E8\u786E\u8BA4\uFF08${stats.candidates}\uFF09` : "\u5168\u90E8\u786E\u8BA4"),
        h(Btn, {
          title: "\u628A\u77E5\u8BC6\u5E93\u4ECE\u6B63\u6587\u62BD\u51FA\u7684\u672F\u8BED\u5019\u9009\uFF08\u5B9A\u4E49\u53E5\u5F0F / \u7F29\u5199\u8BCD\uFF09\u5408\u5E76\u8FDB\u6765",
          onClick: async () => {
            const reply = await post({ action: "seed-auto" }, "seed-auto");
            if (reply === void 0) return;
            if (reply.ok === false) return;
            setMessage(`\u4ECE\u77E5\u8BC6\u5E93\u8865\u5145\u4E86 ${reply.added || 0} \u6761\u5019\u9009`);
          },
          disabled: busy !== ""
        }, busy === "seed-auto" ? "\u8865\u5145\u4E2D\u2026" : "\u8865\u5145\u5019\u9009"),
        h(Btn, {
          title: "\u628A\u672F\u8BED\u8868\u5199\u6210 TSV\uFF08\u5B58\u5728\u6587\u6863\u65C1\u8FB9\uFF09",
          onClick: async () => {
            const reply = await post({ action: "export" }, "export");
            if (reply === void 0) return;
            setMessage(reply.file && reply.file.path ? `\u5DF2\u5199\u5165 ${reply.file.path}\uFF08${reply.file.entries} \u6761\uFF09` : "\u672A\u80FD\u5199\u5165\u6587\u4EF6\uFF0C\u8BF7\u68C0\u67E5\u76EE\u5F55\u6743\u9650");
          }
        }, "\u5BFC\u51FA"),
        h(Btn, {
          title: "\u7C98\u8D34 TSV \u5185\u5BB9\u5BFC\u5165\uFF08en<TAB>zh \u6BCF\u884C\u4E00\u6761\uFF09",
          onClick: () => {
            setImporting((value) => !value);
            setImportText("");
          }
        }, "\u5BFC\u5165")
      ),
      importing ? h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 4 } },
        h("textarea", {
          style: sx(S.input, { height: 90, fontFamily: "monospace", fontSize: 11, resize: "vertical" }),
          placeholder: "Queue Pair	\u961F\u5217\u5BF9\nCompletion Queue	\u5B8C\u6210\u961F\u5217",
          value: importText,
          onChange: (event) => setImportText(event.target.value)
        }),
        h(
          "div",
          { style: { display: "flex", gap: 4 } },
          h(Btn, {
            onClick: async () => {
              if (importText.trim() === "") return;
              await post({ action: "import", text: importText }, "import");
              onApplied();
              setImporting(false);
              setImportText("");
            },
            disabled: busy !== ""
          }, "\u786E\u8BA4\u5BFC\u5165"),
          h(Btn, { onClick: () => setImporting(false) }, "\u53D6\u6D88")
        )
      ) : null,
      stats ? h(
        "div",
        { style: sx(S.muted, { fontSize: 11 }) },
        `\u5DF2\u786E\u8BA4 ${stats.confirmed} \xB7 \u5F85\u786E\u8BA4 ${stats.candidates} \xB7 \u751F\u6548 ${stats.active}` + (stats.seededFromKb ? " \xB7 \u6765\u81EA\u77E5\u8BC6\u5E93" : "")
      ) : null,
      h(
        "div",
        { style: { display: "flex", gap: 4, alignItems: "center" } },
        h("input", {
          style: sx(S.input, { flex: "1 1 auto" }),
          placeholder: "\u68C0\u7D22\u672F\u8BED\u2026",
          value: query,
          onChange: (event) => setQuery(event.target.value)
        }),
        h(Btn, { active: onlyPending, onClick: () => setOnlyPending((value) => !value) }, onlyPending ? "\u5F85\u786E\u8BA4" : "\u5168\u90E8")
      ),
      message !== "" ? h("div", { style: sx(S.muted, { fontSize: 11 }) }, message) : null
    );
    if (state.status === "loading") return h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } }, header, h("div", { style: S.muted }, "\u8BFB\u53D6\u672F\u8BED\u8868\u2026"));
    if (state.status === "error") return h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } }, header, h("div", { style: { fontSize: 11, color: "var(--dsw-alias-state-error-primary, #c62828)" } }, state.message || "\u8BFB\u53D6\u5931\u8D25"));
    const rows = visible.slice(0, 300).map((entry) => {
      const key = entry.en;
      const pendingRow = entry.status !== "confirmed" || String(entry.zh || "").trim() === "";
      const value = draft[key] === void 0 ? entry.zh || "" : draft[key];
      return h(
        "div",
        {
          key,
          style: {
            borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))",
            padding: "3px 0",
            display: "flex",
            flexDirection: "column",
            gap: 2
          }
        },
        h(
          "div",
          { style: { display: "flex", gap: 4, alignItems: "baseline" } },
          h("span", { style: { fontSize: 11, fontWeight: 600, wordBreak: "break-word" } }, entry.en),
          h("div", { style: S.spacer }),
          entry.page ? h("span", { style: sx(S.muted, { fontSize: 10 }) }, "p." + entry.page) : null,
          h("span", {
            style: {
              fontSize: 10,
              color: pendingRow ? "var(--dsw-alias-state-warn-primary, #8a6d00)" : "var(--dsw-alias-state-success-primary, #2e7d32)"
            }
          }, pendingRow ? "\u5F85\u786E\u8BA4" : "\u5DF2\u751F\u6548")
        ),
        h(
          "div",
          { style: { display: "flex", gap: 4, alignItems: "center" } },
          h("input", {
            style: sx(S.input, { flex: "1 1 auto", fontSize: 11 }),
            placeholder: "\u4E2D\u6587\u8BD1\u540D",
            value,
            onChange: (event) => setDraft((previous) => Object.assign({}, previous, { [key]: event.target.value })),
            onKeyDown: (event) => {
              if (event.key === "Enter") void saveRow(entry, { zh: value, status: "confirmed" });
            }
          }),
          h(Btn, {
            title: "\u4FDD\u5B58\u5E76\u751F\u6548\uFF08\u4E4B\u540E\u7684\u7FFB\u8BD1\u90FD\u7528\u8FD9\u4E2A\u8BD1\u540D\uFF09",
            onClick: () => {
              void saveRow(entry, { zh: value, status: "confirmed" });
            },
            disabled: busy !== "" || String(value).trim() === ""
          }, "\u2713"),
          h(Btn, {
            title: "\u5220\u9664\u8FD9\u6761\u672F\u8BED",
            // A confirmed term silently changes every translation of the document,
            // so removal still asks — inline, next to the row, rather than through
            // the desktop shell's native dialog.
            onClick: () => setPendingDelete(pendingDelete === key ? void 0 : key),
            disabled: busy !== ""
          }, "\u2715")
        ),
        pendingDelete === key ? h(ConfirmInline, {
          message: "\u5220\u9664\u540E\u7FFB\u8BD1\u4E0D\u518D\u4F7F\u7528\u8FD9\u4E2A\u8BD1\u540D",
          confirmLabel: "\u5220\u9664",
          onConfirm: async () => {
            setPendingDelete(void 0);
            await post({ action: "remove", en: key }, "remove");
            onApplied();
          },
          onCancel: () => setPendingDelete(void 0)
        }) : null
      );
    });
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 6 } },
      header,
      rows.length > 0 ? h("div", null, rows) : h(
        "div",
        { style: S.muted },
        entries.length === 0 ? "\u8FD9\u4E2A\u6587\u6863\u8FD8\u6CA1\u6709\u672F\u8BED\u8868\u3002\u5148\u5EFA\u77E5\u8BC6\u5E93\uFF08\u4F1A\u81EA\u52A8\u5E26\u5165\u8BE5\u6587\u6863\u7684\u672F\u8BED\uFF09\uFF0C\u6216\u76F4\u63A5\u5BFC\u5165 TSV\u3002" : "\u6CA1\u6709\u7B26\u5408\u6761\u4EF6\u7684\u672F\u8BED\u3002"
      )
    );
  }

  // src/client/panels/diagnostics.js
  var SLOW_MS = 400;
  function Row(props) {
    return h(
      "div",
      { style: { display: "flex", gap: 6, fontSize: 11, lineHeight: "17px" } },
      h("span", { style: { color: "var(--dsw-alias-label-secondary, #888)", minWidth: 74 } }, props.label),
      h("span", { style: { wordBreak: "break-all" } }, props.children)
    );
  }
  function DiagnosticsPanel(props) {
    const [state, setState] = React.useState({ status: "idle" });
    const [busy, setBusy] = React.useState(false);
    const load = React.useCallback(async () => {
      setBusy(true);
      try {
        const reply = await api.get("/api/diag");
        setState({
          status: "ready",
          clientErrors: reply && reply.clientErrors || [],
          requests: reply && reply.requests || [],
          builds: reply && reply.builds || []
        });
      } catch (error) {
        report("diag", error);
        setState({ status: "error", message: String(error && error.message ? error.message : error) });
      } finally {
        setBusy(false);
      }
    }, []);
    React.useEffect(() => {
      if (props.open === true) void load();
    }, [props.open, load]);
    const resources = resourceStats();
    const errors = (state.clientErrors || []).filter((entry) => entry.kind !== "stats");
    const stats = (state.clientErrors || []).filter((entry) => entry.kind === "stats");
    const slow = (state.requests || []).filter((entry) => (entry.ms || 0) >= SLOW_MS).slice(-8);
    const snapshot = stats.length > 0 ? stats[stats.length - 1].extra : void 0;
    return h(
      "div",
      { style: { marginTop: 10, borderTop: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))", paddingTop: 8 } },
      h(
        "div",
        { style: { display: "flex", gap: 4, alignItems: "center" } },
        h(Btn, { active: props.open === true, onClick: props.onToggle }, "\u8BCA\u65AD"),
        errors.length > 0 ? h("span", { style: { fontSize: 10, color: "var(--dsw-alias-state-error-primary, #e5534b)" } }, `\u26A0 ${errors.length}`) : null,
        h("div", { style: { flex: "1 1 auto" } }),
        props.open === true ? h(Btn, { onClick: () => {
          void load();
        }, disabled: busy }, busy ? "\u5237\u65B0\u4E2D\u2026" : "\u5237\u65B0") : null
      ),
      props.open !== true ? null : h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6, marginTop: 6 } },
        h(
          "div",
          null,
          h("div", { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, "\u8FD0\u884C\u65F6"),
          h(Row, { label: "\u6E32\u67D3\u6E90" }, `${resources.sources.length}/${resources.sourceLimit}` + (resources.sources.length > 0 ? `\uFF08${resources.sources.map((entry) => entry.kind).join(", ")}\uFF09` : "")),
          h(Row, { label: "\u9875\u9762\u6A21\u578B" }, `${resources.models}/${resources.modelLimit}\uFF08\u9489\u4F4F ${resources.pinned}\uFF09`),
          h(Row, { label: "pdf.js" }, resources.pdfjsLoaded ? "\u5DF2\u52A0\u8F7D" : "\u672A\u52A0\u8F7D"),
          snapshot !== void 0 ? h(Row, { label: "\u4E0A\u6B21\u5FEB\u7167" }, String(snapshot).slice(0, 160)) : null
        ),
        errors.length === 0 ? h("div", { style: S.muted }, "\u65E0\u5BA2\u6237\u7AEF\u9519\u8BEF\u3002") : h(
          "div",
          null,
          h("div", { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, `\u6700\u8FD1\u9519\u8BEF\uFF08${errors.length}\uFF09`),
          errors.slice(-8).reverse().map((entry, index) => h(
            "div",
            {
              key: index,
              style: { fontSize: 10.5, lineHeight: "15px", marginBottom: 3, wordBreak: "break-word" }
            },
            h("span", { style: { color: "var(--dsw-alias-state-error-primary, #e5534b)", fontWeight: 600 } }, `[${entry.kind}] `),
            h("span", { style: { opacity: 0.85 } }, String(entry.message || "").slice(0, 240))
          ))
        ),
        state.status === "error" ? h("div", { style: { fontSize: 11, color: "var(--dsw-alias-state-error-primary, #c62828)" } }, state.message) : null,
        slow.length > 0 ? h(
          "div",
          null,
          h("div", { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, `\u6162\u8BF7\u6C42\uFF08\u2265${SLOW_MS}ms\uFF09`),
          slow.slice().reverse().map((entry, index) => h("div", {
            key: index,
            style: { fontSize: 10.5, lineHeight: "15px", opacity: 0.8 }
          }, `${entry.ms}ms  ${entry.route || entry.path || ""}`))
        ) : null,
        h(
          "div",
          { style: { display: "flex", gap: 4 } },
          h(Btn, {
            onClick: async () => {
              const text = JSON.stringify({
                resources,
                errors: errors.slice(-8),
                slow,
                builds: state.builds
              }, null, 1);
              try {
                await navigator.clipboard.writeText(text);
              } catch {
              }
            }
          }, "\u590D\u5236\u8BCA\u65AD")
        )
      )
    );
  }

  // src/client/panels/thumbs.js
  var THUMB_WIDTH = 104;
  var LABEL_HEIGHT = 16;
  var OVERSCAN = 4;
  function ThumbImage(props) {
    const image = usePageImage(props.source, props.page, 26, true, 0);
    if (image.status === "ready" && image.url !== void 0) {
      return h("img", {
        src: image.url,
        alt: "",
        draggable: false,
        decoding: "async",
        style: { width: "100%", display: "block", borderRadius: 2 }
      });
    }
    return h("div", {
      style: {
        width: "100%",
        height: props.height,
        borderRadius: 2,
        background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.18))",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 10,
        color: "var(--dsw-alias-label-secondary, rgba(160,160,160,.9))"
      }
    }, image.status === "error" ? "\u2715" : String(props.page));
  }
  function ThumbsPanel(props) {
    const source = props.source;
    const doc = props.doc;
    const currentPage = props.currentPage;
    const onJump = props.onJump;
    const scrollerRef = React.useRef(null);
    const [viewport, setViewport] = React.useState({ top: 0, height: 480 });
    const pages = doc.pages || 0;
    const sizes = doc.pageSizes || [];
    const geometry = React.useMemo(() => {
      const starts = new Array(pages);
      const heights = new Array(pages);
      let offset = 0;
      for (let index = 0; index < pages; index += 1) {
        const size = sizes[index] || sizes[0] || [612, 792];
        const aspect = size[1] > 0 && size[0] > 0 ? size[1] / size[0] : 792 / 612;
        const height = Math.round(THUMB_WIDTH * aspect) + LABEL_HEIGHT;
        starts[index] = offset;
        heights[index] = height;
        offset += height + 6;
      }
      return { starts, heights, total: offset };
    }, [pages, sizes]);
    const sectionAt = React.useMemo(() => {
      const map = /* @__PURE__ */ new Map();
      for (const row of doc.outline || []) {
        if (row.level === void 0 || row.level > 2) continue;
        if (!map.has(row.page)) map.set(row.page, String(row.title || "").slice(0, 48));
      }
      return map;
    }, [doc.outline]);
    React.useEffect(() => {
      const node = scrollerRef.current;
      if (node === null) return void 0;
      const measure = () => setViewport({ top: node.scrollTop, height: node.clientHeight || 480 });
      measure();
      node.addEventListener("scroll", measure, { passive: true });
      const observer = typeof ResizeObserver === "undefined" ? void 0 : new ResizeObserver(measure);
      if (observer !== void 0) observer.observe(node);
      return () => {
        node.removeEventListener("scroll", measure);
        if (observer !== void 0) observer.disconnect();
      };
    }, []);
    React.useEffect(() => {
      const node = scrollerRef.current;
      if (node === null || pages === 0) return;
      const index = Math.min(pages - 1, Math.max(0, currentPage - 1));
      const top = geometry.starts[index];
      const height = geometry.heights[index];
      if (top < node.scrollTop || top + height > node.scrollTop + node.clientHeight) {
        node.scrollTop = Math.max(0, top - node.clientHeight / 3);
      }
    }, [currentPage, pages, geometry]);
    if (pages === 0) return h("div", { style: S.muted }, "\u6587\u6863\u5C31\u7EEA\u540E\u663E\u793A\u9875\u9762\u7F29\u7565\u56FE\u3002");
    const first = Math.max(0, lowerBound(geometry.starts, viewport.top) - OVERSCAN);
    let last = first;
    const limit = viewport.top + viewport.height;
    while (last < pages && geometry.starts[last] < limit) last += 1;
    last = Math.min(pages - 1, last + OVERSCAN);
    const rows = [];
    for (let index = first; index <= last; index += 1) {
      const page = index + 1;
      const active = page === currentPage;
      const title = sectionAt.get(page);
      rows.push(h(
        "div",
        {
          key: page,
          style: {
            position: "absolute",
            top: geometry.starts[index] + "px",
            left: 0,
            right: 0,
            height: geometry.heights[index] + "px"
          }
        },
        title !== void 0 ? h("div", {
          style: {
            fontSize: 10,
            fontWeight: 600,
            marginBottom: 2,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            color: "var(--dsw-alias-label-secondary, rgba(160,160,160,.95))"
          }
        }, title) : null,
        h("button", {
          type: "button",
          onClick: () => {
            if (onJump !== void 0) onJump(page);
          },
          title: `\u7B2C ${page} \u9875`,
          style: {
            appearance: "none",
            display: "block",
            width: THUMB_WIDTH + "px",
            padding: 0,
            border: "1px solid " + (active ? "var(--dsw-alias-brand-primary, #4c8bf5)" : "var(--dsw-alias-border-l1, rgba(127,127,127,.3))"),
            borderRadius: 3,
            background: "transparent",
            cursor: "pointer",
            outline: active ? "2px solid var(--dsw-alias-brand-primary, rgba(76,139,245,.55))" : "none",
            outlineOffset: "1px"
          }
        }, h(ThumbImage, {
          source,
          page,
          height: geometry.heights[index] - LABEL_HEIGHT
        })),
        h("div", {
          style: {
            fontSize: 10,
            textAlign: "center",
            marginTop: 1,
            color: active ? "var(--dsw-alias-brand-primary, #4c8bf5)" : "var(--dsw-alias-label-secondary, rgba(160,160,160,.9))",
            fontWeight: active ? 700 : 400
          }
        }, String(page))
      ));
    }
    return h("div", {
      ref: scrollerRef,
      style: {
        position: "relative",
        flex: "1 1 auto",
        minHeight: 0,
        overflowY: "auto",
        // Slight inset so the active outline is never clipped by the scroll box.
        padding: "2px 2px 8px 2px",
        scrollbarGutter: "stable"
      }
    }, h("div", { style: { position: "relative", height: geometry.total + "px" } }, rows));
  }
  function lowerBound(starts, value) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = low + high >> 1;
      if (starts[middle] < value) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  // src/client/reader.js
  function ReaderContent(props) {
    reportShapeOnce(props);
    const resolvedTab = resolveTabAddress(props);
    const address = resolvedTab.address;
    const parsed = parseFileAddress(address);
    const [renderer, setRenderer] = React.useState("auto");
    const doc = useDoc(address, renderer);
    const source = doc.source;
    const rendererKind = doc.renderer;
    const [hostProbe, setHostProbe] = React.useState(void 0);
    React.useEffect(() => {
      let cancelled = false;
      void (async () => {
        try {
          const reply = await api.get("/api/probe");
          if (!cancelled) setHostProbe(reply);
        } catch (error) {
          if (!cancelled) setHostProbe({ python: false, detail: String(error && error.message ? error.message : error) });
        }
      })();
      return () => {
        cancelled = true;
      };
    }, []);
    const scrollerRef = React.useRef(null);
    const paneRef = React.useRef(null);
    const rootRef = React.useRef(null);
    const [paneWidth, setPaneWidth] = React.useState(0);
    const [zoom, setZoom] = React.useState(1);
    const [fitWidth, setFitWidth] = React.useState(true);
    const [currentPage, setCurrentPage] = React.useState(1);
    const [sideView, setSideView] = React.useState("outline");
    const [sideOpen, setSideOpen] = React.useState(true);
    const [visible, setVisible] = React.useState(() => /* @__PURE__ */ new Set([0, 1, 2]));
    const [bilingual, setBilingual] = React.useState(false);
    const [textScale, setTextScale] = React.useState(1);
    const [transRevision, setTransRevision] = React.useState(0);
    const [termRetry, setTermRetry] = React.useState("");
    const [selection, setSelection] = React.useState(void 0);
    const [highlight, setHighlight] = React.useState(void 0);
    const [searchMatches, setSearchMatches] = React.useState(() => /* @__PURE__ */ new Map());
    const [searchHit, setSearchHit] = React.useState(void 0);
    const [diagOpen, setDiagOpen] = React.useState(false);
    const [outlineMenu, setOutlineMenu] = React.useState(void 0);
    const [outlineExpansion, setOutlineExpansion] = React.useState({ mode: "default", toggled: /* @__PURE__ */ new Set() });
    const [selectionResult, setSelectionResult] = React.useState({ status: "idle" });
    const [flash, setFlash] = React.useState(void 0);
    const [refPreview, setRefPreview] = React.useState(void 0);
    const refPreviewRef = React.useRef(void 0);
    const refHoverTimer = React.useRef(0);
    const refLeaveTimer = React.useRef(0);
    const rightRef = React.useRef(null);
    const syncing = React.useRef(false);
    const selectionAbort = React.useRef(null);
    React.useEffect(() => {
      const node = paneRef.current;
      if (node === null) return void 0;
      if (typeof ResizeObserver === "undefined") {
        setPaneWidth(node.clientWidth);
        return void 0;
      }
      let frame = 0;
      const apply = () => {
        frame = 0;
        const width = node.clientWidth;
        setPaneWidth((previous) => Math.abs(previous - width) < 2 ? previous : width);
      };
      const observer = new ResizeObserver(() => {
        if (frame !== 0) return;
        frame = requestAnimationFrame(apply);
      });
      observer.observe(node);
      apply();
      return () => {
        if (frame !== 0) cancelAnimationFrame(frame);
        observer.disconnect();
      };
    }, [doc.status]);
    const sheetWidth = React.useMemo(() => {
      const available = bilingual ? Math.max(160, Math.round(paneWidth * 0.49) - COLUMN_INSET * 2) : Math.max(120, paneWidth - COLUMN_INSET * 2);
      return Math.round(fitWidth ? available : available * zoom);
    }, [paneWidth, fitWidth, zoom, bilingual]);
    const ready = doc.status === "ready" && doc.pages > 0;
    const pageSizes = React.useMemo(() => {
      if (ready && Array.isArray(doc.pageSizes) && doc.pageSizes.length === doc.pages) return doc.pageSizes;
      const count = ready ? doc.pages : 0;
      const fallback = [];
      for (let index = 0; index < count; index += 1) fallback.push([612, 792]);
      return fallback;
    }, [ready, doc.pageSizes, doc.pages]);
    const pageHeight = React.useCallback((index) => {
      const size = pageSizes[index] || pageSizes[0] || [612, 792];
      return Math.round(sheetWidth * (size[1] / size[0])) + PAGE_GAP;
    }, [pageSizes, sheetWidth]);
    const offsetOfPage = React.useCallback((page) => {
      let offset = 0;
      for (let index = 0; index < Math.min(page - 1, pageSizes.length); index += 1) offset += pageHeight(index);
      return offset;
    }, [pageSizes.length, pageHeight]);
    const jumpToPage = React.useCallback((page) => {
      const node = scrollerRef.current;
      if (node === null) return;
      node.scrollTo({ top: offsetOfPage(page), behavior: "smooth" });
      setCurrentPage(page);
    }, [offsetOfPage]);
    const jumpToHeading = React.useCallback(async (page, title) => {
      const node = scrollerRef.current;
      if (node === null) return;
      const base = offsetOfPage(page);
      node.scrollTo({ top: base, behavior: "smooth" });
      setCurrentPage(page);
      if (title === void 0 || title === null || String(title).trim() === "") return;
      if (source === void 0 || source === null) return;
      let model;
      try {
        model = await loadPageModel(source, page);
      } catch {
        return;
      }
      const words = model && Array.isArray(model.words) ? model.words : [];
      const fraction = headingOffset(words, title);
      if (fraction === void 0) return;
      const scroller = scrollerRef.current;
      if (scroller === null) return;
      const content2 = Math.max(1, pageHeight(page - 1) - PAGE_GAP);
      const top = base + fraction * content2 - scroller.clientHeight * 0.32;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTo({ top: clamp(top, 0, maxScroll), behavior: "smooth" });
    }, [offsetOfPage, pageHeight, source]);
    const pageOffsets = React.useMemo(() => {
      const offsets = [0];
      for (let index = 0; index < pageSizes.length; index += 1) offsets.push(offsets[index] + pageHeight(index));
      return offsets;
    }, [pageSizes.length, pageHeight]);
    const leftAnchor = React.useCallback((node) => {
      return scrollAnchor(pageOffsets, node.scrollTop);
    }, [pageOffsets]);
    const rightAnchor = React.useCallback((node) => {
      const sections = node.querySelectorAll("[data-trans-page]");
      if (sections.length === 0) return void 0;
      const top = node.scrollTop;
      let low = 0;
      let high = sections.length - 1;
      let found = sections[0];
      while (low <= high) {
        const mid = low + high >> 1;
        const element = sections[mid];
        if (element.offsetTop <= top + 8) {
          found = element;
          low = mid + 1;
        } else high = mid - 1;
      }
      const height = Math.max(1, found.offsetHeight);
      return {
        page: Number(found.getAttribute("data-trans-page")),
        fraction: clamp((top - found.offsetTop) / height, 0, 1)
      };
    }, []);
    const transFrom = Math.max(1, currentPage - 1);
    const transTo = Math.min(doc.pages || 1, currentPage + 2);
    const blocksByPage = useBlocksByPage(source, transFrom, transTo, bilingual && ready);
    const translation = useTranslations(address, source, blocksByPage, "zh", transFrom, transTo, bilingual && ready, transRevision);
    const scrollOwnerRef = React.useRef("left");
    const leftProgrammaticAt = React.useRef(0);
    const rightProgrammaticAt = React.useRef(0);
    const syncColumns = React.useCallback((source2) => {
      if (!bilingual || syncing.current) return;
      const left = scrollerRef.current;
      const right = rightRef.current;
      if (left === null || right === null) return;
      syncing.current = true;
      requestAnimationFrame(() => {
        syncing.current = false;
      });
      if (source2 === "left") {
        const anchor = leftAnchor(left);
        const sections = right.querySelectorAll("[data-trans-page]");
        const target = sections[anchor.page - 1];
        if (target !== void 0 && target !== null) {
          rightProgrammaticAt.current = Date.now();
          right.scrollTop = target.offsetTop + anchor.fraction * target.offsetHeight;
        }
      } else {
        const anchor = rightAnchor(right);
        if (anchor === void 0) return;
        const start = pageOffsets[anchor.page - 1] || 0;
        const end = pageOffsets[anchor.page] || start;
        leftProgrammaticAt.current = Date.now();
        left.scrollTop = start + anchor.fraction * Math.max(1, end - start);
      }
    }, [bilingual, leftAnchor, rightAnchor, pageOffsets]);
    const anchorRef = React.useRef(void 0);
    const appliedWidthRef = React.useRef(void 0);
    const anchorDocRef = React.useRef(void 0);
    const toggleBilingual = React.useCallback(() => {
      setBilingual((value) => !value);
    }, []);
    React.useLayoutEffect(() => {
      const left = scrollerRef.current;
      if (!ready || left === null) return;
      if (anchorDocRef.current !== doc.docId) {
        anchorDocRef.current = doc.docId;
        anchorRef.current = void 0;
        appliedWidthRef.current = void 0;
        scrollOwnerRef.current = "left";
        left.scrollTop = 0;
      }
      const widthChanged = appliedWidthRef.current !== void 0 && appliedWidthRef.current !== sheetWidth;
      appliedWidthRef.current = sheetWidth;
      if (anchorRef.current === void 0) {
        anchorRef.current = leftAnchor(left);
      } else if (widthChanged) {
        const anchor = anchorRef.current;
        left.scrollTop = anchorScrollTop(pageOffsets, anchor);
        setCurrentPage(anchor.page);
      }
      if (bilingual) syncColumns("left");
    }, [bilingual, sheetWidth, ready, doc.docId, leftAnchor, pageOffsets, syncColumns]);
    React.useLayoutEffect(() => {
      if (!bilingual || !ready) {
        scrollOwnerRef.current = "left";
        return;
      }
      if (scrollOwnerRef.current === "right") return;
      syncColumns("left");
    }, [bilingual, ready, blocksByPage, translation.translations, textScale, sheetWidth, syncColumns]);
    const jumpToBlock = React.useCallback(async (page, blockId) => {
      jumpToPage(page);
      try {
        let model = MODEL_CACHE.get(`${source.kind}:${doc.docId}:${page}`);
        if (model === void 0) model = await loadPageModel(source, page);
        const block = (model.blocks || []).find((entry) => entry.id === blockId);
        if (block !== void 0) {
          setFlash({ page, rect: block.rect, nonce: Date.now() });
          setTimeout(() => setFlash(void 0), 1800);
        }
      } catch {
      }
    }, [address, doc.docId, jumpToPage]);
    const requestTranslation = React.useCallback((text, force) => {
      if (!text) return;
      if (selectionAbort.current !== null) {
        try {
          selectionAbort.current.abort();
        } catch {
        }
        selectionAbort.current = null;
      }
      if (!force) {
        const cached = SELECTION_CACHE.get(text);
        if (cached !== void 0) {
          setSelectionResult({ status: "ready", text: cached, cached: true });
          return;
        }
      }
      const controller = new AbortController();
      selectionAbort.current = controller;
      setSelectionResult({ status: "loading" });
      void (async () => {
        try {
          const reply = await api.postJson("/api/translate/text", { text, lang: "zh", address }, controller.signal);
          if (controller.signal.aborted || selectionAbort.current !== controller) return;
          if (reply.ok) {
            SELECTION_CACHE.set(text, reply.text);
            setSelectionResult({ status: "ready", text: reply.text, model: reply.model });
          } else {
            setSelectionResult({ status: "error", message: reply.message || "\u7FFB\u8BD1\u5931\u8D25" });
          }
        } catch (error) {
          if (controller.signal.aborted || selectionAbort.current !== controller) return;
          setSelectionResult({ status: "error", message: String(error && error.message ? error.message : error) });
        }
      })();
    }, []);
    const readSelectedRange = React.useCallback(() => {
      const node = scrollerRef.current;
      if (node === null) return void 0;
      if (typeof window === "undefined") return void 0;
      const sel = window.getSelection();
      if (sel === null || sel === void 0 || sel.isCollapsed || sel.rangeCount === 0) return void 0;
      const range = sel.getRangeAt(0);
      const all = node.querySelectorAll("span[data-w]");
      let first;
      let last;
      let page;
      let lastOnPage;
      for (let index = 0; index < all.length; index += 1) {
        const span = all[index];
        if (!range.intersectsNode(span)) continue;
        if (first === void 0) {
          first = span;
          page = Number(span.getAttribute("data-page"));
        }
        if (Number(span.getAttribute("data-page")) === page) lastOnPage = span;
        last = span;
      }
      if (first === void 0 || last === void 0) return void 0;
      return {
        page,
        fromWord: Number(first.getAttribute("data-w")),
        toWord: Number((lastOnPage || first).getAttribute("data-w"))
      };
    }, []);
    React.useEffect(() => {
      if (typeof document === "undefined") return void 0;
      let frame;
      const onChange = () => {
        if (frame !== void 0) return;
        frame = requestAnimationFrame(() => {
          frame = void 0;
          setHighlight(readSelectedRange());
        });
      };
      document.addEventListener("selectionchange", onChange);
      return () => {
        document.removeEventListener("selectionchange", onChange);
        if (frame !== void 0) cancelAnimationFrame(frame);
      };
    }, [readSelectedRange]);
    const captureSelection = React.useCallback(() => {
      const node = scrollerRef.current;
      const pane = paneRef.current;
      if (node === null || pane === null) return;
      const sel = window.getSelection();
      if (sel === null || sel === void 0 || sel.isCollapsed || sel.rangeCount === 0) {
        setSelection(void 0);
        setHighlight(void 0);
        return;
      }
      const range = sel.getRangeAt(0);
      const spans = [];
      const all = node.querySelectorAll("span[data-w]");
      for (let index = 0; index < all.length; index += 1) {
        const span = all[index];
        if (range.intersectsNode(span)) spans.push(span);
      }
      if (spans.length === 0) {
        setSelection(void 0);
        setHighlight(void 0);
        return;
      }
      let text = "";
      let lastPage = "";
      for (const span of spans) {
        const page = span.getAttribute("data-page");
        if (lastPage !== "" && page !== lastPage) text += "\n";
        else if (text !== "") text += " ";
        text += span.textContent;
        lastPage = page;
      }
      text = text.trim();
      if (text === "") {
        setSelection(void 0);
        setHighlight(void 0);
        return;
      }
      const rect = range.getBoundingClientRect();
      const paneRect = pane.getBoundingClientRect();
      const firstPage = Number(spans[0].getAttribute("data-page"));
      let lastOnFirstPage = spans[0];
      for (const span of spans) {
        if (Number(span.getAttribute("data-page")) === firstPage) lastOnFirstPage = span;
      }
      const range0 = {
        page: firstPage,
        fromWord: Number(spans[0].getAttribute("data-w")),
        toWord: Number(lastOnFirstPage.getAttribute("data-w"))
      };
      setHighlight(range0);
      setSelection({
        text,
        page: range0.page,
        fromWord: range0.fromWord,
        toWord: range0.toWord,
        left: rect.left - paneRect.left,
        top: rect.bottom - paneRect.top + 6,
        maxLeft: Math.max(8, paneRect.width - 352)
      });
      requestTranslation(text, false);
    }, [requestTranslation]);
    const translateSelection = React.useCallback(async () => {
      if (selection === void 0 || !selection.text) return;
      requestTranslation(selection.text, true);
    }, [selection, requestTranslation]);
    const copySelection = React.useCallback(() => {
      if (selection === void 0) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) void navigator.clipboard.writeText(selection.text);
      } catch {
      }
    }, [selection]);
    const notes = useAnnotations(address, source, ready);
    const annotationRoute = source !== void 0 && source.kind === "browser" ? "/api/lite/annotations" : "/api/annotations";
    const [editingNote, setEditingNote] = React.useState(void 0);
    const [noteExport, setNoteExport] = React.useState({ state: "idle", message: "" });
    const createHighlight = React.useCallback(async (color) => {
      if (selection === void 0) return;
      const page = selection.page;
      try {
        let model = MODEL_CACHE.get(`${source.kind}:${doc.docId}:${page}`);
        if (model === void 0) model = await loadPageModel(source, page);
        const words = model.words || [];
        const from = clamp(Number(selection.fromWord) || 0, 0, Math.max(0, words.length - 1));
        const to = clamp(Number(selection.toWord) || from, from, Math.max(0, words.length - 1));
        const exact = words.slice(from, to + 1).map((word) => word.t).join(" ");
        const prefix = words.slice(Math.max(0, from - 16), from).map((word) => word.t).join(" ");
        const suffix = words.slice(to + 1, Math.min(words.length, to + 17)).map((word) => word.t).join(" ");
        const reply = await api.postJson(annotationRoute, {
          address,
          action: "create",
          docId: doc.docId,
          page,
          quote: { exact, prefix, suffix },
          position: { startWord: from, endWord: to },
          rects: rangeRects(words, from, to),
          color,
          comment: "",
          author: "user"
        });
        if (reply.ok) {
          notes.reload();
          setSelection(void 0);
          setSideView("notes");
          setSideOpen(true);
        }
      } catch (error) {
        report("highlight", error);
      }
    }, [selection, address, doc.docId, notes]);
    const deleteNote = React.useCallback(async (annotation) => {
      try {
        await api.postJson(annotationRoute, { address, action: "delete", id: annotation.id });
        notes.reload();
      } catch (error) {
        report("annotation-delete", error);
      }
    }, [address, notes]);
    const saveNoteComment = React.useCallback(async (annotation, comment) => {
      try {
        const reply = await api.postJson(annotationRoute, { address, action: "comment", id: annotation.id, comment });
        if (reply === void 0 || reply === null || reply.ok === false) {
          throw new Error(reply && (reply.message || reply.code) || "\u6279\u6CE8\u4FDD\u5B58\u5931\u8D25");
        }
        notes.reload();
        setEditingNote(void 0);
      } catch (error) {
        report("annotation-comment", error);
        throw error;
      }
    }, [address, notes]);
    const focusAnnotation = React.useCallback((annotation) => {
      jumpToPage(annotation.page);
      const rect = (annotation.rects || [])[0];
      if (rect !== void 0) {
        setFlash({ page: annotation.page, rect, nonce: Date.now() });
        setTimeout(() => setFlash(void 0), 1800);
      }
    }, [jumpToPage]);
    const exportNotes = React.useCallback(async () => {
      setNoteExport({ state: "busy", message: "" });
      try {
        const reply = await api.postJson("/api/annotations/export", { address });
        if (reply && reply.ok === true) {
          setNoteExport({
            state: "done",
            message: `\u5DF2\u5199\u5165 ${reply.path}\uFF08${reply.applied} \u6761${reply.skipped ? `\uFF0C\u8DF3\u8FC7 ${reply.skipped} \u6761` : ""}\uFF09`
          });
        } else {
          setNoteExport({ state: "error", message: reply && (reply.message || reply.code) || "\u5BFC\u51FA\u5931\u8D25" });
        }
      } catch (error) {
        report("annotations-export", error);
        setNoteExport({ state: "error", message: String(error && error.message ? error.message : error) });
      }
    }, [address]);
    const exportNotesMarkdown = React.useCallback(async () => {
      setNoteExport({ state: "busy", message: "" });
      try {
        const reply = await api.postJson("/api/annotations/export-notes", { address, format: "md" });
        if (reply && reply.ok === true) {
          setNoteExport({ state: "done", message: `\u5DF2\u5199\u5165 ${reply.path}\uFF08${reply.count} \u6761\uFF09` });
        } else {
          setNoteExport({ state: "error", message: reply && (reply.message || reply.code) || "\u5BFC\u51FA\u5931\u8D25" });
        }
      } catch (error) {
        report("annotations-export-notes", error);
        setNoteExport({ state: "error", message: String(error && error.message ? error.message : error) });
      }
    }, [address]);
    const showRefPreview = React.useCallback((ref, rect) => {
      clearTimeout(refLeaveTimer.current);
      const current = refPreviewRef.current;
      if (current !== void 0 && current.ref.targetPage === ref.targetPage && current.ref.label === ref.label) {
        clearTimeout(refHoverTimer.current);
        return;
      }
      clearTimeout(refHoverTimer.current);
      refHoverTimer.current = setTimeout(() => {
        const width = typeof window !== "undefined" ? window.innerWidth : 1200;
        const height = typeof window !== "undefined" ? window.innerHeight : 800;
        const x = Math.max(8, Math.min(rect.left, width - 316));
        const below = rect.bottom + 8;
        const y = below + 330 > height ? Math.max(8, rect.top - 330) : below;
        const next = { ref, x, y };
        refPreviewRef.current = next;
        setRefPreview(next);
      }, 320);
    }, []);
    const hideRefPreview = React.useCallback(() => {
      clearTimeout(refHoverTimer.current);
      refLeaveTimer.current = setTimeout(() => {
        refPreviewRef.current = void 0;
        setRefPreview(void 0);
      }, 160);
    }, []);
    const holdRefPreview = React.useCallback(() => {
      clearTimeout(refLeaveTimer.current);
    }, []);
    const closeRefPreview = React.useCallback(() => {
      clearTimeout(refHoverTimer.current);
      clearTimeout(refLeaveTimer.current);
      refPreviewRef.current = void 0;
      setRefPreview(void 0);
    }, []);
    const [explainState, setExplainState] = React.useState({ status: "idle" });
    const explainRun = React.useRef(0);
    const explainAbort = React.useRef(null);
    React.useEffect(() => () => {
      explainRun.current += 1;
      if (explainAbort.current !== null) {
        try {
          explainAbort.current.abort();
        } catch {
        }
        explainAbort.current = null;
      }
    }, []);
    const runExplain = React.useCallback(async () => {
      if (selection === void 0 || !selection.text) return;
      if (explainAbort.current !== null) {
        try {
          explainAbort.current.abort();
        } catch {
        }
      }
      const controller = new AbortController();
      explainAbort.current = controller;
      explainRun.current += 1;
      const runId = explainRun.current;
      const stale = () => controller.signal.aborted || explainRun.current !== runId;
      setSideOpen(true);
      setSideView("explain");
      setExplainState({ status: "loading", streamText: "" });
      try {
        let finished;
        let failure;
        const browserExplain = source !== void 0 && source.kind === "browser";
        if (browserExplain) {
          const reply = await api.postJson("/api/lite/explain", {
            address,
            page: selection.page,
            text: selection.text,
            document: doc.fileName
          }, controller.signal);
          if (stale()) return;
          if (reply.ok) setExplainState({ status: "ready", data: reply.explanation });
          else setExplainState({ status: "error", message: reply.message || reply.code || "\u89E3\u91CA\u5931\u8D25" });
          return;
        }
        await api.postStream("/api/explain?stream=1", {
          address,
          page: selection.page,
          text: selection.text,
          document: doc.fileName
        }, (event) => {
          if (stale()) return;
          if (event.type === "delta" && typeof event.text === "string") {
            setExplainState((previous) => ({
              status: "loading",
              streamText: (previous.streamText || "") + event.text
            }));
          } else if (event.type === "done") {
            finished = event.explanation;
          } else if (event.type === "error") {
            failure = event.message || "\u89E3\u91CA\u5931\u8D25";
          }
        }, controller.signal);
        if (stale()) return;
        if (failure !== void 0) setExplainState({ status: "error", message: failure });
        else if (finished !== void 0) setExplainState({ status: "ready", data: finished });
        else setExplainState({ status: "error", message: "\u89E3\u91CA\u6D41\u4E2D\u65AD" });
      } catch (error) {
        if (stale()) return;
        report("explain", error);
        setExplainState({ status: "error", message: String(error && error.message ? error.message : error) });
      } finally {
        if (explainAbort.current === controller) explainAbort.current = null;
      }
    }, [selection, address, doc.fileName, source]);
    const restoreKeyRef = React.useRef(void 0);
    React.useEffect(() => {
      const node = scrollerRef.current;
      if (node === null || doc.status !== "ready" || paneWidth <= 0) return void 0;
      const key = doc.docId;
      if (restoreKeyRef.current !== key) {
        restoreKeyRef.current = key;
        const saved = SCROLL_MEMORY.get(key);
        if (saved !== void 0 && saved !== null) {
          const anchor = typeof saved === "number" ? scrollAnchor(pageOffsets, saved) : saved;
          node.scrollTop = anchorScrollTop(pageOffsets, anchor);
          anchorRef.current = { page: anchor.page, fraction: anchor.fraction };
          setCurrentPage(anchor.page);
        }
      }
      return () => {
        const anchor = anchorRef.current;
        if (anchor !== void 0) SCROLL_MEMORY.set(key, { page: anchor.page, fraction: anchor.fraction });
      };
    }, [doc.status, doc.docId, paneWidth]);
    React.useEffect(() => {
      if (doc.status !== "ready") return;
      reportStats(`open:${doc.renderer || "unknown"}`);
    }, [doc.status, doc.docId, doc.renderer]);
    React.useEffect(() => {
      if (doc.status !== "ready" || doc.docId === void 0) return void 0;
      const kind = doc.renderer === "browser" ? "browser" : "host";
      const added = [];
      for (const index of visible) {
        const key = `${kind}:${doc.docId}:${index + 1}`;
        PINNED_MODELS.add(key);
        added.push(key);
      }
      return () => {
        for (const key of added) PINNED_MODELS.delete(key);
      };
    }, [visible, doc.status, doc.docId, doc.renderer]);
    React.useEffect(() => {
      const node = scrollerRef.current;
      if (node === null || doc.status !== "ready" || typeof IntersectionObserver === "undefined") return void 0;
      const observer = new IntersectionObserver((entries) => {
        setVisible((previous) => {
          const next = new Set(previous);
          let changed = false;
          for (const entry of entries) {
            const index = Number(entry.target.getAttribute("data-page-index"));
            if (!Number.isFinite(index)) continue;
            if (entry.isIntersecting) {
              for (let delta = -1; delta <= 1; delta += 1) {
                if (!next.has(index + delta)) {
                  next.add(index + delta);
                  changed = true;
                }
              }
            } else if (entry.intersectionRatio === 0 && next.has(index)) {
              next.delete(index);
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      }, { root: node, rootMargin: "1200px 0px", threshold: [0, 0.01] });
      const targets = node.querySelectorAll("[data-page-index]");
      for (let index = 0; index < targets.length; index += 1) observer.observe(targets[index]);
      return () => observer.disconnect();
    }, [doc.status, doc.docId, sheetWidth]);
    const onScroll = React.useCallback(() => {
      const node = scrollerRef.current;
      if (node === null || !ready) return;
      if (Date.now() - leftProgrammaticAt.current > 120) scrollOwnerRef.current = "left";
      const anchor = scrollAnchor(pageOffsets, node.scrollTop);
      anchorRef.current = anchor;
      setCurrentPage((current) => current === anchor.page ? current : anchor.page);
      syncColumns("left");
    }, [ready, pageOffsets, syncColumns]);
    const adjacentSection = React.useCallback(
      (fromPage, direction) => adjacentSectionRow(doc.outline, fromPage, direction),
      [doc.outline]
    );
    const onKeyDown = React.useCallback((event) => {
      const target = event.target;
      const tag = target && target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || target && target.isContentEditable) return;
      const root = rootRef.current;
      if (root === null) return;
      if (ACTIVE_READER.current !== root) {
        if (!root.contains(target)) return;
        ACTIVE_READER.current = root;
      }
      const pages = doc.pages || 1;
      const key = event.key;
      const meta = event.ctrlKey || event.metaKey;
      if (meta && (key === "f" || key === "F")) {
        event.preventDefault();
        setSideOpen(true);
        setSideView("search");
        return;
      }
      if (key === "Escape") {
        setSelection(void 0);
        setHighlight(void 0);
        setSideView((current) => current === "search" ? "outline" : current);
        return;
      }
      if (meta && (key === "=" || key === "+")) {
        event.preventDefault();
        setFitWidth(false);
        setZoom((value) => clamp(Number((value + 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX));
        return;
      }
      if (meta && key === "-") {
        event.preventDefault();
        setFitWidth(false);
        setZoom((value) => clamp(Number((value - 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX));
        return;
      }
      if (meta && key === "0") {
        event.preventDefault();
        setFitWidth(true);
        setZoom(1);
        return;
      }
      if (meta || event.altKey) return;
      if (key === "PageDown" || key === "j") {
        jumpToPage(clamp(currentPage + 1, 1, pages));
        event.preventDefault();
        return;
      }
      if (key === "PageUp" || key === "k") {
        jumpToPage(clamp(currentPage - 1, 1, pages));
        event.preventDefault();
        return;
      }
      if (key === "Home") {
        jumpToPage(1);
        event.preventDefault();
        return;
      }
      if (key === "End") {
        jumpToPage(pages);
        event.preventDefault();
        return;
      }
      if (key === "n" || key === "p") {
        const section = adjacentSection(currentPage, key === "n" ? 1 : -1);
        if (section !== void 0) {
          void jumpToHeading(section.page, section.title);
          event.preventDefault();
        }
        return;
      }
      if (key === "b") {
        toggleBilingual();
        event.preventDefault();
        return;
      }
      if (key === "t" || key === "g") {
        setSideOpen(true);
        setSideView(key === "t" ? "terms" : "kb");
        event.preventDefault();
      }
    }, [currentPage, doc.pages, doc.outline, jumpToPage, jumpToHeading, adjacentSection, toggleBilingual]);
    React.useEffect(() => {
      const root = rootRef.current;
      if (root === null) return void 0;
      const claim = () => {
        ACTIVE_READER.current = root;
      };
      if (ACTIVE_READER.current === null) claim();
      root.addEventListener("focusin", claim);
      root.addEventListener("mousedown", claim);
      return () => {
        root.removeEventListener("focusin", claim);
        root.removeEventListener("mousedown", claim);
        if (ACTIVE_READER.current === root) ACTIVE_READER.current = null;
      };
    }, []);
    React.useEffect(() => {
      if (typeof window === "undefined") return void 0;
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [onKeyDown]);
    const outlineTree = React.useMemo(
      () => ready && Array.isArray(doc.outline) ? buildOutlineTree(doc.outline) : [],
      [ready, doc.outline]
    );
    const openOutlineMenu = React.useCallback((event) => {
      event.preventDefault();
      event.stopPropagation();
      const root = rootRef.current;
      if (root === null) return;
      const rect = root.getBoundingClientRect();
      const MENU_W = 132;
      const MENU_H = 78;
      setOutlineMenu({
        x: clamp(event.clientX - rect.left, 4, Math.max(4, rect.width - MENU_W - 4)),
        y: clamp(event.clientY - rect.top, 4, Math.max(4, rect.height - MENU_H - 4))
      });
    }, []);
    React.useEffect(() => {
      if (outlineMenu === void 0) return void 0;
      const onPointerDown = (event) => {
        if (!isPressOutside(event.target, "[data-pr-outline-menu]")) return;
        setOutlineMenu(void 0);
      };
      const onKey = (event) => {
        if (event.key === "Escape") setOutlineMenu(void 0);
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKey, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKey, true);
      };
    }, [outlineMenu]);
    const applyExpansion = React.useCallback((mode) => {
      setOutlineExpansion({ mode, toggled: /* @__PURE__ */ new Set() });
      setOutlineMenu(void 0);
    }, []);
    const toggleOutlineNode = React.useCallback((path) => {
      setOutlineExpansion((current) => {
        const toggled = new Set(current.toggled);
        if (toggled.has(path)) toggled.delete(path);
        else toggled.add(path);
        return { mode: current.mode, toggled };
      });
    }, []);
    const toolbar = h(
      "div",
      { style: S.toolbar },
      h(Btn, {
        title: "\u76EE\u5F55 / \u641C\u7D22",
        active: sideOpen,
        onClick: () => setSideOpen((value) => !value)
      }, sideOpen ? "\u25E7 \u9690\u85CF\u4FA7\u680F" : "\u25E8 \u4FA7\u680F"),
      ready ? h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 4 } },
        h(Btn, { title: "\u4E0A\u4E00\u9875 (k)", onClick: () => jumpToPage(clamp(currentPage - 1, 1, doc.pages)) }, "\u2039"),
        h(PageBox, { page: currentPage, pages: doc.pages, onJump: jumpToPage }),
        h("span", { style: S.muted }, `/ ${doc.pages}`),
        h(Btn, { title: "\u4E0B\u4E00\u9875 (j)", onClick: () => jumpToPage(clamp(currentPage + 1, 1, doc.pages)) }, "\u203A")
      ) : null,
      h("div", { style: S.spacer }),
      ready ? h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 4 } },
        h(Btn, {
          onClick: () => {
            const order = ["auto", "host", "browser"];
            const next = order[(order.indexOf(renderer) + 1) % order.length];
            setRenderer(next);
          },
          title: renderer === "auto" ? `\u6E32\u67D3\u5668\uFF1A\u81EA\u52A8\uFF08\u5F53\u524D ${rendererKind === "browser" ? "pdf.js" : "Host"}\uFF09\u2014\u70B9\u51FB\u5207\u6362\u5230 Host` : renderer === "host" ? "\u6E32\u67D3\u5668\uFF1AHost / Python\u2014\u70B9\u51FB\u5207\u6362\u5230 pdf.js" : "\u6E32\u67D3\u5668\uFF1Apdf.js / \u6D4F\u89C8\u5668\u2014\u70B9\u51FB\u5207\u6362\u5230\u81EA\u52A8"
        }, renderer === "auto" ? rendererKind === "browser" ? "\u81EA\u52A8\xB7pdf.js" : "\u81EA\u52A8\xB7Host" : renderer === "host" ? "Host" : "pdf.js"),
        hostProbe !== void 0 && hostProbe.python !== true ? h("span", { style: sx(S.muted, { fontSize: 10 }) }, "Python \u4E0D\u53EF\u7528\uFF0C\u5DF2\u5207\u5230 pdf.js") : null,
        h(Btn, {
          title: "\u53CC\u8BED\u5BF9\u7167\uFF08\u5DE6\u539F\u6587 / \u53F3\u8BD1\u6587\uFF09",
          active: bilingual,
          onClick: toggleBilingual
        }, bilingual ? "\u53CC\u8BED \u2713" : "\u53CC\u8BED"),
        bilingual && translation.status.state === "running" ? h("span", { style: S.muted }, `${translation.status.done}/${translation.status.total}`) : null,
        bilingual && translation.status.state === "partial" ? h("span", { style: sx(S.muted, { color: "var(--dsw-alias-state-error-primary, #c62828)" }) }, `\u5931\u8D25 ${translation.status.failed}`) : null,
        bilingual && translation.status.state === "failed" ? h("span", {
          style: sx(S.muted, { color: "var(--dsw-alias-state-error-primary, #c62828)", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
          title: (translation.status.errors || []).map((item) => item.error).join("\n") || "\u7FFB\u8BD1\u5931\u8D25"
        }, "\u7FFB\u8BD1\u5931\u8D25\uFF1A" + String(((translation.status.errors || [])[0] || {}).error || "\u672A\u77E5\u9519\u8BEF").slice(0, 48)) : null,
        bilingual && translation.status.state !== "running" && (translation.status.reused || 0) > 0 ? h("span", {
          style: S.muted,
          title: `\u672C\u6B21\u8BD1\u6587\u91CC\u6709 ${translation.status.reused} \u5757\u76F4\u63A5\u590D\u7528\u4E86\u8DE8\u6587\u6863\u8BD1\u6587\u8BB0\u5FC6${(translation.status.fuzzy || 0) > 0 ? `\uFF08\u5176\u4E2D ${translation.status.fuzzy} \u5757\u4E3A\u8FD1\u4F3C\u547D\u4E2D\uFF1A\u4EC5\u51A0\u8BCD/\u5173\u7CFB\u4EE3\u8BCD\u5DEE\u5F02\uFF0C\u4E14\u5DF2\u901A\u8FC7\u672F\u8BED\u8868\u6821\u9A8C\uFF09` : ""}\uFF0C\u672A\u91CD\u590D\u8C03\u7528\u6A21\u578B\u3002`
        }, `\u8BB0\u5FC6\u590D\u7528 ${translation.status.reused}${(translation.status.fuzzy || 0) > 0 ? `\uFF08\u8FD1\u4F3C ${translation.status.fuzzy}\uFF09` : ""}`) : null,
        bilingual && translation.status.state !== "running" && doc.pages > 0 ? h(Btn, {
          title: "\u628A\u6574\u4EFD\u6587\u6863\u9884\u5148\u7FFB\u8BD1\u4E00\u904D\uFF08\u7ED3\u679C\u843D\u76D8\u7F13\u5B58\uFF0C\u91CD\u5F00\u4E0D\u91CD\u590D\u4ED8\u8D39\uFF09",
          onClick: async () => {
            try {
              if (rendererKind === "browser") return;
              await api.postJson("/api/translate/start", { address, from: 1, to: doc.pages, lang: "zh", mode: "full" });
            } catch (error) {
              report("translate-full", error);
            }
          },
          disabled: rendererKind === "browser"
        }, "\u5168\u4E66\u7FFB\u8BD1") : null,
        bilingual && (translation.termMisses || []).length > 0 ? h(Btn, {
          // The model was told to use the glossary and did not. Say so, and
          // offer to redo just those blocks instead of silently serving an
          // inconsistent name.
          title: "\u4EE5\u4E0B\u672F\u8BED\u5728\u8FD9\u4E9B\u6BB5\u843D\u7684\u8BD1\u6587\u4E2D\u672A\u4F7F\u7528\u65E2\u5B9A\u8BD1\u540D\uFF0C\u70B9\u51FB\u91CD\u8BD1\uFF1A\n" + [...new Map((translation.termMisses || []).map((m) => [m.id + "|" + m.en, m])).values()].slice(0, 10).map((m) => `${m.en} \u2192 ${m.zh}`).join("\n"),
          onClick: async () => {
            const blockIds = [...new Set((translation.termMisses || []).map((m) => m.id))];
            if (blockIds.length === 0) return;
            setTermRetry("retrying");
            try {
              await api.postJson("/api/translate/retry", { address, lang: "zh", blockIds });
              setTransRevision((value) => value + 1);
            } catch (error) {
              report("translate-retry", error);
            } finally {
              setTermRetry("");
            }
          },
          disabled: termRetry !== "" || rendererKind === "browser"
        }, termRetry === "retrying" ? "\u91CD\u8BD1\u4E2D\u2026" : `\u672F\u8BED\u672A\u547D\u4E2D ${[...new Set((translation.termMisses || []).map((m) => m.id))].length}`) : null,
        bilingual ? h(
          "span",
          { style: { display: "flex", alignItems: "center", gap: 2 } },
          h(Btn, {
            title: "\u8BD1\u6587\u5B57\u53F7\u53D8\u5C0F",
            onClick: () => setTextScale((value) => clamp(Number((value - 0.15).toFixed(2)), 0.6, 4))
          }, "A\u2212"),
          h("span", { style: sx(S.muted, { minWidth: 30, textAlign: "center" }) }, `${Math.round(textScale * 100)}%`),
          h(Btn, {
            title: "\u8BD1\u6587\u5B57\u53F7\u53D8\u5927",
            onClick: () => setTextScale((value) => clamp(Number((value + 0.15).toFixed(2)), 0.6, 4))
          }, "A+")
        ) : null,
        h(Btn, {
          title: "\u7F29\u5C0F",
          onClick: () => {
            setFitWidth(false);
            setZoom((value) => clamp(Number((value - 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX));
          }
        }, "\u2212"),
        h(
          "span",
          { style: sx(S.muted, { minWidth: 44, textAlign: "center" }) },
          fitWidth ? "\u9002\u5E94\u5BBD\u5EA6" : `${Math.round(zoom * 100)}%`
        ),
        h(Btn, {
          title: "\u653E\u5927",
          onClick: () => {
            setFitWidth(false);
            setZoom((value) => clamp(Number((value + 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX));
          }
        }, "+"),
        h(Btn, { title: "\u9002\u5E94\u5BBD\u5EA6", active: fitWidth, onClick: () => {
          setFitWidth(true);
          setZoom(1);
        } }, "\u2922")
      ) : null
    );
    const sidePanel = sideOpen ? h(
      "div",
      { style: S.side },
      h(
        "div",
        { style: { display: "flex", gap: 4, marginBottom: 6 } },
        h(Btn, { active: sideView === "outline", onClick: () => setSideView("outline") }, "\u76EE\u5F55"),
        h(Btn, { active: sideView === "thumbs", onClick: () => setSideView("thumbs") }, "\u7F29\u7565\u56FE"),
        h(Btn, { active: sideView === "search", onClick: () => setSideView("search") }, "\u641C\u7D22"),
        h(Btn, { active: sideView === "notes", onClick: () => setSideView("notes") }, `\u6807\u6CE8 ${notes.items.length > 0 ? notes.items.length : ""}`.trim()),
        h(Btn, { active: sideView === "explain", onClick: () => setSideView("explain") }, "\u89E3\u91CA"),
        h(Btn, { active: sideView === "terms", onClick: () => setSideView("terms") }, "\u672F\u8BED"),
        h(Btn, { active: sideView === "kb", onClick: () => setSideView("kb") }, "\u77E5\u8BC6\u5E93"),
        h(Btn, { active: sideView === "info", onClick: () => setSideView("info") }, "\u4FE1\u606F")
      ),
      sideView === "terms" ? h(TermsPanel, {
        address,
        onApplied: () => {
          setTransRevision((value) => value + 1);
        }
      }) : null,
      sideView === "kb" ? h(KbPanel, {
        address,
        onOpenPath: (path) => {
          if (SIDEBAR === null || typeof SIDEBAR.openResource !== "function") return;
          try {
            SIDEBAR.openResource(addressOfPath(path));
          } catch (error) {
            report("kb-open", error);
          }
        }
      }) : null,
      sideView === "explain" ? h(ExplainCard, {
        state: explainState,
        onJump: (page) => jumpToPage(page),
        onRerun: () => {
          void runExplain();
        }
      }) : null,
      sideView === "notes" ? h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 4 } },
        notes.items.length > 0 ? h(
          "div",
          { style: { display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" } },
          h(Btn, {
            title: "\u628A\u6807\u6CE8\u5199\u56DE PDF\uFF08\u53E6\u5B58\u4E3A <\u540D\u79F0>-annotated.pdf\uFF0C\u4E0D\u6539\u539F\u6587\u4EF6\uFF09",
            onClick: () => {
              void exportNotes();
            },
            disabled: noteExport.state === "busy"
          }, noteExport.state === "busy" ? "\u5BFC\u51FA\u4E2D\u2026" : "\u5BFC\u51FA\u5230 PDF"),
          h(Btn, {
            title: "\u628A\u6807\u6CE8\u4E0E\u8BC4\u8BBA\u5BFC\u51FA\u4E3A Markdown\uFF08<\u540D\u79F0>-notes.md\uFF0C\u4E0E\u6E90\u6587\u6863\u540C\u76EE\u5F55\uFF09",
            onClick: () => {
              void exportNotesMarkdown();
            },
            disabled: noteExport.state === "busy"
          }, "\u5BFC\u51FA\u7B14\u8BB0"),
          noteExport.message !== "" ? h("span", {
            style: sx(S.muted, {
              fontSize: 10,
              wordBreak: "break-all",
              color: noteExport.state === "error" ? "var(--dsw-alias-state-error-primary, #c62828)" : void 0
            })
          }, noteExport.message) : null
        ) : null,
        notes.items.length === 0 ? h("div", { style: S.muted }, "\u8FD8\u6CA1\u6709\u6807\u6CE8\u3002\u9009\u4E2D\u6B63\u6587\u540E\u70B9\u300C\u9AD8\u4EAE\u300D\u5373\u53EF\u3002") : notes.items.map((annotation) => {
          const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow;
          const editing = editingNote !== void 0 && editingNote.id === annotation.id;
          return h(
            "div",
            {
              key: annotation.id,
              style: {
                borderLeft: "3px solid " + palette.line,
                background: palette.fill,
                borderRadius: 4,
                padding: "4px 6px",
                marginBottom: 6
              }
            },
            h(
              "div",
              { style: { display: "flex", gap: 6, alignItems: "baseline" } },
              h("button", {
                type: "button",
                onClick: () => focusAnnotation(annotation),
                style: { border: "none", background: "transparent", cursor: "pointer", padding: 0, color: "inherit", fontWeight: 600, fontSize: 11 },
                title: "\u8DF3\u5230\u4F4D\u7F6E"
              }, "p." + annotation.page),
              annotation.status === "shifted" ? h("span", { style: sx(S.muted, { fontSize: 10 }) }, "\u4F4D\u7F6E\u5DF2\u4FEE\u6B63") : null,
              annotation.status === "orphaned" ? h("span", { style: { fontSize: 10, color: "var(--dsw-alias-state-error-primary, #c62828)" } }, "\u5DF2\u5931\u6548") : null,
              h("div", { style: S.spacer }),
              h("button", {
                type: "button",
                onClick: () => setEditingNote(editing ? void 0 : { id: annotation.id, draft: annotation.comment || "" }),
                style: { border: "none", background: "transparent", cursor: "pointer", padding: 0, color: "inherit", fontSize: 11 },
                title: "\u7F16\u8F91\u8BC4\u8BBA"
              }, "\u270E"),
              h("button", {
                type: "button",
                onClick: () => {
                  void deleteNote(annotation);
                },
                style: { border: "none", background: "transparent", cursor: "pointer", padding: 0, color: "inherit", fontSize: 11 },
                title: "\u5220\u9664"
              }, "\u2715")
            ),
            h(
              "div",
              { style: { fontSize: 11, lineHeight: "16px", opacity: 0.85, maxHeight: 40, overflow: "hidden" } },
              annotation.quote && annotation.quote.exact || ""
            ),
            editing ? h(
              "div",
              { style: { marginTop: 4 } },
              h("textarea", {
                value: editingNote.draft,
                onChange: (event) => setEditingNote({ id: annotation.id, draft: event.target.value }),
                rows: 3,
                style: sx(S.input, { width: "100%", boxSizing: "border-box", fontSize: 12, resize: "vertical" }),
                placeholder: "\u5199\u4E0B\u8FD9\u6BB5\u7684\u8BC4\u8BBA\u2026"
              }),
              h(
                "div",
                { style: { display: "flex", gap: 4, marginTop: 4 } },
                h(Btn, { onClick: () => {
                  void saveNoteComment(annotation, editingNote.draft).catch(() => void 0);
                } }, "\u4FDD\u5B58"),
                h(Btn, { onClick: () => setEditingNote(void 0) }, "\u53D6\u6D88")
              )
            ) : annotation.comment ? h("div", { style: { fontSize: 11, marginTop: 3, whiteSpace: "pre-wrap" } }, annotation.comment) : null
          );
        })
      ) : null,
      sideView === "thumbs" ? h(ThumbsPanel, {
        source,
        doc,
        currentPage,
        onJump: jumpToPage
      }) : null,
      sideView === "outline" ? outlineTree.length === 0 ? h("div", { style: S.muted }, ready ? "\u8FD9\u4EFD PDF \u6CA1\u6709\u4E66\u7B7E\u3002" : "\u6587\u6863\u5C31\u7EEA\u540E\u663E\u793A\u76EE\u5F55\u3002") : h("div", {
        onContextMenu: openOutlineMenu,
        title: "\u53F3\u952E\uFF1A\u5168\u5C55\u5F00 / \u5168\u6536\u8D77",
        style: { display: "flex", flexDirection: "column", gap: 2, flex: "1 1 auto", minHeight: 0 }
      }, outlineTree.map((node, index) => h(OutlineNode, {
        key: index,
        node,
        depth: 0,
        // The path is the node's address in the tree, used as the key for
        // per-row expansion overrides.
        path: String(index),
        expansion: outlineExpansion,
        onToggle: toggleOutlineNode,
        onJump: (page, title) => {
          void jumpToHeading(page, title);
        }
      }))) : null,
      sideView === "search" ? h(SearchPanel, {
        source,
        onJump: jumpToPage,
        onMatches: setSearchMatches,
        onActive: setSearchHit
      }) : null,
      sideView === "info" ? h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 4 } },
        h("div", { style: S.muted }, "\u6587\u4EF6"),
        h("div", { style: { wordBreak: "break-all", fontSize: 12 } }, parsed && parsed.path || address),
        ready ? h("div", { style: sx(S.muted, { marginTop: 8 }) }, "\u7EDF\u8BA1") : null,
        ready ? h(
          "div",
          { style: { fontSize: 12, lineHeight: "19px" } },
          `\u9875\u6570 ${doc.pages}`,
          h("br"),
          `\u8BCD ${doc.stats && doc.stats.words ? doc.stats.words : "-"}`,
          h("br"),
          `\u6BB5\u843D\u5757 ${doc.stats && doc.stats.blocks ? doc.stats.blocks : "-"}`,
          h("br"),
          `\u4E66\u7B7E ${Array.isArray(doc.outline) ? doc.outline.length : 0}`,
          h("br"),
          `\u6587\u672C\u5C42 ${doc.hasTextLayer ? "\u6709" : "\u65E0\uFF08\u626B\u63CF\u4EF6\uFF09"}`,
          h("br"),
          `\u89E3\u6790\u8017\u65F6 ${doc.stats && doc.stats.buildMs ? Math.round(doc.stats.buildMs / 100) / 10 + "s" : "-"}`
        ) : null,
        ready ? h("div", { style: sx(S.muted, { marginTop: 8 }) }, "\u7F13\u5B58") : null,
        ready ? h("div", { style: { fontSize: 11, wordBreak: "break-all", opacity: 0.62 } }, doc.cache) : null,
        ready ? h("div", { style: sx(S.muted, { marginTop: 10 }) }, "\u5FEB\u6377\u952E") : null,
        h(
          "div",
          { style: { fontSize: 11, lineHeight: "17px", opacity: 0.8 } },
          "Ctrl+F \u641C\u7D22 \xB7 Enter/Shift+Enter \u4E0B/\u4E0A\u4E00\u4E2A \xB7 Esc \u5173\u95ED",
          h("br"),
          "j/k \u4E0B/\u4E0A\u4E00\u9875 \xB7 n/p \u4E0B/\u4E0A\u4E00\u8282 \xB7 Home/End \u9996/\u672B\u9875",
          h("br"),
          "b \u53CC\u8BED\u5BF9\u7167 \xB7 t \u672F\u8BED \xB7 g \u77E5\u8BC6\u5E93 \xB7 Ctrl+=/-/0 \u653E\u5927/\u7F29\u5C0F/\u9002\u5BBD"
        ),
        h(DiagnosticsPanel, {
          open: diagOpen,
          onToggle: () => setDiagOpen((value) => !value)
        })
      ) : null
    ) : null;
    let content;
    if (!ready) {
      content = h("div", { style: { flex: "1 1 auto", overflow: "auto" } }, h(StatusCard, { doc }));
    } else {
      const leftScroller = h(
        "div",
        {
          ref: scrollerRef,
          style: sx(S.scroller, bilingual ? { flex: "1 1 0" } : null),
          onScroll,
          onMouseUp: captureSelection,
          tabIndex: 0
        },
        h(
          "div",
          { style: { padding: `${COLUMN_INSET}px 0 24px` } },
          pageSizes.map((size, index) => {
            const aspect = size && size[1] ? size[1] / size[0] : 792 / 612;
            const height = Math.max(40, Math.round(sheetWidth * aspect));
            return h("div", {
              key: index,
              "data-page-index": index,
              style: { height: height + PAGE_GAP + "px" }
            }, h(PageSheet, {
              source,
              doc,
              index,
              width: sheetWidth,
              address,
              onRefJump: jumpToPage,
              onRefHover: showRefPreview,
              onRefLeave: hideRefPreview,
              active: visible.has(index),
              selection: highlight,
              searchMatches: (searchMatches.get(index + 1) || []).map((match) => ({
                start: match.start,
                end: match.end,
                active: searchHit !== void 0 && searchHit.page === index + 1 && searchHit.start === match.start
              })),
              flash: flash !== void 0 && flash.page === index + 1 ? flash : void 0,
              annotations: notes.items.filter((annotation) => annotation.page === index + 1),
              // Comments are edited on the page itself; the side panel stays for
              // navigation across the whole document.
              onAnnotationComment: saveNoteComment,
              onAnnotationDelete: deleteNote,
              onAnnotationClick: (annotation) => {
                setSideOpen(true);
                setSideView("notes");
                setEditingNote({ id: annotation.id, draft: annotation.comment || "" });
              }
            }));
          })
        )
      );
      const rightColumn = bilingual ? h(TranslationColumn, {
        pageSizes,
        sheetWidth,
        blocksByPage,
        translations: translation.translations,
        termMisses: translation.termMisses || [],
        textScale,
        bodySize: doc.bodyFontSize || 10.5,
        onJump: jumpToBlock,
        scrollerRef: rightRef,
        onScroll: () => {
          if (Date.now() - rightProgrammaticAt.current > 120) scrollOwnerRef.current = "right";
          syncColumns("right");
        }
      }) : null;
      content = h("div", {
        style: { display: "flex", flex: "1 1 auto", minHeight: 0, minWidth: 0 }
      }, leftScroller, rightColumn);
    }
    const selectionBar = selection !== void 0 && selection.text ? h(SelectionBar, {
      selection,
      result: selectionResult,
      left: selection.left,
      top: selection.top,
      maxLeft: selection.maxLeft,
      onTranslate: translateSelection,
      onCopy: copySelection,
      onHighlight: createHighlight,
      onExplain: () => {
        void runExplain();
      },
      onClose: () => {
        setSelection(void 0);
        setHighlight(void 0);
      }
    }) : null;
    const refPreviewCard = refPreview === void 0 ? null : h(RefPreview, {
      preview: refPreview,
      address,
      onEnter: holdRefPreview,
      onLeave: hideRefPreview,
      onClose: closeRefPreview,
      onJump: () => {
        const target = refPreview.ref.targetPage;
        closeRefPreview();
        jumpToPage(target);
      }
    });
    const outlineContextMenu = outlineMenu === void 0 ? null : h(
      "div",
      {
        "data-pr-outline-menu": "1",
        onPointerDown: (event) => event.stopPropagation(),
        onContextMenu: (event) => event.preventDefault(),
        style: {
          position: "absolute",
          left: outlineMenu.x + "px",
          top: outlineMenu.y + "px",
          zIndex: 30,
          minWidth: 126,
          padding: 4,
          display: "flex",
          flexDirection: "column",
          gap: 2,
          background: "var(--dsw-alias-bg-overlay, Canvas)",
          color: "var(--dsw-alias-label-primary, CanvasText)",
          border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))",
          borderRadius: 8,
          boxShadow: "0 8px 24px rgba(0,0,0,.26)"
        }
      },
      h("button", {
        type: "button",
        onClick: () => applyExpansion("all"),
        style: { textAlign: "left", padding: "4px 8px", fontSize: 12, borderRadius: 5 },
        className: "pr-btn"
      }, "\u5168\u5C55\u5F00"),
      h("button", {
        type: "button",
        onClick: () => applyExpansion("none"),
        style: { textAlign: "left", padding: "4px 8px", fontSize: 12, borderRadius: 5 },
        className: "pr-btn"
      }, "\u5168\u6536\u8D77")
    );
    return h(
      "div",
      { ref: rootRef, className: "pr-root", style: S.root },
      toolbar,
      h(
        "div",
        { style: sx(S.main, { flex: "1 1 auto" }) },
        sidePanel,
        h("div", {
          ref: paneRef,
          style: { flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", position: "relative" }
        }, content, selectionBar)
      ),
      outlineContextMenu,
      refPreviewCard
    );
  }

  // src/client/body.js
  function ReaderBody(props) {
    return h(Boundary, null, h(ReaderContent, props));
  }

  // src/client/plugin.js
  function createPlugin() {
    return {
      inject: ["slots", "sidebarRightTabs", "sidebarRight"],
      apply(ctx) {
        ensureStyles();
        setSidebar(ctx.sidebarRight === void 0 ? null : ctx.sidebarRight);
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: IMPL_ID,
          kind: KIND,
          patterns: ["dsh-resource://file/[\\s\\S]+"],
          priority: "extension",
          canOpen: (address) => {
            const parts = parseFileAddress(address);
            return parts !== void 0 && CLAIMED_EXT.test(parts.path);
          },
          title: titleOf
        }), "protocol-reader: tab type");
        ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
          name: "sidebar.right.pane.tab",
          key: IMPL_ID
        }, ReaderBody)), "protocol-reader: tab body");
      }
    };
  }

  // src/client/index.js
  window.__ModuleLoader__.load({
    id: "@local/dsh-protocol-reader",
    factory(require2) {
      initRt(require2("react"));
      return createPlugin();
    }
  });
})();
