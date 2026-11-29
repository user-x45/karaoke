const DAM_PAGE = "https://www.clubdam.com/karaokesearch/";
const DAM_BASE = "https://www.clubdam.com";
const DAM_SCRIPT_FALLBACK = "https://www.clubdam.com/assets/dkcommon/js/main_karaokesearch.js?v=20260721";
const DAM_BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0",
  "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
  Referer: DAM_PAGE,
};
const API_PATHS = {
  keyword: "SearchVariousByKeywordApi",
  song: "SearchMusicByKeywordApi",
  artist: "SearchArtistByKeywordApi",
  lylic: "SearchLyricsByKeywordApi",
};
const RESULT_FIELDS = [
  "title", "titleYomi", "artist", "artistYomi", "requestNo", "releaseDate",
  "newReleaseFlag", "newArrivalsFlag", "honninFlag", "animeFlag", "liveFlag",
  "kidsFlag", "mamaotoFlag", "namaotoFlag", "playbackTime", "holdMusicCount",
];
const JOYSOUND_BASE = "https://www.joysound.com";
const JOYSOUND_TYPES = new Set(["keyword", "song", "artist", "lylic"]);
const JOYSOUND_PAGE_SIZE = 20;

class UpstreamError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function getOfficialAuthKey() {
  let scriptUrl = new URL(DAM_SCRIPT_FALLBACK);
  try {
    const pageResponse = await fetch(DAM_PAGE, {
      headers: { ...DAM_BROWSER_HEADERS, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(12000),
    });
    if (pageResponse.ok) {
      const html = await pageResponse.text();
      const scriptMatch = html.match(/<script[^>]+src=["']([^"']*main_karaokesearch\.js(?:\?[^"']*)?)["']/i);
      if (scriptMatch) scriptUrl = new URL(scriptMatch[1], DAM_BASE);
    }
  } catch {
    // If the search page is temporarily unavailable, try the public script URL below.
  }

  const scriptResponse = await fetch(scriptUrl, {
    headers: { ...DAM_BROWSER_HEADERS, Accept: "text/javascript,application/javascript,*/*" },
    signal: AbortSignal.timeout(12000),
  });
  if (!scriptResponse.ok) throw new UpstreamError("dam_script_http", `DAM公式検索スクリプトの取得に失敗しました (${scriptResponse.status})。`);
  const script = await scriptResponse.text();
  const keyMatch = script.match(/\bvar\s+_authKey\s*=\s*["']([^"']+)["']/);
  if (!keyMatch) throw new UpstreamError("dam_auth_config_missing", "DAM公式検索APIの設定を読み取れませんでした。");
  return keyMatch[1];
}

function cleanItem(item) {
  const result = {};
  for (const key of RESULT_FIELDS) {
    const value = item?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") result[key] = value;
  }
  return result;
}

function decodeHtml(value) {
  return value.replace(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos|nbsp);/gi, (match, hex, decimal, named) => {
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (decimal) return String.fromCodePoint(Number.parseInt(decimal, 10));
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[named.toLowerCase()] || match;
  });
}

function htmlText(fragment) {
  return decodeHtml(fragment.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

async function fetchJoysoundDetailSource(id) {
  const detailUrl = new URL("/apis/v1/ise/fetchContentsDetail", JOYSOUND_BASE);
  detailUrl.searchParams.set("kind", "naviGroupId");
  detailUrl.searchParams.set("id", id);
  const response = await fetch(detailUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      "Referer": `${JOYSOUND_BASE}/web/search/song/${id}`,
      "Origin": JOYSOUND_BASE,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new UpstreamError("joysound_detail_http", `JOYSOUND公式詳細が応答しませんでした (${response.status})。`);
  const raw = await response.text();
  if (raw.length > 1000000) throw new UpstreamError("joysound_detail_too_large", "JOYSOUND公式詳細の応答が大きすぎます。");
  return JSON.parse(raw);
}

async function fetchJoysoundDetailPage(id) {
  const response = await fetch(`${JOYSOUND_BASE}/web/search/song/${encodeURIComponent(id)}`, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      "Referer": `${JOYSOUND_BASE}/web/search`,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new UpstreamError("joysound_detail_page_http", `JOYSOUND公式詳細ページが応答しませんでした (${response.status})。`);
  const html = await response.text();
  if (html.length > 5000000) throw new UpstreamError("joysound_detail_page_too_large", "JOYSOUND公式詳細ページの応答が大きすぎます。");
  return html;
}

function extractJoysoundModelNames(html, songNumber) {
  const number = String(songNumber || "").trim();
  if (!html || !/^\d{1,10}$/.test(number)) return [];
  const markerPattern = /<div\b(?=[^>]*\bdata-testid=["']card-information["'])[^>]*>/gi;
  const divPattern = /<\/?div\b[^>]*>/gi;
  let marker;
  while ((marker = markerPattern.exec(html))) {
    divPattern.lastIndex = marker.index;
    let depth = 0;
    let token;
    let card = "";
    while ((token = divPattern.exec(html))) {
      if (/^<\//.test(token[0])) depth -= 1;
      else if (!/\/\s*>$/.test(token[0])) depth += 1;
      if (depth === 0) {
        card = html.slice(marker.index, divPattern.lastIndex);
        break;
      }
    }
    if (!card) continue;
    const cardText = htmlText(card);
    const numberPattern = new RegExp(`曲番号\\s*[:：]\\s*${number}(?:\\D|$)`);
    if (!numberPattern.test(cardText)) continue;

    const modelNames = new Set();
    for (const entry of card.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
      const name = htmlText(entry[1]);
      if (/^JOYSOUND(?:\s|$)/i.test(name)) modelNames.add(name);
    }
    return Array.from(modelNames);
  }
  return [];
}

function summarizeJoysoundDetail(source) {
  const selections = [];
  const modelCodes = new Set();
  for (const application of Array.isArray(source?.aplList) ? source.aplList : []) {
    for (const selection of Array.isArray(application?.selectionList) ? application.selectionList : []) {
      const number = String(selection?.selSongNo || "").trim();
      if (!/^\d{1,10}$/.test(number)) continue;
      selections.push({ number, title: String(selection?.songName || "").slice(0, 160) });
      if (number === String(source?.selSongNo || "")) {
        for (const model of Array.isArray(selection?.modelList) ? selection.modelList : []) {
          const mark = String(model?.modelMark || "").trim();
          if (/^[A-Z0-9]{1,4}$/.test(mark)) modelCodes.add(mark);
        }
      }
    }
  }
  const rootNumber = String(source?.selSongNo || "").trim();
  const karaokeNumber = /^\d{1,10}$/.test(rootNumber) ? rootNumber : (selections[0]?.number || "");
  const videoLabels = new Map();
  for (const entry of [{ number: karaokeNumber, title: String(source?.songName || "") }, ...selections]) {
    for (const match of entry.title.matchAll(/《(本人映像|アニメ映像|LIVE映像|ライブ映像|ミュージックビデオ)》/gi)) {
      const label = match[1];
      const sameNumber = !!karaokeNumber && entry.number === karaokeNumber;
      videoLabels.set(label, videoLabels.get(label) || sameNumber);
    }
  }
  return {
    title: String(source?.songName || "").slice(0, 160),
    artist: String(source?.artistInfo?.artistName || "").slice(0, 160),
    karaokeNumber,
    modelCodes: Array.from(modelCodes).sort(),
    modelNames: [],
    videoLabels: Array.from(videoLabels, ([label, sameNumber]) => ({ label, sameNumber })),
  };
}

async function loadJoysoundDetail(id) {
  const [source, pageHtml] = await Promise.all([
    fetchJoysoundDetailSource(id),
    fetchJoysoundDetailPage(id).catch(() => ""),
  ]);
  const detail = summarizeJoysoundDetail(source);
  detail.modelNames = extractJoysoundModelNames(pageHtml, detail.karaokeNumber);
  return detail;
}

function parseJoysoundItems(html) {
  const items = [];
  const seen = new Set();
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) && items.length < 20) {
    const detail = match[1].match(/\bhref="(\/web\/search\/(song|artist|title)\/\d+)"/i);
    const href = detail?.[1];
    const resultType = detail?.[2];
    if (!href || resultType !== "song" || seen.has(href)) continue;
    const titleMatch = match[2].match(/<p\b[^>]*class="[^"]*\bfont-bold\b[^\"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const title = titleMatch ? htmlText(titleMatch[1]) : "";
    if (!title) continue;
    const artistMatch = match[2].match(/<div\b[^>]*class="[^"]*\bfont-medium\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const artist = artistMatch ? htmlText(artistMatch[1]) : "";
    seen.add(href);
    items.push({ title, artist, id: href.split("/").pop(), detailPath: href, resultType });
  }
  return items;
}

function parseJoysoundCount(html, itemCount) {
  const plain = htmlText(html);
  const count = plain.match(/曲一覧\s*[（(]\s*([\d,]+)件[）)]/) || plain.match(/曲\s*[（(]\s*([\d,]+)件[）)]/);
  return count ? Number(count[1].replace(/,/g, "")) : itemCount;
}

function findJoysoundArtist(html, keyword) {
  const matches = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = match[1].match(/\bhref="(\/web\/search\/artist\/\d+)"/i)?.[1];
    const name = match[2].match(/<p\b[^>]*class="[^"]*\bfont-bold\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i)?.[1];
    if (href && name) matches.push({ href, name: htmlText(name) });
  }
  const normalize = (value) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  return matches.find((item) => normalize(item.name) === normalize(keyword)) || matches[0] || null;
}

async function searchJoysound(request) {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== requestUrl.origin) return json({ error: "この検索リクエストは許可されていません。" }, 403);
    } catch {
      return json({ error: "この検索リクエストは許可されていません。" }, 403);
    }
  }
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });

  const keyword = (requestUrl.searchParams.get("keyword") || "").trim();
  const type = requestUrl.searchParams.get("type") || "keyword";
  const page = Number.parseInt(requestUrl.searchParams.get("page") || "1", 10);
  if (!keyword || keyword.length > 100) return json({ error: "検索語は1〜100文字で入力してください。" }, 400);
  if (!JOYSOUND_TYPES.has(type)) return json({ error: "検索方法を確認してください。" }, 400);
  if (!Number.isInteger(page) || page < 1 || page > 10000) return json({ error: "ページ番号が正しくありません。" }, 400);

  const joyUrl = new URL(type === "artist" ? "/web/search/artist" : "/web/search/song", JOYSOUND_BASE);
  joyUrl.searchParams.set("keyword", keyword);
  joyUrl.searchParams.set("match", "1");
  if (type === "lylic") joyUrl.searchParams.set("searchType", "4");
  if (page > 1 && type !== "artist") joyUrl.searchParams.set("page", String(page));

  try {
    const fetchPage = (url) => fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
        "Referer": `${JOYSOUND_BASE}/web/search`,
      },
      signal: AbortSignal.timeout(20000),
    });
    const response = await fetchPage(joyUrl);
    if (!response.ok) return json({ error: `JOYSOUND公式検索が応答しませんでした (${response.status})。`, code: "joysound_http" }, 502);
    let html = await response.text();
    if (html.length > 5000000) return json({ error: "JOYSOUND公式検索の応答が大きすぎます。", code: "joysound_response_too_large" }, 502);
    if (type === "artist") {
      const artist = findJoysoundArtist(html, keyword);
      if (!artist) return json({ keyword, type, page, pageCount: 1, totalCount: 0, items: [] });
      const artistUrl = new URL(artist.href, JOYSOUND_BASE);
      if (page > 1) artistUrl.searchParams.set("page", String(page));
      const artistResponse = await fetchPage(artistUrl);
      if (!artistResponse.ok) return json({ error: `JOYSOUND公式の楽曲一覧が応答しませんでした (${artistResponse.status})。`, code: "joysound_artist_http" }, 502);
      html = await artistResponse.text();
      if (html.length > 5000000) return json({ error: "JOYSOUND公式の楽曲一覧が大きすぎます。", code: "joysound_response_too_large" }, 502);
      const section = html.match(/<section\b[^>]*\bid="songList"[^>]*>([\s\S]*?)<\/section>/i)?.[1];
      if (!section) return json({ error: "JOYSOUND公式の楽曲一覧を読み取れませんでした。", code: "joysound_artist_structure" }, 502);
      const items = parseJoysoundItems(section).map((item) => ({ ...item, artist: item.artist || artist.name }));
      const countMatch = htmlText(section).match(/曲一覧\s+([\d,]+)\s*件/);
      const totalCount = countMatch ? Number(countMatch[1].replace(/,/g, "")) : items.length;
      return json({ keyword, type, page, pageCount: Math.max(1, Math.ceil(totalCount / JOYSOUND_PAGE_SIZE)), totalCount, artist: artist.name, items });
    }
    const items = parseJoysoundItems(html);
    const totalCount = parseJoysoundCount(html, items.length);
    const pageCount = Math.max(1, Math.ceil(totalCount / JOYSOUND_PAGE_SIZE));
    return json({ keyword, type, page, pageCount, totalCount, items });
  } catch {
    return json({ error: "JOYSOUND公式データの取得に失敗しました。時間をおいて再度お試しください。", code: "joysound_unavailable" }, 502);
  }
}

async function searchJoysoundDetail(request) {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== requestUrl.origin) return json({ error: "この検索リクエストは許可されていません。" }, 403);
    } catch {
      return json({ error: "この検索リクエストは許可されていません。" }, 403);
    }
  }
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });

  const id = requestUrl.searchParams.get("id") || "";
  if (!/^\d{1,10}$/.test(id)) return json({ error: "曲IDが正しくありません。" }, 400);

  try {
    const detail = await loadJoysoundDetail(id);
    if (!detail.title && !detail.artist && !detail.karaokeNumber) {
      return json({ error: "JOYSOUND公式詳細から情報を読み取れませんでした。" }, 502);
    }
    return json(detail);
  } catch (error) {
    if (error instanceof UpstreamError) return json({ error: error.message, code: error.code }, 502);
    return json({ error: "JOYSOUND公式詳細の取得に失敗しました。時間をおいて再度お試しください。" }, 502);
  }
}

async function searchDam(request) {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get("Origin");
  const localFileOrigin = origin === "null";
  if (origin && !localFileOrigin) {
    try {
      if (new URL(origin).origin !== requestUrl.origin) return json({ error: "この検索リクエストは許可されていません。" }, 403);
    } catch {
      return json({ error: "この検索リクエストは許可されていません。" }, 403);
    }
  }
  // Browsers serialize file: origins as "null". Sandboxed documents can also
  // have this origin, so it is not a reliable identity or authentication check.
  const result = await searchDamValidated(request, requestUrl);
  if (localFileOrigin) {
    const response = new Response(result.body, result);
    response.headers.set("Access-Control-Allow-Origin", "null");
    response.headers.set("Vary", "Origin");
    return response;
  }
  return result;
}

async function searchDamValidated(request, requestUrl) {
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });

  const keyword = (requestUrl.searchParams.get("keyword") || "").trim();
  const type = requestUrl.searchParams.get("type") || "keyword";
  const page = Number.parseInt(requestUrl.searchParams.get("page") || "1", 10);
  if (!keyword || keyword.length > 100) return json({ error: "検索語は1〜100文字で入力してください。" }, 400);
  if (!Object.hasOwn(API_PATHS, type)) return json({ error: "検索方法を確認してください。" }, 400);
  if (!Number.isInteger(page) || page < 1 || page > 10000) return json({ error: "ページ番号が正しくありません。" }, 400);

  try {
    const authKey = await getOfficialAuthKey();
    const body = {
      modelTypeCode: "1",
      serialNo: "BA000001",
      keyword,
      compId: "1",
      authKey,
      sort: "2",
      dispCount: "20",
      pageNo: String(page),
    };
    if (type !== "artist") {
      body.contentsCode = null;
      body.serviceCode = null;
    }

    const damResponse = await fetch(`${DAM_BASE}/dkwebsys/search-api/${API_PATHS[type]}`, {
      method: "POST",
      headers: {
        ...DAM_BROWSER_HEADERS,
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: DAM_BASE,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(18000),
    });
    if (!damResponse.ok) throw new UpstreamError("dam_api_http", `DAM公式検索APIが応答しませんでした (${damResponse.status})。`);

    const upstream = await damResponse.json();
    if (upstream?.result?.statusCode !== "0000") {
      throw new UpstreamError("dam_api_rejected", "DAM公式検索APIで検索できませんでした。別のキーワードでお試しください。");
    }
    const info = upstream.data || {};
    const items = Array.isArray(upstream.list) ? upstream.list.slice(0, 20).map(cleanItem) : [];
    return json({
      keyword: String(info.keyword || keyword).slice(0, 100),
      type,
      page: Number(info.pageNo) || page,
      pageCount: Math.max(1, Number(info.pageCount) || 1),
      totalCount: Math.max(0, Number(info.totalCount) || 0),
      items,
    });
  } catch (error) {
    if (error instanceof UpstreamError) return json({ error: error.message, code: error.code }, 502);
    return json({ error: "DAM公式データの取得に失敗しました。時間をおいて再度お試しください。", code: "upstream_unavailable" }, 502);
  }
}

function normalizeMatchTitle(value) {
  return String(value || "").normalize("NFKC")
    .replace(/^\s*[+＋]\s*新曲\s*/i, "")
    .replace(/《(?:本人映像|アニメ映像|LIVE映像|ライブ映像|ミュージックビデオ|アニメカラオケ)》/gi, "")
    .replace(/[（(](?:ビデオクリップバージョン|ビデオクリップ|本人映像|アニメ映像|LIVE映像|ライブ映像|カラオケバージョン)[）)]$/i, "")
    .replace(/[\s　]+/g, "").toLowerCase();
}

function normalizeMatchArtist(value) {
  return String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[\s　・･&＆、，,.。]/g, "");
}

async function callDamApi(path, params) {
  const authKey = await getOfficialAuthKey();
  const body = { modelTypeCode: "1", compId: "1", authKey, ...params };
  if (path.startsWith("Search")) body.serialNo = "BA000001";
  const response = await fetch(`${DAM_BASE}/dkwebsys/search-api/${path}`, {
    method: "POST",
    headers: {
      ...DAM_BROWSER_HEADERS,
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: DAM_BASE,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(18000),
  });
  if (!response.ok) throw new UpstreamError("dam_detail_http", `DAM公式詳細が応答しませんでした (${response.status})。`);
  const upstream = await response.json();
  if (upstream?.result?.statusCode !== "0000") throw new UpstreamError("dam_detail_rejected", "DAM公式詳細を読み取れませんでした。");
  return upstream;
}

async function loadDamMusicDetail(requestNo) {
  const upstream = await callDamApi("GetMusicDetailInfoApi", { requestNo });
  const base = upstream.data || {};
  const models = new Map();
  for (const block of Array.isArray(upstream.list?.[0]?.kModelMusicInfoList) ? upstream.list[0].kModelMusicInfoList : []) {
    for (const model of Array.isArray(block?.eachModelMusicInfoList) ? block.eachModelMusicInfoList : []) {
      const name = String(model?.karaokeModelName || "").trim();
      if (name) models.set(name, name);
    }
  }
  return {
    title: String(base.title || "").slice(0, 160),
    artist: String(base.artist || "").slice(0, 160),
    requestNo: String(base.requestNo || requestNo),
    models: Array.from(models.values()),
    officialUrl: `https://www.clubdam.com/karaokesearch/songleaf.html?requestNo=${encodeURIComponent(String(base.requestNo || requestNo))}`,
  };
}

async function searchDamCrossMatches(title, artist) {
  const keyword = normalizeMatchTitle(title);
  if (!keyword) return [];
  const upstream = await callDamApi("SearchMusicByKeywordApi", {
    keyword,
    sort: "2",
    dispCount: "20",
    pageNo: "1",
    contentsCode: null,
    serviceCode: null,
  });
  return (Array.isArray(upstream.list) ? upstream.list : [])
    .map(cleanItem)
    .filter((item) => normalizeMatchTitle(item.title) === normalizeMatchTitle(title)
      && normalizeMatchArtist(item.artist) === normalizeMatchArtist(artist)
      && /^[A-Za-z0-9-]{1,40}$/.test(String(item.requestNo || "")))
    .slice(0, 4);
}

async function searchJoysoundCrossMatches(title, artist) {
  const keyword = normalizeMatchTitle(title);
  if (!keyword) return [];
  const searchUrl = new URL("/web/search/song", JOYSOUND_BASE);
  searchUrl.searchParams.set("keyword", keyword);
  searchUrl.searchParams.set("match", "1");
  const response = await fetch(searchUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      Referer: `${JOYSOUND_BASE}/web/search`,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new UpstreamError("joysound_cross_http", `JOYSOUND公式検索が応答しませんでした (${response.status})。`);
  const html = await response.text();
  if (html.length > 5000000) throw new UpstreamError("joysound_cross_too_large", "JOYSOUND公式検索の応答が大きすぎます。");
  return parseJoysoundItems(html)
    .filter((item) => normalizeMatchTitle(item.title) === normalizeMatchTitle(title)
      && normalizeMatchArtist(item.artist) === normalizeMatchArtist(artist))
    .slice(0, 4);
}

async function searchCrossDetail(request) {
  const requestUrl = new URL(request.url);
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== requestUrl.origin) return json({ error: "この検索リクエストは許可されていません。" }, 403);
    } catch {
      return json({ error: "この検索リクエストは許可されていません。" }, 403);
    }
  }
  const maker = requestUrl.searchParams.get("maker") || "";
  if (maker !== "dam" && maker !== "joysound") return json({ error: "makerはdamまたはjoysoundを指定してください。" }, 400);

  try {
    if (maker === "dam") {
      const requestNo = requestUrl.searchParams.get("requestNo") || "";
      if (!/^[A-Za-z0-9-]{1,40}$/.test(requestNo)) return json({ error: "DAMリクエストNo.が正しくありません。" }, 400);
      const dam = await loadDamMusicDetail(requestNo);
      const joyCandidates = await searchJoysoundCrossMatches(dam.title, dam.artist);
      const joyMatches = await Promise.all(joyCandidates.map(async (item) => ({
        ...item,
        ...await loadJoysoundDetail(item.id),
        officialUrl: new URL(item.detailPath, JOYSOUND_BASE).href,
      })));
      return json({ sourceMaker: maker, dam, joyMatches });
    }

    const id = requestUrl.searchParams.get("id") || "";
    if (!/^\d{1,10}$/.test(id)) return json({ error: "JOYSOUND曲IDが正しくありません。" }, 400);
    const joy = { ...await loadJoysoundDetail(id), officialUrl: `${JOYSOUND_BASE}/web/search/song/${id}` };
    const damCandidates = await searchDamCrossMatches(joy.title, joy.artist);
    const damMatches = await Promise.all(damCandidates.map((item) => loadDamMusicDetail(String(item.requestNo))));
    return json({ sourceMaker: maker, joy, damMatches });
  } catch (error) {
    if (error instanceof UpstreamError) return json({ error: error.message, code: error.code }, 502);
    return json({ error: "両社の公式配信情報を取得できませんでした。時間をおいて再度お試しください。", code: "cross_detail_unavailable" }, 502);
  }
}

const RANKING_SOURCES = {
  dam: "https://www.clubdam.com/ranking/",
  joysound: "https://www.joysound.com/web/karaoke/ranking/all/weekly",
};

function parseDamRanking(html) {
  const heading = html.match(/<h2\b[^>]*>\s*週間ランキング\s*<\/h2>([\s\S]{0,700})/i);
  if (!heading) throw new UpstreamError("dam_ranking_structure", "DAM公式週間ランキングの見出しを確認できませんでした。");
  const updated = htmlText((heading[1].match(/<span\b[^>]*class=["'][^"']*p-section-header__date[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || [])[1] || "");
  const listStart = html.indexOf('id="weekly-ranking"', heading.index || 0);
  const nextHeading = html.indexOf("<h2", listStart + 1);
  const section = listStart < 0 ? "" : html.slice(listStart, nextHeading < 0 ? html.length : nextHeading);
  const items = [];
  const liPattern = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = liPattern.exec(section)) && items.length < 10) {
    const row = match[1];
    const link = row.match(/<a\b[^>]*class=["'][^"']*p-song--song[^"']*["'][^>]*href=["']([^"']+)["']/i);
    const rank = htmlText((row.match(/<div\b[^>]*class=["'][^"']*p-ranking__num[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "");
    const title = htmlText((row.match(/<h4\b[^>]*class=["'][^"']*p-song__title[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i) || [])[1] || "");
    const artist = htmlText((row.match(/<div\b[^>]*class=["'][^"']*p-song__artist[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "");
    if (!link || !/^\d+$/.test(rank) || !title || !artist) continue;
    items.push({ rank: Number(rank), title, artist, url: new URL(link[1], RANKING_SOURCES.dam).href });
  }
  if (!updated || items.length !== 10) throw new UpstreamError("dam_ranking_structure", "DAM公式週間ランキングからTOP10を読み取れませんでした。");
  return { maker: "dam", period: "週間", updated, source: RANKING_SOURCES.dam, items };
}

function parseJoysoundRanking(html) {
  const periodMatch = htmlText(html).match(/集計期間\s*[:：]\s*((?:\d{4}\/\d{1,2}\/\d{1,2}\s*[-〜～]\s*)?\d{4}\/\d{1,2}\/\d{1,2})/);
  let list = null;
  const scripts = html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    try {
      const document = JSON.parse(match[1]);
      const graph = Array.isArray(document?.["@graph"]) ? document["@graph"] : [document];
      const candidate = graph.find((entry) => entry?.["@type"] === "ItemList" && Array.isArray(entry.itemListElement))
        || graph.map((entry) => entry?.mainEntity).find((entry) => entry?.["@type"] === "ItemList" && Array.isArray(entry.itemListElement));
      if (candidate) { list = candidate; break; }
    } catch {
      // Ignore unrelated or malformed structured data and keep looking.
    }
  }
  const items = (list?.itemListElement || []).slice(0, 10).map((entry) => ({
    rank: Number(entry.position),
    title: String(entry.item?.name || "").trim(),
    artist: String(entry.item?.byArtist?.name || "").trim(),
    url: String(entry.item?.url || "").trim(),
  }));
  if (!periodMatch || items.length !== 10 || items.some((item) => !Number.isInteger(item.rank) || !item.title || !item.artist || !/^https:\/\/www\.joysound\.com\/web\/search\/song\/\d+$/.test(item.url))) {
    throw new UpstreamError("joysound_ranking_structure", "JOYSOUND公式週間ランキングからTOP10を読み取れませんでした。");
  }
  return { maker: "joysound", period: "週間", updated: periodMatch[1].trim(), source: RANKING_SOURCES.joysound, items };
}

async function searchRanking(request) {
  const requestUrl = new URL(request.url);
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  const maker = requestUrl.searchParams.get("maker") || "";
  if (!Object.hasOwn(RANKING_SOURCES, maker)) return json({ error: "makerはdamまたはjoysoundを指定してください。", code: "invalid_maker" }, 400);
  try {
    const response = await fetch(RANKING_SOURCES[maker], {
      headers: { "User-Agent": "Mozilla/5.0", "Accept": "text/html,application/xhtml+xml", "Accept-Language": "ja,en-US;q=0.8,en;q=0.6" },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new UpstreamError(`${maker}_ranking_http`, `${maker.toUpperCase()}公式ランキングが応答しませんでした (${response.status})。`);
    const html = await response.text();
    if (html.length > 10000000) throw new UpstreamError(`${maker}_ranking_response_too_large`, `${maker.toUpperCase()}公式ランキングの応答が大きすぎます。`);
    return json(maker === "dam" ? parseDamRanking(html) : parseJoysoundRanking(html));
  } catch (error) {
    if (error instanceof UpstreamError) return json({ error: error.message, code: error.code }, 502);
    return json({ error: `${maker.toUpperCase()}公式週間ランキングの取得に失敗しました。時間をおいて再度お試しください。`, code: `${maker}_ranking_unavailable` }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/cross-detail") return searchCrossDetail(request);
    if (url.pathname === "/api/ranking") return searchRanking(request);
    if (url.pathname === "/api/detail" && url.searchParams.get("maker") === "joysound") return searchJoysoundDetail(request);
    if (url.pathname === "/api/search" && url.searchParams.get("maker") === "joysound") return searchJoysound(request);
    if (url.pathname === "/api/search") return searchDam(request);
    if (url.pathname.startsWith("/api/")) return json({ error: "APIルートが見つかりません。" }, 404);
    return env.ASSETS.fetch(request);
  },
};
