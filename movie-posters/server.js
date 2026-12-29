/* CineVault · 在线电影搜索服务（零依赖，Node.js 20）
 * 数据源：豆瓣（默认，国内可直连）/ TMDB（可选，需自备代理）
 * 同时托管 public/ 静态页面，并为海报走服务端代理，规避防盗链与跨域限制
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 8000);
const HOST = "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "public");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const DOUBAN_REFERER = "https://movie.douban.com/";
const TMDB_DEFAULT_API = "https://api.themoviedb.org/3";
const TMDB_DEFAULT_IMG = "https://image.tmdb.org/t/p";

const JSON_TTL = 10 * 60 * 1000;
const JSON_CACHE_MAX = 200;
const IMG_CACHE_MAX = 150;

/* ---------------- 配置 ---------------- */
const cfg = {
  tmdbApiKey: "", tmdbProxyBase: "", tmdbImageBase: "", provider: "auto",
  llmBaseUrl: "", llmApiKey: "", llmModel: ""
};
try {
  const file = path.join(__dirname, "config.json");
  const loaded = JSON.parse(fs.readFileSync(file, "utf8"));
  ["tmdbApiKey", "tmdbProxyBase", "tmdbImageBase", "provider"].forEach(function (k) {
    if (loaded[k]) cfg[k] = String(loaded[k]).trim();
  });
  const llm = loaded.llm || {};
  if (llm.baseUrl) cfg.llmBaseUrl = String(llm.baseUrl).trim();
  if (llm.apiKey) cfg.llmApiKey = String(llm.apiKey).trim();
  if (llm.model) cfg.llmModel = String(llm.model).trim();
} catch (e) { /* 缺少配置文件时按无 key 处理 */ }

if (process.env.TMDB_API_KEY) cfg.tmdbApiKey = process.env.TMDB_API_KEY.trim();
if (process.env.PROVIDER) cfg.provider = process.env.PROVIDER.trim();
if (process.env.LLM_BASE_URL) cfg.llmBaseUrl = process.env.LLM_BASE_URL.trim();
if (process.env.LLM_API_KEY) cfg.llmApiKey = process.env.LLM_API_KEY.trim();
if (process.env.LLM_MODEL) cfg.llmModel = process.env.LLM_MODEL.trim();

function llmReady() {
  return Boolean(cfg.llmBaseUrl && cfg.llmApiKey);
}

function tmdbApiBase() {
  return (cfg.tmdbProxyBase || TMDB_DEFAULT_API).replace(/\/+$/, "");
}
function tmdbImageBase() {
  return (cfg.tmdbImageBase || TMDB_DEFAULT_IMG).replace(/\/+$/, "");
}

/* ---------------- 缓存 ---------------- */
const jsonCache = new Map();
const imgCache = new Map();

function cacheGet(store, key) {
  const hit = store.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) { store.delete(key); return null; }
  return hit.value;
}
function cacheSet(store, key, value, max) {
  if (store.size >= max) store.delete(store.keys().next().value);
  store.set(key, { value: value, expires: Date.now() + JSON_TTL });
}

/* 最近一次成功结果：缓存过期或上游失败时兜底返回，避免页面被清空 */
const staleCache = new Map();
const STALE_MAX = 120;

function staleGet(key) {
  return staleCache.get(key) || null;
}
function staleSet(key, value) {
  if (staleCache.size >= STALE_MAX) staleCache.delete(staleCache.keys().next().value);
  staleCache.set(key, value);
}

/* 豆瓣请求节流：并发 4、间隔 100ms，降低触发反爬的概率 */
const UPSTREAM = { max: 4, gap: 100, active: 0, nextAt: 0, queue: [], timer: null };

function pumpUpstream() {
  if (UPSTREAM.timer || !UPSTREAM.queue.length || UPSTREAM.active >= UPSTREAM.max) return;

  const wait = UPSTREAM.nextAt - Date.now();
  if (wait > 0) {
    UPSTREAM.timer = setTimeout(function () {
      UPSTREAM.timer = null;
      pumpUpstream();
    }, wait);
    return;
  }

  const job = UPSTREAM.queue.shift();
  UPSTREAM.active++;
  UPSTREAM.nextAt = Date.now() + UPSTREAM.gap;
  Promise.resolve().then(job.fn).then(function (value) {
    UPSTREAM.active--;
    job.resolve(value);
    pumpUpstream();
  }, function (err) {
    UPSTREAM.active--;
    job.reject(err);
    pumpUpstream();
  });
  pumpUpstream();
}

function upstreamRun(fn) {
  return new Promise(function (resolve, reject) {
    UPSTREAM.queue.push({ fn: fn, resolve: resolve, reject: reject });
    pumpUpstream();
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/* 上游 JSON 请求：走全局节流，失败退避重试一次 */
async function upstreamJson(url, headers, timeoutMs, attempts) {
  const tries = attempts || 2;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      return await upstreamRun(function () { return getJson(url, headers, timeoutMs); });
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(300 * (i + 1));
    }
  }
  throw lastErr;
}

function doubanJson(url, timeoutMs, attempts) {
  return upstreamJson(url, DOUBAN_HEADERS, timeoutMs || 8000, attempts);
}

/* ---------------- HTTP 工具 ---------------- */
function sendJson(res, status, data, extraHeaders) {
  const headers = Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

async function fetchWithTimeout(url, headers, timeoutMs, options) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, timeoutMs || 8000);
  try {
    const init = Object.assign({ redirect: "follow" }, options || {});
    init.signal = controller.signal;
    init.headers = headers;
    return await fetch(url, init);
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, headers, timeoutMs) {
  const resp = await fetchWithTimeout(url, headers, timeoutMs);
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error("响应不是合法 JSON");
  }
}

/* ---------------- 豆瓣数据源 ---------------- */
const DOUBAN_HEADERS = {
  "User-Agent": UA,
  "Referer": DOUBAN_REFERER,
  "Accept": "application/json, text/javascript, */*; q=0.01"
};
const DEFAULT_COVER = /movie_default|movie-default|default_large/i;
/* 明显的剧集/特别篇条目标题，推荐时排除 */
const SERIES_TITLE = /第[一二三四五六七八九十百0-9]+[季集]|试播集|特别篇|特辑|番外|全\s*\d+\s*集|Season\s*\d+/i;

function doubanQuery(q) {
  return "https://movie.douban.com/j/subject_suggest?q=" + encodeURIComponent(q);
}

/* 片名联想：命中率高，但只有片名/年份/海报 */
async function doubanSuggest(q) {
  const data = await doubanJson(doubanQuery(q), 8000);
  if (!Array.isArray(data)) throw new Error("豆瓣返回格式异常");
  return data;
}

/* 标签检索：能拿到评分，用来给联想结果补充口碑信息；支持分页取更多作品 */
const SEARCH_PAGE_SIZE = 20;
const SEARCH_MAX_PAGES = 3;

async function doubanTagSearch(q, page) {
  const p = Math.max(1, page || 1);
  const start = (p - 1) * SEARCH_PAGE_SIZE;
  const url = "https://movie.douban.com/j/search_subjects?type=movie&tag=" +
    encodeURIComponent(q) + "&sort=recommend&page_limit=" + SEARCH_PAGE_SIZE +
    "&page_start=" + start;
  const data = await doubanJson(url, 8000);
  return Array.isArray(data.subjects) ? data.subjects : [];
}

/* Rexxar 移动搜索：返回热门精确匹配（含评分/海报/年份/卡司）。
 * 云数据中心 IP 下豆瓣 web 搜索接口会被限流返回空，而 m.douban.com 的
 * Rexxar 接口稳定可用，因此搜索优先走这里，web 联想仅作补充。 */
const REXXAR_SEARCH = "https://m.douban.com/rexxar/api/v2/search";

async function rexxarSearch(q) {
  const url = REXXAR_SEARCH + "?q=" + encodeURIComponent(q);
  const headers = Object.assign({}, DOUBAN_HEADERS, { "Referer": "https://m.douban.com/" });
  const data = await upstreamJson(url, headers, 9000);
  const items = (data && data.subjects && data.subjects.items) || [];
  const out = [];
  items.forEach(function (it) {
    const t = it && it.target;
    if (!t || !t.id || !t.title) return;
    /* 只保留电影条目：Rexxar 综合搜索会混入书/音乐/片单，通过 uri 区分 */
    if (!/\/movie\//.test(String(t.uri || ""))) return;
    const sub = parseCollectionSubtitle(t);
    out.push({
      source: "douban",
      id: String(t.id),
      title: String(t.title).trim(),
      en: "",
      year: Number(t.year) || sub.year,
      region: sub.region,
      director: sub.director,
      cast: sub.cast,
      genres: sub.genres,
      rating: Number(t.rating && t.rating.value) || 0,
      tagline: "",
      poster: t.cover_url ? "/api/poster?u=" + encodeURIComponent(t.cover_url) : "",
      pageUrl: "https://movie.douban.com/subject/" + t.id + "/"
    });
  });
  return out;
}

/* 详情接口：补齐导演、主演、类型、地区（榜单与标签检索都不返回这些字段） */
const REXXAR_BASE = "https://m.douban.com/rexxar/api/v2/movie/";

/* 详情接口熔断：连续失败后暂停 5 分钟，避免反爬时拖慢搜索与翻页 */
let detailFails = 0;
let detailBlockedUntil = 0;

function detailReady() {
  return Date.now() >= detailBlockedUntil;
}

async function fetchMovieDetail(id) {
  const key = "detail:" + id;
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;
  if (!detailReady()) throw new Error("详情接口暂时不可用");

  const headers = Object.assign({}, DOUBAN_HEADERS, {
    "Referer": "https://m.douban.com/movie/subject/" + id + "/"
  });
  let data;
  try {
    data = await upstreamJson(REXXAR_BASE + encodeURIComponent(id), headers, 8000);
  } catch (e) {
    detailFails++;
    if (detailFails >= 5 && detailReady()) {
      detailBlockedUntil = Date.now() + 5 * 60 * 1000;
      console.error("[CineVault] detail paused for 5min after " + detailFails + " failures");
    }
    throw e;
  }
  detailFails = 0;
  const detail = {
    rating: Number(data.rating && data.rating.value) || 0,
    year: Number(data.year) || 0,
    director: (data.directors || []).map(function (x) { return x && x.name; })
      .filter(Boolean).join(" / "),
    cast: (data.actors || []).map(function (x) { return x && x.name; })
      .filter(Boolean).slice(0, 5),
    genres: (data.genres || []).filter(Boolean),
    region: (data.countries || []).filter(Boolean).join(" / "),
    duration: (data.durations || []).filter(Boolean).join(" / "),
    intro: String(data.intro || "").replace(/\s+/g, " ").trim().slice(0, 400)
  };
  cacheSet(jsonCache, key, detail, JSON_CACHE_MAX);
  staleSet(key, detail);
  return detail;
}

/* 并发补齐条目详情（限流 4，避免触发豆瓣反爬） */
async function enrichItems(items) {
  if (!detailReady()) return;

  const targets = (items || []).filter(function (m) {
    return m && m.id && !m.director && !m.cast.length;
  });
  let cursor = 0;

  async function worker() {
    while (cursor < targets.length && detailReady()) {
      const m = targets[cursor++];
      let d;
      try { d = await fetchMovieDetail(m.id); }
      catch (e) { continue; }
      if (!d) continue;
      if (d.rating && !m.rating) m.rating = d.rating;
      if (d.director) m.director = d.director;
      if (d.cast.length) m.cast = d.cast;
      if (d.genres.length) m.genres = d.genres;
      if (d.year && !m.year) m.year = d.year;
      if (d.region) m.region = d.region;
      if (d.duration) m.duration = d.duration;
      if (d.intro && !m.intro) m.intro = d.intro;
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(4, targets.length); i++) workers.push(worker());
  await Promise.all(workers);
}

/* 相关度：完全匹配 > 前缀 > 包含，其次看评分 */
function rankScore(m, q) {
  const title = m.title.toLowerCase();
  const key = q.toLowerCase();
  let s = 0;
  if (title === key) s += 120;
  else if (title.indexOf(key) === 0) s += 70;
  else if (title.indexOf(key) >= 0) s += 40;
  if (m.en && m.en.toLowerCase().indexOf(key) >= 0) s += 18;
  if (m.year) s += 6;
  if (m.rating > 0) s += m.rating * 2;
  if ((m.genres || []).indexOf("剧集") >= 0) s -= 6;
  return s;
}

async function doubanSearch(q, page, kindHint) {
  const p = Math.max(1, Math.min(SEARCH_MAX_PAGES, page || 1));
  const pair = await Promise.all([
    p === 1 ? rexxarSearch(q).catch(function () { return []; }) : Promise.resolve([]),
    p === 1 ? doubanSuggest(q).catch(function () { return []; }) : Promise.resolve([]),
    doubanTagSearch(q, p).catch(function () { return []; })
  ]);
  const rexxar = pair[0];
  const suggest = pair[1];
  const tagged = pair[2];

  const rateById = new Map();
  tagged.forEach(function (x) {
    if (x && x.id) rateById.set(String(x.id), Number(x.rate) || 0);
  });

  const seen = new Set();
  const items = [];

  /* Rexxar 精确匹配优先：含评分/年份/海报，云 IP 下稳定不被限流 */
  rexxar.forEach(function (m) {
    if (!m || !m.id || seen.has(m.id)) return;
    seen.add(m.id);
    items.push(m);
  });

  suggest.forEach(function (x) {
    if (!x || (x.type !== "movie" && x.type !== "tv") || !x.title) return;
    const id = String(x.id || "");
    if (!id || seen.has(id)) return;
    seen.add(id);
    items.push({
      source: "douban",
      id: id,
      title: String(x.title),
      en: String(x.sub_title || ""),
      year: Number(x.year) || 0,
      region: "",
      director: "",
      cast: [],
      genres: x.type === "tv" ? ["剧集"] : [],
      rating: rateById.get(id) || 0,
      tagline: "",
      poster: x.img ? "/api/poster?u=" + encodeURIComponent(x.img) : "",
      pageUrl: "https://movie.douban.com/subject/" + id + "/"
    });
  });

  const fromTag = [];
  tagged.forEach(function (x) {
    const id = String(x.id || "");
    if (!id || !x.title || seen.has(id)) return;
    seen.add(id);
    const item = {
      source: "douban",
      id: id,
      title: String(x.title),
      en: "",
      year: 0,
      region: "",
      director: "",
      cast: [],
      genres: [],
      rating: Number(x.rate) || 0,
      tagline: "",
      poster: x.cover && !DEFAULT_COVER.test(x.cover)
        ? "/api/poster?u=" + encodeURIComponent(x.cover) : "",
      pageUrl: x.url || ("https://movie.douban.com/subject/" + id + "/")
    };
    items.push(item);
    fromTag.push(item);
  });

  items.sort(function (a, b) { return rankScore(b, q) - rankScore(a, q); });

  /* 带空格的关键词搜不到时，去掉空格再试一次 */
  if (!items.length && /\s/.test(q) && p === 1) {
    return doubanSearch(q.replace(/\s+/g, ""), 1, kindHint);
  }

  const hasMore = tagged.length >= SEARCH_PAGE_SIZE && p < SEARCH_MAX_PAGES;
  const base = { provider: "douban", q: q, page: p, hasMore: hasMore };

  /* 导演搜索识别：标签检索能按导演名返回其作品（片名联想此时只是零星同名条目）。
   * 先补齐少量条目的详情做判定，确认后才补齐整批，避免给普通搜索增加太多耗时。
   * 判定结果按关键词缓存，翻页时沿用，客户端也会带上 kind=person 作为兜底。 */
  const kindKey = "searchkind:" + q.toLowerCase();
  const known = kindHint === "person" ? "person"
    : (cacheGet(jsonCache, kindKey) || {}).kind;

  if (p === 1) {
    if (detailReady() && tagged.length >= 3 && fromTag.length >= 3 &&
        GENRE_TAGS.indexOf(q) < 0) {
      const probe = fromTag.slice(0, 6);
      await enrichItems(probe).catch(function () {});
      const hits = probe.filter(function (m) {
        return m.director && m.director.indexOf(q) >= 0;
      }).length;

      if (hits >= 2) {
        const works = fromTag.slice(0, SEARCH_PAGE_SIZE);
        await enrichItems(works).catch(function () {});
        const list = works.filter(function (m) {
          return m.director && m.director.indexOf(q) >= 0;
        });
        list.sort(function (a, b) { return (b.rating || 0) - (a.rating || 0); });
        if (list.length >= 2) {
          cacheSet(jsonCache, kindKey, { kind: "person" }, JSON_CACHE_MAX);
          /* 人物结果只保留已验证的导演作品，不提供翻页，避免翻出无关条目 */
          return Object.assign(base, { kind: "person", person: q, items: list, hasMore: false });
        }
      }
    }
    cacheSet(jsonCache, kindKey, { kind: "movie" }, JSON_CACHE_MAX);
  } else if (known === "person") {
    const list = fromTag.slice(0, SEARCH_PAGE_SIZE);
    await enrichItems(list).catch(function () {});
    const works = list.filter(function (m) {
      return m.director && m.director.indexOf(q) >= 0;
    });
    works.sort(function (a, b) { return (b.rating || 0) - (a.rating || 0); });
    return Object.assign(base, { kind: "person", person: q, items: works, hasMore: false });
  }

  return Object.assign(base, {
    kind: "movie",
    items: items.slice(0, p === 1 ? 24 : SEARCH_PAGE_SIZE)
  });
}

/* 豆瓣榜单：热门=热度排序(T) / 最新=最新上映(R) / 高分=评分最高(S)
 * U 是「综合排序」，结果与「最新」高度重合，因此热门改用真正的热度排序 */
const RECENT_MODES = {
  hot: { sort: "T", range: "7,10", label: "热度排序", note: "豆瓣标记热度最高", coll: "movie_hot_gaia" },
  "new": { sort: "R", range: "6,10", label: "最新上映", note: "已开分新片，按上映时间", coll: "movie_latest" },
  top: { sort: "S", range: "7,10", label: "评分最高", note: "豆瓣高分佳作", coll: "movie_top250" }
};

function mapDoubanSubject(x) {
  return {
    source: "douban",
    id: String(x.id || ""),
    title: String(x.title || "").replace(/<[^>]+>/g, "").trim(),
    en: "",
    year: 0,
    region: "",
    director: (x.directors || []).join(" / "),
    cast: (x.casts || []).slice(0, 5),
    genres: [],
    rating: Number(x.rate) || 0,
    tagline: "",
    poster: x.cover ? "/api/poster?u=" + encodeURIComponent(x.cover) : "",
    pageUrl: x.url || ("https://movie.douban.com/subject/" + x.id + "/")
  };
}

async function fetchRecentPage(mode, start, genres) {
  const conf = RECENT_MODES[mode] || RECENT_MODES.hot;
  const list = (genres || []).filter(Boolean);
  const tags = list.length ? "电影," + list.join(",") : "电影";
  const url = "https://movie.douban.com/j/new_search_subjects?sort=" + conf.sort +
    "&range=" + conf.range + "&tags=" + encodeURIComponent(tags) + "&start=" + start;
  const data = await doubanJson(url, 8000);
  return Array.isArray(data.data) ? data.data : [];
}

const RECENT_PAGE_SIZE = 20;
const RECENT_MAX_PAGES = 5;

async function doubanRecent(mode, genres, page) {
  const conf = RECENT_MODES[mode] || RECENT_MODES.hot;
  const list = (genres || []).filter(Boolean).slice(0, 3);
  const p = Math.max(1, Math.min(RECENT_MAX_PAGES, page || 1));
  const items = [];
  const seen = new Set();
  let rawCount = 0;

  /* 无类型筛选时优先走 Rexxar 片单集合：云 IP 下稳定不被限流，且返回导演/主演/类型。
   * 集合不支持按类型筛选，故带类型时仍走 web 检索（本地网络可用）。 */
  if (!list.length && conf.coll) {
    try {
      const coll = await doubanCollection(conf.coll, (p - 1) * RECENT_PAGE_SIZE);
      rawCount = coll.length;
      coll.forEach(function (m) {
        if (items.length >= RECENT_PAGE_SIZE) return;
        if (!m || !m.id || !m.title || !m.poster) return;
        const id = String(m.id);
        if (seen.has(id)) return;
        seen.add(id);
        items.push(m);
      });
    } catch (e) { /* 集合失败时降级到 web 检索 */ }
  }

  /* 集合为空/带类型筛选/失败：走 web new_search_subjects，本地直连可用 */
  if (!items.length) {
    const batch = await fetchRecentPage(mode, (p - 1) * RECENT_PAGE_SIZE, list);
    rawCount = batch.length;
    batch.forEach(function (x) {
      if (items.length >= RECENT_PAGE_SIZE) return;
      if (!x || !x.id || !x.title) return;
      if (!x.cover || DEFAULT_COVER.test(x.cover)) return;
      const id = String(x.id);
      if (seen.has(id)) return;
      seen.add(id);
      items.push(mapDoubanSubject(x));
    });
  }

  return {
    provider: "douban",
    mode: mode,
    genres: list,
    genre: list.join(","),
    page: p,
    hasMore: p < RECENT_MAX_PAGES && rawCount >= 10 && items.length > 0,
    sort: conf.label,
    note: list.length > 1 ? conf.note + " · 同时包含所选类型" : conf.note,
    items: items
  };
}

/* ---------------- TMDB 数据源（需可达的网络或自建代理） ---------------- */
const GENRE_MAP = {
  28: "动作", 12: "冒险", 16: "动画", 35: "喜剧", 80: "犯罪", 99: "纪录",
  18: "剧情", 10751: "家庭", 14: "奇幻", 36: "历史", 27: "恐怖", 10402: "音乐",
  9648: "悬疑", 10749: "爱情", 878: "科幻", 10770: "电视电影", 53: "惊悚",
  10752: "战争", 37: "西部"
};

async function tmdbSearch(q, page) {
  const p = Math.max(1, Math.min(SEARCH_MAX_PAGES, page || 1));
  const url = new URL(tmdbApiBase() + "/search/movie");
  url.searchParams.set("api_key", cfg.tmdbApiKey);
  url.searchParams.set("language", "zh-CN");
  url.searchParams.set("query", q);
  url.searchParams.set("include_adult", "false");
  url.searchParams.set("page", String(p));

  const data = await getJson(url.toString(), { "Accept": "application/json" }, 8000);
  const items = (data.results || []).map(mapTmdbMovie);
  const totalPages = Math.min(SEARCH_MAX_PAGES, data.total_pages || 1);
  return {
    provider: "tmdb", q: q, kind: "movie", page: p,
    hasMore: items.length > 0 && p < totalPages,
    items: items
  };
}

const TMDB_RECENT = { hot: "/movie/popular", "new": "/movie/now_playing", top: "/movie/top_rated" };

async function tmdbRecent(mode, page) {
  const p = Math.max(1, Math.min(RECENT_MAX_PAGES, page || 1));
  const url = new URL(tmdbApiBase() + (TMDB_RECENT[mode] || TMDB_RECENT.hot));
  url.searchParams.set("api_key", cfg.tmdbApiKey);
  url.searchParams.set("language", "zh-CN");
  url.searchParams.set("page", String(p));

  const data = await getJson(url.toString(), { "Accept": "application/json" }, 8000);
  return {
    provider: "tmdb",
    mode: mode,
    page: p,
    hasMore: p < Math.min(RECENT_MAX_PAGES, data.total_pages || 1),
    items: (data.results || []).slice(0, 24).map(mapTmdbMovie)
  };
}

function mapTmdbMovie(m) {
  const year = (m.release_date || "").slice(0, 4);
  return {
    source: "tmdb",
    id: String(m.id),
    title: m.title || m.original_title || "未命名",
    en: m.original_title || "",
    year: Number(year) || 0,
    region: "",
    director: "",
    cast: [],
    genres: (m.genre_ids || []).map(function (g) { return GENRE_MAP[g]; }).filter(Boolean),
    rating: m.vote_average || 0,
    tagline: m.overview || "",
    poster: m.poster_path
      ? "/api/poster?u=" + encodeURIComponent(tmdbImageBase() + "/w342" + m.poster_path)
      : "",
    pageUrl: "https://www.themoviedb.org/movie/" + m.id
  };
}

/* ---------------- 数据源探测与选择 ---------------- */
let activeProvider = "";
const probeState = { tmdb: "unknown", douban: "unknown" };
let providerReadyResolve = null;
const providerReady = new Promise(function (resolve) { providerReadyResolve = resolve; });

async function probeDouban() {
  try {
    /* 用 Rexxar 片单集合探测：web 搜索接口限流时会返回空数组，仅凭 Array.isArray
     * 会误报 healthy。集合是榜单/搜索的主数据源，非空才代表豆瓣真正可用。 */
    const list = await doubanCollection("movie_hot_gaia", 0);
    probeState.douban = (Array.isArray(list) && list.length > 0) ? "up" : "empty";
  } catch (e) {
    probeState.douban = "down:" + (e.name === "AbortError" ? "timeout" : e.message);
  }
}

async function probeTmdb() {
  if (!cfg.tmdbApiKey) { probeState.tmdb = "disabled"; return; }
  try {
    const url = new URL(tmdbApiBase() + "/configuration");
    url.searchParams.set("api_key", cfg.tmdbApiKey);
    const resp = await fetchWithTimeout(url.toString(), { "Accept": "application/json" }, 6000);
    probeState.tmdb = resp.ok ? "up" : "http" + resp.status;
  } catch (e) {
    probeState.tmdb = "down:" + (e.name === "AbortError" ? "timeout" : e.message);
  }
}

function chooseProvider() {
  if (cfg.provider === "tmdb") return "tmdb";
  return "douban";
}

/* ---------------- AI 选片顾问 ---------------- */
const MOODS = {
  healing: { label: "治愈", tags: ["治愈", "温情", "家庭", "动画"] },
  brainy: { label: "烧脑", tags: ["悬疑", "科幻", "犯罪", "剧情"] },
  hype: { label: "热血", tags: ["动作", "冒险", "战争", "犯罪"] },
  romance: { label: "浪漫", tags: ["爱情", "喜剧", "剧情"] },
  chill: { label: "轻松", tags: ["喜剧", "动画", "家庭"] },
  epic: { label: "震撼", tags: ["科幻", "冒险", "灾难", "战争"] }
};
const GENRE_TAGS = ["剧情", "喜剧", "动作", "爱情", "科幻", "悬疑", "犯罪", "动画",
  "战争", "奇幻", "恐怖", "纪录片", "家庭", "冒险", "历史", "音乐", "传记",
  "武侠", "灾难", "惊悚"];

/* 片单口味：让推荐不总是高分老片，可按经典/大片/新片切换 */
const PICKS = {
  balanced: { label: "均衡推荐", note: "口碑与热度兼顾" },
  classic: { label: "高分老片", note: "豆瓣 Top250 与经典高分" },
  hot: { label: "热门大片", note: "正在热映与实时热门" },
  fresh: { label: "新片尝鲜", note: "近期上映新片" }
};

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return h;
}

async function doubanTagList(tag) {
  const key = "taglist:" + tag;
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  /* 与「电影」标签组合，避免推荐结果里混进剧集和综艺 */
  const url = "https://movie.douban.com/j/new_search_subjects?sort=S&range=7,10&tags=" +
    encodeURIComponent("电影," + tag) + "&start=0";
  const data = await doubanJson(url, 8000);
  const isGenre = GENRE_TAGS.indexOf(tag) >= 0;
  const list = (Array.isArray(data.data) ? data.data : []).filter(function (x) {
    return x && x.id && x.title && x.cover &&
      !DEFAULT_COVER.test(x.cover) && !SERIES_TITLE.test(x.title);
  }).map(function (x) {
    const m = mapDoubanSubject(x);
    m.genreTag = tag;
    /* 类型标签就是豆瓣对该片的分类，写入 genres 供类型硬过滤使用 */
    if (isGenre) m.genres = [tag];
    return m;
  });

  cacheSet(jsonCache, key, list, JSON_CACHE_MAX);
  return list;
}

function poolOrigin(list, origin) {
  return list.map(function (m, i) {
    return Object.assign({}, m, { genreTag: "", origin: origin, rank: i });
  });
}

const COLLECTION_BASE = "https://m.douban.com/rexxar/api/v2/subject_collection/";

/* 豆瓣片单集合：返回年份/地区/类型/导演/主演，用来校验「老片 / 热门 / 新片」标签 */
function parseCollectionSubtitle(x) {
  const parts = String(x.card_subtitle || x.info || "").split("/").map(function (s) {
    return s.trim();
  });
  return {
    year: Number(parts[0]) || Number(x.year) || 0,
    region: parts[1] || "",
    genres: parts[2] ? parts[2].split(/\s+/).filter(Boolean) : [],
    director: (x.directors && x.directors.length)
      ? x.directors.join(" / ") : (parts[3] || ""),
    cast: ((x.actors && x.actors.length)
      ? x.actors : (parts[4] ? parts[4].split(/\s+/) : [])).slice(0, 5)
  };
}

async function doubanCollection(name, start) {
  const offset = Math.max(0, start || 0);
  const key = "coll:" + name + ":" + offset;
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const url = COLLECTION_BASE + encodeURIComponent(name) +
    "/items?start=" + offset + "&count=20";
  const headers = Object.assign({}, DOUBAN_HEADERS, { "Referer": "https://m.douban.com/" });
  const data = await upstreamJson(url, headers, 8000);
  const list = (data.subject_collection_items || []).filter(function (x) {
    return x && x.id && x.title;
  }).map(function (x, i) {
    const sub = parseCollectionSubtitle(x);
    return {
      source: "douban",
      id: String(x.id),
      title: String(x.title).trim(),
      en: x.original_title || "",
      year: sub.year,
      region: sub.region,
      director: sub.director,
      cast: sub.cast,
      genres: sub.genres,
      rating: Number(x.rating && x.rating.value) || 0,
      tagline: "",
      poster: x.cover && x.cover.url
        ? "/api/poster?u=" + encodeURIComponent(x.cover.url) : "",
      pageUrl: "https://movie.douban.com/subject/" + x.id + "/",
      origin: name,
      rank: i
    };
  });

  cacheSet(jsonCache, key, list, JSON_CACHE_MAX);
  return list;
}

/* 多页合集：Top250 这类长榜单翻页取更多经典，供类型筛选使用 */
async function doubanCollectionMulti(name, pages) {
  const total = Math.max(1, Math.min(5, pages || 1));
  const key = "collmulti:" + name + ":" + total;
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const lists = await Promise.all(Array.from({ length: total }, function (_, i) {
    return doubanCollection(name, i * 20).catch(function () { return []; });
  }));

  const out = [];
  const seen = new Set();
  lists.forEach(function (list) {
    (list || []).forEach(function (m) {
      if (!m || seen.has(m.id)) return;
      seen.add(m.id);
      m.rank = out.length;
      out.push(m);
    });
  });

  cacheSet(jsonCache, key, out, JSON_CACHE_MAX);
  return out;
}

/* 类型 + 榜单组合：如「最新动画」「热门科幻」，让类型偏好下有足够候选 */
async function doubanGenreModeList(genre, mode) {
  const key = "genremode:" + mode + ":" + genre;
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const conf = RECENT_MODES[mode] || RECENT_MODES.hot;
  const url = "https://movie.douban.com/j/new_search_subjects?sort=" + conf.sort +
    "&range=" + conf.range + "&tags=" + encodeURIComponent("电影," + genre) + "&start=0";
  const data = await doubanJson(url, 8000);
  const list = (Array.isArray(data.data) ? data.data : []).filter(function (x) {
    return x && x.id && x.title && x.cover &&
      !DEFAULT_COVER.test(x.cover) && !SERIES_TITLE.test(x.title);
  }).map(function (x, i) {
    const m = mapDoubanSubject(x);
    m.genres = [genre];
    m.genreTag = genre;
    m.origin = "genre:" + mode;
    m.rank = i;
    return m;
  });

  cacheSet(jsonCache, key, list, JSON_CACHE_MAX);
  return list;
}

/* 经典片单：豆瓣「经典」标签，带评分与海报 */
async function doubanClassicPool() {
  const key = "pool:classic";
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const url = "https://movie.douban.com/j/search_subjects?type=movie&tag=" +
    encodeURIComponent("经典") + "&sort=recommend&page_limit=20&page_start=0";
  const data = await doubanJson(url, 8000);
  const list = (Array.isArray(data.subjects) ? data.subjects : []).filter(function (x) {
    return x && x.id && x.title && x.cover &&
      !DEFAULT_COVER.test(x.cover) && !SERIES_TITLE.test(x.title);
  }).map(function (x, i) {
    const m = mapDoubanSubject(x);
    m.origin = "tag:经典";
    m.rank = i;
    return m;
  });

  cacheSet(jsonCache, key, list, JSON_CACHE_MAX);
  return list;
}

/* 热门大片：动作/冒险标签按热度排序，避免推荐结果全是高分老片 */
async function doubanBlockPool() {
  const key = "pool:block";
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const tagGroups = ["电影,动作", "电影,冒险"];
  const pages = await Promise.all(tagGroups.map(function (tags) {
    const url = "https://movie.douban.com/j/new_search_subjects?sort=T&range=6,10&tags=" +
      encodeURIComponent(tags) + "&start=0";
    return doubanJson(url, 8000).catch(function () { return { data: [] }; });
  }));

  const lists = pages.map(function (page) {
    return (Array.isArray(page.data) ? page.data : []).filter(function (x) {
      return x && x.id && x.title && x.cover &&
      !DEFAULT_COVER.test(x.cover) && !SERIES_TITLE.test(x.title);
    }).map(mapDoubanSubject);
  });

  const out = [];
  const seen = new Set();
  const max = Math.max.apply(null, lists.map(function (l) { return l.length; }).concat([0]));
  for (let i = 0; i < max && out.length < 24; i++) {
    for (let j = 0; j < lists.length; j++) {
      const m = lists[j][i];
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      m.origin = "block";
      m.rank = out.length;
      out.push(m);
    }
  }

  cacheSet(jsonCache, key, out, JSON_CACHE_MAX);
  return out;
}

/* 综合热度：豆瓣综合排序，用来补充近期热映新片 */
async function doubanTrendingPool() {
  const key = "pool:trend";
  const hit = cacheGet(jsonCache, key);
  if (hit) return hit;

  const url = "https://movie.douban.com/j/new_search_subjects?sort=U&range=7,10&tags=" +
    encodeURIComponent("电影") + "&start=0";
  const data = await doubanJson(url, 8000);
  const list = (Array.isArray(data.data) ? data.data : []).filter(function (x) {
    return x && x.id && x.title && x.cover &&
      !DEFAULT_COVER.test(x.cover) && !SERIES_TITLE.test(x.title);
  }).map(function (x, i) {
    const m = mapDoubanSubject(x);
    m.origin = "trend";
    m.rank = i;
    return m;
  });

  cacheSet(jsonCache, key, list, JSON_CACHE_MAX);
  return list;
}

async function getRecentForPool(mode) {
  const key = "recent:douban:" + mode;
  const hit = cacheGet(jsonCache, key);
  if (hit && hit.items && hit.items.length) return poolOrigin(hit.items, mode);
  try {
    let data = await doubanRecent(mode);
    /* 上游偶发空列表时不要写缓存，避免污染首页榜单 */
    if (!data.items.length) {
      await sleep(300);
      data = await doubanRecent(mode);
    }
    if (data.items.length) cacheSet(jsonCache, key, data, JSON_CACHE_MAX);
    return poolOrigin(data.items, mode);
  } catch (e) {
    return [];
  }
}

function parsePrefs(url) {
  const text = (url.searchParams.get("q") || "").trim().slice(0, 60);
  const base = MOODS[url.searchParams.get("mood") || ""];
  const pickRaw = url.searchParams.get("pick") || "";
  let pick = PICKS[pickRaw] ? pickRaw : "balanced";

  /* 自由文本里也能识别片单口味，例如「想看经典老片」「来点热门大片」 */
  if (!PICKS[pickRaw]) {
    if (/老片|经典|影史/.test(text)) pick = "classic";
    else if (/热门|大片|爽片|爆米花/.test(text)) pick = "hot";
    else if (/新片|最新|刚上映|院线|热映/.test(text)) pick = "fresh";
  }

  const ctx = {
    text: text,
    pick: pick,
    pickLabel: PICKS[pick].label,
    pickNote: PICKS[pick].note,
    mood: { label: base ? base.label : "", tags: base ? base.tags.slice() : [] },
    genres: (url.searchParams.get("genres") || "").split(",")
      .map(function (s) { return s.trim(); })
      .filter(function (g) { return GENRE_TAGS.indexOf(g) >= 0; }),
    /* 「换一批」时客户端回传已经看过的影片 ID，避免重复 */
    exclude: (url.searchParams.get("exclude") || "").split(",")
      .map(function (s) { return s.trim(); })
      .filter(Boolean)
      .slice(0, 60)
  };

  /* 自由文本里的心情/类型关键词也纳入偏好 */
  if (!ctx.mood.label) {
    Object.keys(MOODS).forEach(function (k) {
      if (!ctx.mood.label && text.indexOf(MOODS[k].label) >= 0) {
        ctx.mood.label = MOODS[k].label;
        ctx.mood.tags = MOODS[k].tags.slice();
      }
    });
  }
  GENRE_TAGS.forEach(function (g) {
    if (ctx.genres.indexOf(g) < 0 && text.indexOf(g) >= 0) ctx.genres.push(g);
  });

  return ctx;
}

function pickPriority(pick) {
  if (pick === "classic") {
    return ["movie_top250", "tag:经典", "genre:top", "top", "hot", "block", "movie_showing"];
  }
  if (pick === "hot") {
    return ["movie_showing", "movie_real_time_hotest", "genre:hot",
      "block", "hot", "new", "top"];
  }
  if (pick === "fresh") {
    return ["movie_showing", "movie_weekly_best", "genre:new", "new",
      "movie_real_time_hotest", "hot", "top"];
  }
  return ["movie_showing", "movie_weekly_best", "genre:top", "hot", "block",
    "movie_top250", "trend", "top", "new"];
}

async function recommendPool(ctx) {
  const tags = [];
  ctx.genres.forEach(function (g) { if (tags.indexOf(g) < 0) tags.push(g); });
  ctx.mood.tags.forEach(function (t) { if (tags.indexOf(t) < 0) tags.push(t); });

  const tasks = tags.slice(0, 3).map(function (t) {
    return doubanTagList(t).catch(function () { return []; });
  });
  tasks.push(getRecentForPool("top"), getRecentForPool("hot"));
  /* Top250 翻五页：经典口味与类型筛选都需要足够多「有年份、有类型」的干净条目 */
  tasks.push(doubanCollectionMulti("movie_top250", 5).catch(function () { return []; }));

  if (ctx.pick === "classic") {
    tasks.push(doubanClassicPool().catch(function () { return []; }));
  } else if (ctx.pick === "hot") {
    tasks.push(
      doubanBlockPool().catch(function () { return []; }),
      getRecentForPool("new"),
      doubanCollectionMulti("movie_showing", 2).catch(function () { return []; }),
      doubanCollection("movie_real_time_hotest").catch(function () { return []; })
    );
  } else if (ctx.pick === "fresh") {
    tasks.push(
      getRecentForPool("new"),
      doubanCollectionMulti("movie_showing", 2).catch(function () { return []; }),
      doubanCollection("movie_weekly_best").catch(function () { return []; })
    );
  } else {
    tasks.push(
      doubanBlockPool().catch(function () { return []; }),
      doubanTrendingPool().catch(function () { return []; }),
      doubanCollectionMulti("movie_showing", 2).catch(function () { return []; }),
      doubanCollection("movie_weekly_best").catch(function () { return []; })
    );
  }

  /* 选了类型时，再按「类型 + 当前口味榜单」取一批，保证候选足够且相关 */
  if (ctx.genres.length) {
    const modeForGenre = ctx.pick === "hot" ? "hot"
      : (ctx.pick === "fresh" ? "new" : "top");
    ctx.genres.slice(0, 2).forEach(function (g) {
      tasks.push(doubanGenreModeList(g, modeForGenre).catch(function () { return []; }));
    });
  }

  const lists = await Promise.all(tasks);
  const priority = pickPriority(ctx.pick);
  const byId = new Map();
  const pool = [];

  lists.forEach(function (list) {
    (list || []).forEach(function (m) {
      if (!m || !m.id || !m.title) return;
      const prev = byId.get(m.id);
      if (!prev) {
        byId.set(m.id, m);
        pool.push(m);
        return;
      }
      if (m.genreTag && !prev.genreTag) prev.genreTag = m.genreTag;
      /* 补齐更完整来源的元数据，避免先入为主的条目丢失年份/类型 */
      if (!prev.year && m.year) prev.year = m.year;
      if (!prev.region && m.region) prev.region = m.region;
      if (m.genres && m.genres.length) {
        const merged = (prev.genres || []).slice();
        m.genres.forEach(function (g) {
          if (merged.indexOf(g) < 0) merged.push(g);
        });
        prev.genres = merged;
      }
      if (!prev.director && m.director) prev.director = m.director;
      if ((!prev.cast || !prev.cast.length) && m.cast && m.cast.length) prev.cast = m.cast;
      if (!prev.poster && m.poster) prev.poster = m.poster;

      const nextRank = priority.indexOf(m.origin);
      const prevRank = priority.indexOf(prev.origin);
      /* 同一部片出现在多个片单时，保留更贴合当前口味的来源，用于加权 */
      if ((nextRank < 0 ? 99 : nextRank) < (prevRank < 0 ? 99 : prevRank)) {
        prev.origin = m.origin;
        prev.rank = m.rank;
      }
    });
  });

  /* 明确选了类型时，按豆瓣类型做硬过滤，并让年份真正符合口味标签 */
  if (ctx.genres.length) {
    const matched = pool.filter(function (m) {
      return (m.genres || []).some(function (g) {
        return ctx.genres.indexOf(g) >= 0;
      });
    });
    const known = matched.filter(function (m) { return m.year; });
    const minRating = (ctx.pick === "hot" || ctx.pick === "fresh") ? 6.0 : 6.5;
    const rated = function (m) { return (m.rating || 0) >= minRating; };

    let list = matched;
    if (ctx.pick === "classic") {
      const old = matched.filter(function (m) { return m.year && m.year <= 2018; });
      if (old.length >= 3) list = old;
    } else if (ctx.pick === "hot") {
      const recent = matched.filter(function (m) { return m.year && m.year >= 2020; });
      if (recent.length >= 3) list = recent;
      else if (known.length >= 3) list = known;
    } else if (ctx.pick === "fresh") {
      const recent = matched.filter(function (m) { return m.year && m.year >= 2023; });
      if (recent.length) list = recent;
      else if (known.length >= 3) list = known;
    } else if (known.length >= 6) {
      list = known;
    }

    /* 口碑达标的排在前面，其余作为「换一批」的后续候选，避免每次都重复 */
    const good = list.filter(rated);
    if (good.length >= 3) {
      const rest = list.filter(function (m) { return good.indexOf(m) < 0; });
      return good.concat(rest).slice(0, 24);
    }
    if (list.length) return list.slice(0, 24);
    return matched.slice(0, 24);
  }

  return pool;
}

const BLOCK_GENRES = ["动作", "冒险", "科幻", "灾难", "战争", "奇幻"];

function scoreCandidate(m, ctx, seed) {
  const style = ctx.pick || "balanced";
  const year = m.year || 0;
  let weight = 1.0;
  if (style === "classic") weight = 1.35;
  else if (style === "fresh") weight = 0.7;
  else if (style === "hot") weight = 0.6;

  let s = (m.rating || 0) * weight;
  if (!m.rating) s -= 6;

  const origin = m.origin || "";
  const rankBonus = Math.max(0, 2.6 - (m.rank || 0) * 0.1);

  /* 不同口味给对应片单更高的权重，并用年份校验标签是否名副其实 */
  if (style === "classic") {
    if (origin === "movie_top250") s += 5.2 + rankBonus;
    else if (origin === "tag:经典") s += 4.2 + rankBonus;
    else if (origin === "genre:top") s += 3.6 + rankBonus;
    else if (origin === "top") s += 1.6 + rankBonus;
    if (year && year > 2018) s -= 5;
    if (year && year <= 2000) s += 1.2;
    if (!year) s -= 1.5;
    /* 演唱会/纪念演出类条目评分很高但不是电影，经典口味里直接压下去 */
    if (/演唱会|音乐会|纪念演出|特辑/.test(m.title)) s -= 8;
  } else if (style === "hot") {
    if (origin === "movie_showing") s += 3.4 + rankBonus;
    else if (origin === "movie_real_time_hotest") s += 3.0 + rankBonus;
    else if (origin === "genre:hot") s += 2.8 + rankBonus;
    else if (origin === "block") s += 2.2 + rankBonus;
    else if (origin === "hot") s += 1.0;
    if (year) {
      if (year < 2020) s -= 4.5;
      else if (year >= 2024) s += 1.0;
    } else {
      s -= 4.5;
    }
    if ((m.rating || 0) >= 9.2) s -= 2.5;
    if (!m.rating) s -= 6;
    if (m.rating && m.rating < 6.5) s -= 3;
    /* 「大片」偏向动作/冒险/科幻等商业类型，文艺/纪录类往后放 */
    if (m.genres && m.genres.length) {
      if (m.genres.some(function (g) { return BLOCK_GENRES.indexOf(g) >= 0; })) s += 2.6;
      else s -= 4.5;
    }
  } else if (style === "fresh") {
    if (origin === "movie_showing") s += 3.4 + rankBonus;
    else if (origin === "movie_weekly_best") s += 3.6 + rankBonus;
    else if (origin === "genre:new") s += 3.8 + rankBonus;
    else if (origin === "new") s += 2.6 + rankBonus;
    else if (origin === "movie_real_time_hotest") s += 2.0;
    if (year) {
      if (year < 2023) s -= 5;
      else s += Math.max(0, (year - 2023) * 0.9);
    } else {
      s -= 4;
    }
    if ((m.rating || 0) < 7) s -= 3;
  } else {
    if (origin === "movie_showing") s += 2.2 + rankBonus * 0.6;
    else if (origin === "movie_weekly_best") s += 2.0;
    else if (origin === "genre:top") s += 1.8;
    else if (origin === "movie_top250") s += 1.2;
    else if (origin === "hot") s += 1.8 + rankBonus * 0.6;
    else if (origin === "block") s += 1.4;
    else if (origin === "trend") s += 1.0;
    else if (origin === "new") s += 0.8;
    else if (origin === "top") s += 0.4;
    if (year && year >= 2024) s += 0.6;
  }

  if (ctx.genres.length) {
    /* 类型已在候选池做硬过滤，这里只保留统一小加分，避免某类来源被过度抬高 */
    s += 2.0;
    /* 明确选类型时，口碑太弱的片不应占推荐位 */
    if ((m.rating || 0) > 0 && m.rating < 6.5) s -= 3;
  } else if (m.genreTag && ctx.mood.tags.indexOf(m.genreTag) >= 0) {
    s += 3.4;
  }
  if (m.director) s += 0.4;
  /* 换一批时做轻微扰动，整体仍按质量排序 */
  s += ((hashStr(m.id + ":" + seed) % 1000) / 1000) * 2.4;
  return s;
}

function reasonFor(m, ctx) {
  const bits = [];
  if (m.rating >= 9) bits.push("豆瓣 " + m.rating.toFixed(1) + " 分，口碑第一梯队");
  else if (m.rating >= 8) bits.push("豆瓣 " + m.rating.toFixed(1) + " 分，评价稳定");
  else if (m.rating > 0) bits.push("豆瓣 " + m.rating.toFixed(1) + " 分");
  if (m.genreTag) bits.push(m.genreTag + "题材");
  if (ctx.genres.length && !m.genreTag) {
    const hit = (m.genres || []).filter(function (g) {
      return ctx.genres.indexOf(g) >= 0;
    })[0];
    if (hit) bits.push(hit + "题材");
  }

  if (ctx.pick === "classic") {
    if (m.origin === "movie_top250") bits.push("Top250 经典");
    else if (m.origin === "tag:经典" || m.origin === "top") {
      bits.push(m.year && m.year <= 2015 ? m.year + " 年经典" : "豆瓣经典");
    }
  } else if (ctx.pick === "hot") {
    if (m.origin === "movie_showing") {
      bits.push(m.year ? m.year + " 年热映" : "正在热映");
    } else if (m.origin === "movie_real_time_hotest") {
      bits.push("实时热门");
    } else if (m.origin === "block") {
      bits.push("热门大片");
    }
  } else if (ctx.pick === "fresh") {
    if (m.year && m.year >= 2024) bits.push(m.year + " 年新片");
    else if (m.origin === "movie_weekly_best") bits.push("本周口碑榜");
    else if (m.origin === "movie_showing") bits.push("正在热映");
  }

  if (ctx.mood.label) bits.push("贴合「" + ctx.mood.label + "」需求");
  if (m.director) bits.push("导演 " + String(m.director).split(" / ")[0]);
  return bits.join(" · ");
}

function localPick(ctx, pool, seed) {
  const ranked = pool.map(function (m) {
    return { m: m, s: scoreCandidate(m, ctx, "0") };
  }).sort(function (a, b) { return b.s - a.s; });

  /* 首次按质量排序；「换一批」在高质量候选里做确定性洗牌，保证换得动 */
  let head = ranked;
  if (String(seed) !== "0" && ranked.length > 6) {
    head = ranked.slice(0, Math.min(24, ranked.length));
    head.sort(function (a, b) {
      return (hashStr(a.m.id + ":" + seed) % 100000) - (hashStr(b.m.id + ":" + seed) % 100000);
    });
  }

  return {
    engine: "local",
    items: head.slice(0, 6).map(function (x) {
      return Object.assign({}, x.m, { reason: reasonFor(x.m, ctx) });
    })
  };
}

/* 可选：配置了 OpenAI 兼容接口时，让大模型在候选里挑片并写理由 */
async function llmPick(ctx, pool) {
  const brief = pool.slice(0, 24).map(function (m) {
    return {
      id: m.id,
      title: m.title,
      year: m.year || 0,
      rating: m.rating || 0,
      genre: (m.genres && m.genres.length ? m.genres.join("/") : (m.genreTag || "")),
      director: m.director || "",
      cast: (m.cast || []).slice(0, 2),
      origin: m.origin || ""
    };
  });

  const styleLine = "片单口味：" + ctx.pickLabel + "（" + ctx.pickNote + "）";
  const want = ctx.text
    ? styleLine + "；用户原话：" + ctx.text
    : [styleLine,
       ctx.mood.label ? "想看" + ctx.mood.label + "的" : "",
       ctx.genres.length ? "类型偏好：" + ctx.genres.join("、") : ""
      ].filter(Boolean).join("；");

  const base = cfg.llmBaseUrl.replace(/\/+$/, "");
  const endpoint = /\/chat\/completions$/.test(base) ? base : base + "/chat/completions";
  const resp = await fetchWithTimeout(endpoint, {
    "Content-Type": "application/json",
    "Authorization": "Bearer " + cfg.llmApiKey
  }, 15000, {
    method: "POST",
    body: JSON.stringify({
      model: cfg.llmModel || "gpt-4o-mini",
      temperature: 0.7,
      messages: [
        { role: "system", content: "你是资深影迷兼选片顾问。只能从用户给出的候选电影里挑选，绝对不能编造候选之外的片名。用简体中文回答，只输出 JSON。" },
        { role: "user", content: "用户偏好：" + want + "\n候选电影：" + JSON.stringify(brief) +
          "\n请挑出最合适的 6 部并按推荐度排序，输出 JSON：{\"picks\":[{\"id\":\"候选里的 id\",\"reason\":\"不超过28字的中文推荐理由\"}]}" }
      ]
    })
  });

  if (!resp.ok) throw new Error("LLM HTTP " + resp.status);

  const payload = await resp.json();
  const content = payload && payload.choices && payload.choices[0] &&
    payload.choices[0].message && payload.choices[0].message.content;
  const jsonText = String(content || "")
    .replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const parsed = JSON.parse(jsonText);
  const picks = Array.isArray(parsed.picks) ? parsed.picks : [];

  const byId = new Map();
  pool.forEach(function (m) { byId.set(String(m.id), m); });

  const items = [];
  const used = new Set();
  picks.forEach(function (p) {
    const id = String((p && p.id) || "");
    const m = byId.get(id);
    if (!m || used.has(id)) return;
    used.add(id);
    items.push(Object.assign({}, m, {
      reason: String(p.reason || "").slice(0, 60) || reasonFor(m, ctx)
    }));
  });
  if (!items.length) throw new Error("LLM 未返回有效候选");

  /* 不足 6 部时用本地排序补齐 */
  if (items.length < 6) {
    localPick(ctx, pool, "fill").items.forEach(function (m) {
      if (items.length < 6 && !used.has(String(m.id))) {
        used.add(String(m.id));
        items.push(m);
      }
    });
  }

  return { engine: "llm", items: items };
}

/* ---------------- 接口处理 ---------------- */
async function handleApi(req, res, url) {
  if (url.pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      provider: activeProvider,
      probes: probeState,
      tmdbKeyConfigured: Boolean(cfg.tmdbApiKey)
    });
    return;
  }

  if (url.pathname === "/api/meta") {
    sendJson(res, 200, {
      provider: activeProvider,
      probes: probeState,
      ai: { engine: llmReady() ? "llm" : "local", model: cfg.llmModel || "" }
    });
    return;
  }

  if (url.pathname === "/api/recent") {
    if (!activeProvider) { await providerReady; }
    if (!activeProvider) {
      sendJson(res, 503, { error: "在线数据源不可用", provider: "" });
      return;
    }
    const mode = url.searchParams.get("mode") || "hot";
    if (!RECENT_MODES[mode]) { sendJson(res, 400, { error: "不支持的榜单类型" }); return; }
    const rawGenres = (url.searchParams.get("genres") ||
      url.searchParams.get("genre") || "").split(",")
      .map(function (s) { return s.trim(); }).filter(Boolean);
    const genres = [];
    for (let i = 0; i < rawGenres.length; i++) {
      if (GENRE_TAGS.indexOf(rawGenres[i]) < 0) {
        sendJson(res, 400, { error: "不支持的类型筛选" });
        return;
      }
      if (genres.indexOf(rawGenres[i]) < 0 && genres.length < 3) genres.push(rawGenres[i]);
    }
    const page = Math.max(1, Math.min(RECENT_MAX_PAGES,
      parseInt(url.searchParams.get("page") || "1", 10) || 1));

    const key = "recent:" + activeProvider + ":" + mode +
      (genres.length ? ":g:" + genres.join(",") : "") + ":p" + page;
    const hit = cacheGet(jsonCache, key);
    /* 空列表可能是上游波动留下的，按未命中处理 */
    if (hit && hit.items && hit.items.length) { sendJson(res, 200, hit); return; }

    let data = null;
    /* 豆瓣偶发返回空列表（限流/波动），重试一次且不缓存空结果，避免首页空白十分钟 */
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (activeProvider === "tmdb") {
          data = await tmdbRecent(mode, page);
          if (genres.length) {
            data.items = data.items.filter(function (m) {
              return (m.genres || []).some(function (g) { return genres.indexOf(g) >= 0; });
            });
            data.genres = genres;
            data.genre = genres.join(",");
          }
        } else {
          data = await doubanRecent(mode, genres, page);
        }
        if (data.items.length) break;
        await sleep(400);
      }
    } catch (err) {
      const stale = staleGet(key);
      if (stale) { sendJson(res, 200, Object.assign({}, stale, { stale: true })); return; }
      throw err;
    }

    if (!data || !data.items.length) {
      /* 上游失败或波动：优先返回最近一次成功结果，别把页面清空 */
      const stale = staleGet(key);
      if (stale) { sendJson(res, 200, Object.assign({}, stale, { stale: true })); return; }
      if (genres.length) {
        sendJson(res, 200, {
          provider: activeProvider, mode: mode, genres: genres, genre: genres.join(","),
          page: page, hasMore: false,
          sort: (RECENT_MODES[mode] || {}).label || "",
          note: "该类型暂无符合条件的影片",
          items: [], empty: true
        });
        return;
      }
      sendJson(res, 503, { error: "榜单数据暂时不可用，请稍后重试" });
      return;
    }

    staleSet(key, data);
    cacheSet(jsonCache, key, data, JSON_CACHE_MAX);
    sendJson(res, 200, data);
    return;
  }

  if (url.pathname === "/api/search") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
    if (!q) { sendJson(res, 400, { error: "缺少搜索关键词" }); return; }
    if (!activeProvider) { await providerReady; }
    if (!activeProvider) {
      sendJson(res, 503, { error: "在线数据源不可用", provider: "" });
      return;
    }

    const page = Math.max(1, Math.min(SEARCH_MAX_PAGES,
      parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const kindHint = url.searchParams.get("kind") === "person" ? "person" : "";

    const key = activeProvider + ":" + q.toLowerCase() + ":p" + page;
    const hit = cacheGet(jsonCache, key);
    if (hit) { sendJson(res, 200, hit); return; }

    let data;
    try {
      data = activeProvider === "tmdb"
        ? await tmdbSearch(q, page)
        : await doubanSearch(q, page, kindHint);
    } catch (err) {
      const stale = staleGet(key);
      if (stale) { sendJson(res, 200, Object.assign({}, stale, { stale: true })); return; }
      throw err;
    }
    if (data.items && data.items.length) staleSet(key, data);
    cacheSet(jsonCache, key, data, JSON_CACHE_MAX);
    sendJson(res, 200, data);
    return;
  }

  if (url.pathname === "/api/movie") {
    if (!activeProvider) { await providerReady; }
    if (activeProvider !== "douban") {
      sendJson(res, 404, { error: "当前数据源不支持影片详情" });
      return;
    }
    const id = (url.searchParams.get("id") || "").trim();
    if (!/^\d{5,12}$/.test(id)) { sendJson(res, 400, { error: "影片 ID 非法" }); return; }

    try {
      const detail = await fetchMovieDetail(id);
      sendJson(res, 200, Object.assign({ source: "douban", id: id }, detail));
    } catch (err) {
      const stale = staleGet("detail:" + id);
      if (stale) {
        sendJson(res, 200, Object.assign({ source: "douban", id: id }, stale, { stale: true }));
        return;
      }
      throw err;
    }
    return;
  }

  if (url.pathname === "/api/recommend") {
    if (!activeProvider) { await providerReady; }
    if (!activeProvider) { sendJson(res, 503, { error: "在线数据源不可用" }); return; }

    const ctx = parsePrefs(url);
    const seed = (url.searchParams.get("seed") || "0").slice(0, 8);
    const hasExclude = ctx.exclude.length > 0;
    const key = "rec:" + activeProvider + ":" + [
      ctx.text, ctx.pick, ctx.mood.label, ctx.genres.join(","), seed,
      llmReady() ? "llm" : "local"
    ].join("|");

    /* 带 exclude 的「换一批」不能命中缓存，否则会拿到同一批结果 */
    if (!hasExclude) {
      const hit = cacheGet(jsonCache, key);
      if (hit) { sendJson(res, 200, hit); return; }
    }

    const pool = await recommendPool(ctx);
    if (!pool.length) { sendJson(res, 503, { error: "推荐候选暂时取不到" }); return; }

    let usable = pool;
    let reset = false;
    if (hasExclude) {
      const excluded = new Set(ctx.exclude);
      usable = pool.filter(function (m) { return !excluded.has(String(m.id)); });
      /* 候选都看过了：重置一轮，避免「换一批」永远空着 */
      if (!usable.length) { usable = pool; reset = true; }
    }
    ctx.exclude = [];

    let data = null;
    if (llmReady()) {
      try {
        data = await llmPick(ctx, usable);
      } catch (e) {
        console.error("[CineVault] llm fallback: " + (e && e.message));
      }
    }
    if (!data) data = localPick(ctx, usable, seed);
    data.reset = reset;

    data.preference = {
      text: ctx.text, mood: ctx.mood.label, genres: ctx.genres,
      pick: ctx.pick, pickLabel: ctx.pickLabel, pickNote: ctx.pickNote
    };
    if (!hasExclude) cacheSet(jsonCache, key, data, JSON_CACHE_MAX);
    sendJson(res, 200, data);
    return;
  }

  if (url.pathname === "/api/poster") {
    await handlePoster(res, url);
    return;
  }

  sendJson(res, 404, { error: "未知接口" });
}

const IMAGE_HOST = /^([a-z0-9-]+\.)*(doubanio\.com|douban\.com|tmdb\.org)$/i;

async function handlePoster(res, url) {
  const raw = url.searchParams.get("u") || "";
  let target;
  try {
    target = new URL(raw);
  } catch (e) {
    sendJson(res, 400, { error: "图片地址非法" });
    return;
  }
  if (target.protocol !== "https:" || !IMAGE_HOST.test(target.hostname)) {
    sendJson(res, 403, { error: "图片域名不在允许范围" });
    return;
  }

  const hit = cacheGet(imgCache, raw);
  if (hit) {
    res.writeHead(200, {
      "Content-Type": hit.type,
      "Content-Length": hit.buffer.length,
      "Cache-Control": "public, max-age=86400"
    });
    res.end(hit.buffer);
    return;
  }

  const resp = await fetchWithTimeout(target.toString(), {
    "User-Agent": UA,
    "Referer": DOUBAN_REFERER,
    "Accept": "image/avif,image/webp,image/jpeg,image/*,*/*;q=0.8"
  }, 10000);

  if (!resp.ok) { sendJson(res, 502, { error: "海报获取失败（" + resp.status + "）" }); return; }

  const buffer = Buffer.from(await resp.arrayBuffer());
  const type = resp.headers.get("content-type") || "image/jpeg";
  if (!/^image\//.test(type)) { sendJson(res, 502, { error: "海报内容不是图片" }); return; }

  cacheSet(imgCache, raw, { buffer: buffer, type: type }, IMG_CACHE_MAX);

  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": buffer.length,
    "Cache-Control": "public, max-age=86400"
  });
  res.end(buffer);
}

/* ---------------- 静态托管 ---------------- */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch (e) { sendJson(res, 400, { error: "非法路径" }); return; }
  if (pathname === "/") pathname = "/index.html";

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (filePath !== PUBLIC_DIR && filePath.indexOf(PUBLIC_DIR + path.sep) !== 0) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }

  fs.stat(filePath, function (err, stat) {
    if (err || !stat.isFile()) { sendJson(res, 404, { error: "资源不存在" }); return; }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-cache"
    });
    if (req.method === "HEAD") { res.end(); return; }
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- 服务入口 ---------------- */
const server = http.createServer(async function (req, res) {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  res.on("finish", function () {
    console.log("[CineVault] " + req.method + " " + url.pathname + (url.search || "") +
      " -> " + res.statusCode);
  });
  try {
    if (url.pathname.indexOf("/api/") === 0) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "仅支持 GET/HEAD" });
        return;
      }
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "仅支持 GET/HEAD" });
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    console.error("[CineVault] request failed:", url.pathname, err && (err.name + ": " + err.message));
    if (res.headersSent) { res.end(); return; }
    const aborted = err && err.name === "AbortError";
    sendJson(res, aborted ? 504 : 502, {
      error: aborted ? "上游请求超时" : "在线服务暂时不可用"
    });
  }
});

server.listen(PORT, HOST, function () {
  console.log("[CineVault] listening on http://" + HOST + ":" + PORT);

  /* 立即确定数据源，避免首屏等待慢速探测；探测只用于健康信息与可选切换 */
  activeProvider = chooseProvider();
  if (providerReadyResolve) providerReadyResolve();

  Promise.all([probeDouban(), probeTmdb()]).then(function () {
    /* 仅在用户显式配置了 TMDB 代理且探测通过时自动升级，避免国内直连无法工作 */
    if (cfg.provider === "auto" && cfg.tmdbProxyBase && probeState.tmdb === "up") {
      activeProvider = "tmdb";
    }
    console.log("[CineVault] provider=" + cfg.provider +
      " | douban=" + probeState.douban +
      " | tmdb=" + probeState.tmdb +
      " | active=" + activeProvider);
  });

  /* 预热首页榜单缓存，让首位访客也能几乎即时看到海报 */
  var warm = activeProvider === "tmdb" ? tmdbRecent("hot") : doubanRecent("hot");
  warm.then(function (data) {
    if (data.items.length) {
      cacheSet(jsonCache, "recent:" + activeProvider + ":hot", data, JSON_CACHE_MAX);
    }
    console.log("[CineVault] warmup recent:hot -> " + data.items.length + " items");
  }).catch(function (e) {
    console.error("[CineVault] warmup failed: " + (e && e.message));
  });
});
