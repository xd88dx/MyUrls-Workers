// functions/short.js — 创建短链接（Cloudflare Pages Functions）
// 注意：_workers.js 是同一逻辑的单文件 Workers 版，改这里时请同步改那边。
//
// 接口约定（与 sub-web 等既有客户端兼容，不要轻易改）：
//   GET  /short?longUrl=<Base64 长链接>&shortKey=<可选自定义后缀>
//   POST /short  JSON / x-www-form-urlencoded / multipart/form-data / 纯文本
//   成功：HTTP 200 {"Code":1,"ShortUrl":...,"LongUrl":...,"ShortKey":...}
//   业务失败：HTTP 200 {"Code":201,"Message":...}（历史约定，客户端按 Code 判断）
// 可选环境变量 CREATE_TOKEN：设置后创建接口要求请求头 X-Api-Token 或
// Authorization: Bearer <token>，不设置则保持公开创建（旧行为）。

const MAX_LONG_URL_LENGTH = 8192;
const MAX_BODY_LENGTH = 65536;
const RANDOM_KEY_LENGTH = 7;
const RANDOM_KEY_ATTEMPTS = 8;
const SHORT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// 与路由/静态文件冲突、建了也访问不到的后缀（大小写不敏感）
const RESERVED_KEYS = new Set(['short', 'index', '_routes', '_workers', 'favicon']);
// 命中这些域名（含子域名）的长链接会被替换为反诈宣传页（历史行为，保留）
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

// Base64 解码：兼容标准/URL-safe 字母表、缺失填充、GET 查询串里 + 被
// 解成空格的情况；按 UTF-8 还原（中文链接），旧客户端的 Latin-1 编码
// 在 UTF-8 解码失败时回退，避免存量调用方式失效。
export function decodeBase64Utf8(raw) {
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

// 把客户端传来的 longUrl 还原成明文：明文 http(s) 链接直接接受，
// 其余按 Base64 解码（sub-web 等客户端的既有传法）。
export function decodeLongUrl(raw) {
  const value = String(raw).trim();
  if (/^https?:\/\//i.test(value)) return value;
  return decodeBase64Utf8(value);
}

// 校验并规范化长链接。只允许 http/https，杜绝非 http/https 的
// 危险协议被存成短链接；返回规范化后的 URL 字符串，非法时抛错。
export function normalizeLongUrl(raw) {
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

export function validateShortKey(raw) {
  if (typeof raw === 'number') raw = String(raw);
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!SHORT_KEY_PATTERN.test(key)) return null;
  if (RESERVED_KEYS.has(key.toLowerCase())) return null;
  return key;
}

// 密码学随机短码（拒绝采样避免取模偏差），旧版 Math.random 可预测、
// 短码容易被枚举猜中。
export function generateRandomKey(length = RANDOM_KEY_LENGTH) {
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

function isAuthorized(request, expectedToken) {
  if (!expectedToken) return true;
  const headerToken = request.headers.get('x-api-token');
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const provided = headerToken || bearer;
  return !!provided && timingSafeEqual(provided, String(expectedToken));
}

// ShortUrl 的域名：优先 CDN 回源头（EdgeOne 等场景下 Host 是回源域名），
// 但头可伪造，只接受合法 hostname 形态，否则用请求本身的 host。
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
    return { longUrl: data.longUrl ?? null, shortKey: data.shortKey ?? null, contentType };
  }

  if (
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('multipart/form-data')
  ) {
    const formData = await request.formData();
    const pick = (name) => {
      const v = formData.get(name);
      return typeof v === 'string' ? v : null; // 文件字段等非字符串一律忽略
    };
    return { longUrl: pick('longUrl'), shortKey: pick('shortKey'), contentType };
  }

  // 纯文本：依次尝试 JSON、key=value、整段就是长链接/Base64
  const raw = await request.text();
  if (raw.length > MAX_BODY_LENGTH) return { error: 'request body too large' };
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      return { longUrl: data.longUrl ?? null, shortKey: data.shortKey ?? null, contentType };
    } catch {
      return { error: 'invalid JSON body' };
    }
  }
  const params = new URLSearchParams(trimmed);
  if (params.has('longUrl') || params.has('shortKey')) {
    return { longUrl: params.get('longUrl'), shortKey: params.get('shortKey'), contentType };
  }
  return { longUrl: trimmed || null, shortKey: null, contentType };
}

export async function onRequest(context) {
  const { request, env } = context;
  const kv = env && env.LINKS;

  // 预检请求不依赖 KV，先放行，避免跨域客户端在配置未完成时也报错
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    if (!kv) {
      return jsonResponse({
        Code: 500,
        Message: '请去Pages控制台-设置 将变量名称设定为“LINKS”并绑定KV命名空间然后重试部署！',
      });
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ Code: 405, Message: 'Method not allowed' }, 405);
    }
    if (!isAuthorized(request, env.CREATE_TOKEN)) {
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
      if (await kv.get(shortKey)) {
        return fail(`The custom shortKey "${shortKey}" already exists.`);
      }
    } else {
      // 随机短码必须查重重试，旧版直接 put 会静默覆盖撞上的已有短链接
      for (let attempt = 0; attempt < RANDOM_KEY_ATTEMPTS && !shortKey; attempt++) {
        const candidate = generateRandomKey();
        if (!(await kv.get(candidate))) shortKey = candidate;
      }
      if (!shortKey) return fail('failed to generate a unique short key, please retry');
    }

    await kv.put(shortKey, longUrl);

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
    // 不把堆栈回给客户端（旧版会带 Stack 字段）
    console.error('short.js error:', err);
    return jsonResponse({ Code: 500, Message: 'Worker exception caught' }, 500);
  }
}
