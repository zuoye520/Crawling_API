/**
 * Extract API and WebSocket URLs from JavaScript bundle source (e.g. Next.js chunks).
 * Uses regex-based static analysis to find URL strings and fetch/axios-like calls.
 */

const https = require('https');
const http = require('http');

const CHUNK_URL_REGEX = /_next\/static\/chunks\/[^"'\s]+\.js/i;
const MAX_CHUNKS_TO_FETCH = 25;
const FETCH_TIMEOUT_MS = 15000;
const MAX_JS_SIZE = 500 * 1024; // 500KB per chunk

const NOISE_PATTERNS = [
  /^https?:\/\/www\.w3\.org\//i,
  /^https?:\/\/reactjs\.org\/docs\/error-decoder/i,
  /^https?:\/\/fonts\.googleapis\.com\/?$/i,
  /(?:xlink|namespace|MathML| xhtml|svg)$/i,
  /^https?:\/\/n$/i,
  /^https?:\/\/[^/]+\.(?:png|jpg|jpeg|gif|svg|ico|css|woff2?|ttf)(?:\?|$)/i,
];
const API_PATH_HINT = /\/(?:api|graphql|v1|v2|v3|ws|socket|rest)\b/i;

// Full URL patterns (capture group = URL)
const PATTERNS = [
  // "https://...", 'https://...', `https://...` (non-greedy, stop at quote/backtick)
  { re: /["'`](https?:\/\/[^"'`\s]+)["'`]/g, type: 'http' },
  { re: /["'`](wss?:\/\/[^"'`\s]+)["'`]/g, type: 'websocket' },
  // Path-only: "/api/...", '/api/...', `/api/...`
  { re: /["'`](\/(?:api|graphql|v1|v2|v3)[^"'`\s]*)["'`]/g, type: 'http' },
  // fetch("/api/...") or fetch(`...`)
  { re: /fetch\s*\(\s*["'`]([^"'`]+)["'`]/g, type: 'http' },
  // axios.get("/api/..."), axios.post("..."), etc.
  { re: /axios\.(?:get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/g, type: 'http' },
  // .get("/api/...") / .post("...") (common in API client wrappers)
  { re: /\.(?:get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/g, type: 'http' },
  // request("/api/...") or request(`...`)
  { re: /\brequest\s*\(\s*["'`]([^"'`]+)["'`]/g, type: 'http' },
  // WebSocket constructor: new WebSocket("wss://...")
  { re: /new\s+WebSocket\s*\(\s*["'`]([^"'`]+)["'`]/g, type: 'websocket' },
  // Template literals: `https://${host}/api/...` - match `.../api/...` or full URL in backticks
  { re: /`(https?:\/\/[^`]+)`/g, type: 'http' },
  { re: /`(wss?:\/\/[^`]+)`/g, type: 'websocket' },
  { re: /`(\/(?:api|graphql)[^`]*)`/g, type: 'http' },
];

function isNoiseUrl(url) {
  if (!url || url.length < 10) return true;
  for (const p of NOISE_PATTERNS) {
    if (p.test(url)) return true;
  }
  return false;
}

function isRelevantUrl(url, baseOrigin, type) {
  if (isNoiseUrl(url)) return false;
  try {
    const u = new URL(url);
    if (baseOrigin && u.origin === baseOrigin) return true;
    if (type === 'websocket') return /^wss?:\/\//i.test(url);
    if (type === 'http') {
      if (API_PATH_HINT.test(u.pathname)) return true;
      if (baseOrigin && u.origin !== baseOrigin && !API_PATH_HINT.test(u.pathname)) return false;
    }
  } catch {}
  return true;
}

function extractFromSource(jsContent, baseOrigin) {
  if (!jsContent || typeof jsContent !== 'string') return [];
  const seen = new Set();
  const results = [];

  const resolveUrl = (value) => {
    value = value.trim();
    if (!value) return null;
    if (/^https?:\/\//i.test(value) || /^wss?:\/\//i.test(value)) return value;
    try {
      return new URL(value, baseOrigin).href;
    } catch {
      return value.startsWith('/') ? `${baseOrigin}${value}` : null;
    }
  };

  for (const { re, type } of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(jsContent)) !== null) {
      const raw = m[1];
      const url = resolveUrl(raw);
      if (!url) continue;
      if (!isRelevantUrl(url, baseOrigin, type)) continue;
      const key = `${type}:${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ url, type, raw });
    }
  }

  return results;
}

function isChunkUrl(url) {
  try {
    return CHUNK_URL_REGEX.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function getSameOriginChunkUrls(httpEntries, targetOrigin) {
  const urls = [];
  const seen = new Set();
  for (const entry of httpEntries) {
    if (entry.method !== 'GET') continue;
    try {
      const u = new URL(entry.url);
      if (u.origin !== targetOrigin) continue;
      if (!isChunkUrl(entry.url)) continue;
      if (seen.has(entry.url)) continue;
      seen.add(entry.url);
      urls.push(entry.url);
    } catch {}
  }
  return urls.slice(0, MAX_CHUNKS_TO_FETCH);
}

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(url, { timeout: FETCH_TIMEOUT_MS }, (res) => {
      const chunks = [];
      let length = 0;
      res.on('data', (chunk) => {
        length += chunk.length;
        if (length <= MAX_JS_SIZE) chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (length > MAX_JS_SIZE) resolve({ body, truncated: true });
        else resolve({ body, truncated: false });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

async function extractFromChunkUrls(chunkUrls, baseOrigin, onProgress) {
  const all = [];
  const concurrency = 5;
  let done = 0;

  for (let i = 0; i < chunkUrls.length; i += concurrency) {
    const batch = chunkUrls.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      batch.map(async (url) => {
        const { body } = await fetchUrl(url);
        const found = extractFromSource(body, baseOrigin);
        if (onProgress) {
          done += 1;
          onProgress(done, chunkUrls.length);
        }
        return found;
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled') all.push(...r.value);
    }
  }

  const byKey = new Map();
  for (const item of all) {
    const key = `${item.type}:${item.url}`;
    if (!byKey.has(key)) byKey.set(key, { ...item, sources: 0 });
    byKey.get(key).sources += 1;
  }

  return [...byKey.values()];
}

module.exports = {
  extractFromSource,
  extractFromChunkUrls,
  getSameOriginChunkUrls,
  isChunkUrl,
};
