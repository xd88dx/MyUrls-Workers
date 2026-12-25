// _workers.js — MyUrls 短链接单文件 Workers 版
// 用法：把本文件全部内容粘贴到 Cloudflare Workers 编辑器，绑定 KV 命名空间
//       变量名 LINKS 后部署。functions/short.js + functions/[shortKey].js 是
//       同一逻辑的 Pages 版，改一处请同步另一处。
// 可选变量 CREATE_TOKEN：设置后创建接口要求请求头 X-Api-Token 或
//       Authorization: Bearer <token>；不设置则保持公开创建（旧行为）。
// 首页 HOME_URL：根路径回源的静态首页地址，Fork 后可换成自己的 Pages 域名。

const HOME_URL = 'https://kiko923.github.io/MyUrls-Workers/';

const MAX_LONG_URL_LENGTH = 8192;
const MAX_BODY_LENGTH = 65536;
const RANDOM_KEY_LENGTH = 7;
const RANDOM_KEY_ATTEMPTS = 8;
const SHORT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(['short', 'index', '_routes', '_workers', 'favicon']);
const BLOCKED_DOMAINS = ['cloudfront.net', 'github.io'];
const BLOCKED_REDIRECT =
  'https://www.baidu.com/s?wd=%E5%9B%BD%E5%AE%B6%E5%8F%8D%E8%AF%88%E4%B8%AD%E5%BF%83APP';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Api-Token, Authorization',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function fail(message) {
  return jsonResponse({ Code: 201, Message: message });
}

function decodeBase64Utf8(raw) {
  let s = String(raw).trim().replace(/\s+/g, '+').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error('invalid base64 characters');
  while (s.length % 4 !== 0) s += '=';
  const binary = atob(s);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return binary;
  }
}

function decodeLongUrl(raw) {
  const value = String(raw).trim();
  if (/^https?:\/\//i.test(value)) return value;
  return decodeBase64Utf8(value);
}

function normalizeLongUrl(raw) {
  const value = String(raw).trim();
  if (!value) throw new Error('longUrl is empty');
  if (value.length > MAX_LONG_URL_LENGTH) throw new Error('longUrl is too long');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('longUrl is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('only http/https URLs are allowed');
  }
  if (!url.hostname) throw new Error('longUrl has no host');
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (BLOCKED_DOMAINS.some((d) => host === d || host.endsWith('.' + d))) {
    return BLOCKED_REDIRECT;
  }
  return url.href;
}

function validateShortKey(raw) {
  if (typeof raw === 'number') raw = String(raw);
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!SHORT_KEY_PATTERN.test(key)) return null;
  if (RESERVED_KEYS.has(key.toLowerCase())) return null;
  return key;
}

function generateRandomKey(length = RANDOM_KEY_LENGTH) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const limit = 256 - (256 % chars.length);
  let result = '';
  while (result.length < length) {
    const buf = new Uint8Array(length * 2);
    crypto.getRandomValues(buf);
    for (const byte of buf) {
      if (byte >= limit) continue;
      result += chars[byte % chars.length];
      if (result.length === length) break;
    }
  }
  return result;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(request) {
  const expected = typeof CREATE_TOKEN !== 'undefined' ? CREATE_TOKEN : '';
  if (!expected) return true;
  const headerToken = request.headers.get('x-api-token');
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const provided = headerToken || bearer;
  return !!provided && timingSafeEqual(provided, String(expected));
}

function pickHost(request, url) {
  const candidates = [
    request.headers.get('cdn-client-host'),
    request.headers.get('eo-client-host'),
    request.headers.get('host'),
  ];
  for (const candidate of candidates) {
    if (candidate && /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(candidate) && candidate.length <= 253) {
      return candidate;
    }
  }
  return url.host;
}

async function parseBodyAuto(request) {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const text = await request.text();
    if (text.length > MAX_BODY_LENGTH) return { error: 'request body too large' };
    let data;
    try {
      data = JSON.parse(text || '{}');
    } catch {
      return { error: 'invalid JSON body' };
    }
    if (!data || typeof data !== 'object') return { error: 'invalid JSON body' };
    return { longUrl: data.longUrl ?? null, shortKey: data.shortKey ?? null };
  }

  if (
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('multipart/form-data')
  ) {
    const formData = await request.formData();
    const pick = (name) => {
      const v = formData.get(name);
      return typeof v === 'string' ? v : null;
    };
    return { longUrl: pick('longUrl'), shortKey: pick('shortKey') };
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_LENGTH) return { error: 'request body too large' };
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      return { longUrl: data.longUrl ?? null, shortKey: data.shortKey ?? null };
    } catch {
      return { error: 'invalid JSON body' };
    }
  }
  const params = new URLSearchParams(trimmed);
  if (params.has('longUrl') || params.has('shortKey')) {
    return { longUrl: params.get('longUrl'), shortKey: params.get('shortKey') };
  }
  return { longUrl: trimmed || null, shortKey: null };
}

function kvMissing() {
  return typeof LINKS === 'undefined' || !LINKS;
}

async function handleCreate(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    if (kvMissing()) {
      return jsonResponse({
        Code: 500,
        Message: '请去Workers控制台-设置 将变量名称设定为“LINKS”并绑定KV命名空间然后重试部署！',
      });
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ Code: 405, Message: 'Method not allowed' }, 405);
    }
    if (!isAuthorized(request)) {
      return jsonResponse({ Code: 401, Message: 'unauthorized: missing or invalid token' }, 401);
    }
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > MAX_BODY_LENGTH) return fail('request body too large');

    const url = new URL(request.url);
    let rawLongUrl;
    let rawShortKey;
    if (request.method === 'GET') {
      rawLongUrl = url.searchParams.get('longUrl');
      rawShortKey = url.searchParams.get('shortKey');
    } else {
      // 旧版只认 formData，JSON 请求会直接抛错；现与 Pages 版一致自动兼容
      const parsed = await parseBodyAuto(request);
      if (parsed.error) return fail(parsed.error);
      rawLongUrl = parsed.longUrl;
      rawShortKey = parsed.shortKey;
    }

    if (rawLongUrl === null || rawLongUrl === undefined || String(rawLongUrl).trim() === '') {
      return fail('No longUrl provided');
    }
    if (typeof rawLongUrl !== 'string' && typeof rawLongUrl !== 'number') {
      return fail('longUrl must be a string');
    }

    let longUrl;
    try {
      longUrl = normalizeLongUrl(decodeLongUrl(rawLongUrl));
    } catch (err) {
      return fail(`Invalid longUrl: ${err.message}`);
    }

    let shortKey;
    if (rawShortKey !== null && rawShortKey !== undefined && String(rawShortKey).trim() !== '') {
      shortKey = validateShortKey(rawShortKey);
      if (!shortKey) {
        return fail(
          'Invalid shortKey: use 1-64 characters of A-Z, a-z, 0-9, "-" or "_", ' +
            'and avoid reserved words such as "short"'
        );
      }
      if (await LINKS.get(shortKey)) {
        return fail(`The custom shortKey "${shortKey}" already exists.`);
      }
    } else {
      for (let attempt = 0; attempt < RANDOM_KEY_ATTEMPTS && !shortKey; attempt++) {
        const candidate = generateRandomKey();
        if (!(await LINKS.get(candidate))) shortKey = candidate;
      }
      if (!shortKey) return fail('failed to generate a unique short key, please retry');
    }

    await LINKS.put(shortKey, longUrl);

    const host = pickHost(request, url);
    const ip =
      request.headers.get('eo-client-ip') || request.headers.get('cf-connecting-ip') || null;
    const city =
      request.headers.get('eo-client-city') ||
      request.headers.get('cf-ipcity') ||
      (request.cf && request.cf.city) ||
      null;

    return jsonResponse({
      Code: 1,
      Message: 'URL stored successfully',
      ShortUrl: `${url.protocol}//${host}/${shortKey}`,
      LongUrl: longUrl,
      ShortKey: shortKey,
      ip,
      city,
    });
  } catch (err) {
    console.error('_workers.js create error:', err);
    return jsonResponse({ Code: 500, Message: 'Worker exception caught' }, 500);
  }
}

async function handleRedirect(request, suffix) {
  const notFound = () =>
    new Response('该短链接不存在或已失效\nThis short link does not exist or has expired', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  if (kvMissing()) {
    return new Response(
      '请去Workers控制台-设置 将变量名称设定为“LINKS”并绑定KV命名空间然后重试部署！',
      { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }
  try {
    if (!suffix || suffix.length > 512) return notFound();
    const longUrl = await LINKS.get(suffix);
    if (!longUrl) return notFound();
    let target;
    try {
      target = new URL(longUrl);
    } catch {
      return notFound();
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return notFound();
    return new Response(null, {
      status: 301,
      headers: {
        Location: target.href,
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error('_workers.js redirect error:', err);
    return new Response('Internal Server Error', { status: 500 });
  }
}

async function handleHome() {
  try {
    // 首页是静态页，边缘缓存一小时，避免每次访问都回源
    const resp = await fetch(HOME_URL, {
      cf: { cacheEverything: true, cacheTtl: 3600 },
    });
    if (resp.ok) return resp;
    throw new Error(`home upstream ${resp.status}`);
  } catch (err) {
    console.error('_workers.js home error:', err);
    return new Response(
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' +
        '<title>MyUrls</title></head><body><p>首页暂时不可用，短链接创建接口 ' +
        '<code>POST /short</code> 与跳转仍可正常使用。</p></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/') {
    event.respondWith(handleHome());
  } else if (url.pathname === '/short') {
    event.respondWith(handleCreate(event.request));
  } else {
    // 只认单段路径为短码；旧版取第一段就跳，/a/b 也会误跳到 a 的目标
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 1) {
      let suffix = segments[0];
      try {
        suffix = decodeURIComponent(suffix);
      } catch {
        /* 保持原样查 KV，查不到自然 404 */
      }
      event.respondWith(handleRedirect(event.request, suffix));
    } else {
      event.respondWith(new Response('Not Found', { status: 404 }));
    }
  }
});
