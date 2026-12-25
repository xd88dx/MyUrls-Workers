// 本地测试：mock KV + 内网目标地址，不发任何外网请求。
// 运行：node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { onRequest as createShort } from '../functions/short.js';
import { onRequest as redirectShort } from '../functions/[shortKey].js';

const LOCAL = 'http://127.0.0.1:8080';
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

function mockKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => store.set(k, v),
  };
}

async function create(kv, { method = 'POST', body, contentType = 'application/json', headers = {}, env = {} } = {}) {
  const init = { method, headers: { host: '127.0.0.1:8788', ...headers } };
  if (method === 'POST') {
    init.headers['content-type'] = contentType;
    init.body = contentType === 'application/json' && typeof body !== 'string' ? JSON.stringify(body) : body;
  }
  const url = method === 'GET' ? `${LOCAL}/short?${body}` : `${LOCAL}/short`;
  const resp = await createShort({ request: new Request(url, init), env: { LINKS: kv, ...env }, params: {} });
  return { status: resp.status, headers: resp.headers, json: await resp.json().catch(() => null) };
}

test('创建：JSON + 自定义后缀，跳转回内网目标', async () => {
  const kv = mockKv();
  const r = await create(kv, { body: { longUrl: b64(`${LOCAL}/docs/page?a=1`), shortKey: 'doc1' } });
  assert.equal(r.json.Code, 1);
  assert.equal(r.json.ShortKey, 'doc1');
  assert.equal(kv.store.get('doc1'), `${LOCAL}/docs/page?a=1`);

  const resp = await redirectShort({
    request: new Request(`${LOCAL}/doc1`),
    env: { LINKS: kv },
    params: { shortKey: 'doc1' },
  });
  assert.equal(resp.status, 301);
  assert.equal(resp.headers.get('location'), `${LOCAL}/docs/page?a=1`);
  assert.match(resp.headers.get('cache-control'), /max-age=3600/);
});

test('创建：表单 / 纯文本 / GET / 明文链接都兼容', async () => {
  const kv = mockKv();
  const form = await create(kv, {
    contentType: 'application/x-www-form-urlencoded',
    body: new URLSearchParams({ longUrl: b64(`${LOCAL}/form`), shortKey: 'form1' }).toString(),
  });
  assert.equal(form.json.Code, 1);

  const text = await create(kv, { contentType: 'text/plain', body: b64(`${LOCAL}/plain-text`) });
  assert.equal(text.json.Code, 1);

  const get = await create(kv, {
    method: 'GET',
    body: new URLSearchParams({ longUrl: b64(`${LOCAL}/via-get`), shortKey: 'get1' }).toString(),
  });
  assert.equal(get.json.Code, 1);

  const plain = await create(kv, { body: { longUrl: `${LOCAL}/already-plain`, shortKey: 'plain1' } });
  assert.equal(plain.json.Code, 1);
  assert.equal(kv.store.get('plain1'), `${LOCAL}/already-plain`);
});

test('中文路径链接按 UTF-8 还原并规范化', async () => {
  const kv = mockKv();
  const r = await create(kv, { body: { longUrl: b64(`${LOCAL}/中文路径/页面`), shortKey: 'zh1' } });
  assert.equal(r.json.Code, 1);
  assert.equal(new URL(kv.store.get('zh1')).pathname, '/%E4%B8%AD%E6%96%87%E8%B7%AF%E5%BE%84/%E9%A1%B5%E9%9D%A2');
});

test('Base64 缺填充 / URL-safe / 查询串空格都能解', async () => {
  const kv = mockKv();
  const raw = b64(`${LOCAL}/a?x=>>>???`);
  const urlSafeNoPad = raw.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const r = await create(kv, { body: { longUrl: urlSafeNoPad, shortKey: 'b64a' } });
  assert.equal(r.json.Code, 1);
});

test('拒绝非 http/https 协议、带凭据、超长与坏链接', async () => {
  const kv = mockKv();
  for (const [key, target] of [
    ['badproto', `ftp://127.0.0.1:2121/file`],
    ['badcred', `http://user:pass@127.0.0.1:8080/`],
    ['badurl', 'not a url at all'],
  ]) {
    const r = await create(kv, { body: { longUrl: b64(target), shortKey: key } });
    assert.equal(r.json.Code, 201, target);
    assert.equal(kv.store.has(key), false);
  }
  const big = await create(kv, { body: { longUrl: b64(`${LOCAL}/${'a'.repeat(9000)}`), shortKey: 'big1' } });
  assert.equal(big.json.Code, 201);
});

test('自定义后缀校验：保留字、斜杠、对象型、已存在', async () => {
  const kv = mockKv({ taken: `${LOCAL}/old` });
  for (const shortKey of ['short', 'SHORT', 'a/b', 'has space', 'dot.key', { a: 1 }, 'x'.repeat(65)]) {
    const r = await create(kv, { body: { longUrl: b64(`${LOCAL}/x`), shortKey } });
    assert.equal(r.json.Code, 201, JSON.stringify(shortKey));
  }
  const dup = await create(kv, { body: { longUrl: b64(`${LOCAL}/new`), shortKey: 'taken' } });
  assert.equal(dup.json.Code, 201);
  assert.equal(kv.store.get('taken'), `${LOCAL}/old`);
});

test('随机短码查重重试，不覆盖已有链接', async () => {
  const kv = mockKv();
  // 先占满随机空间不可行，改为验证连续创建互不相同且都可跳转
  const keys = new Set();
  for (let i = 0; i < 50; i++) {
    const r = await create(kv, { body: { longUrl: b64(`${LOCAL}/item/${i}`) } });
    assert.equal(r.json.Code, 1);
    assert.match(r.json.ShortKey, /^[A-Za-z0-9]{7}$/);
    keys.add(r.json.ShortKey);
  }
  assert.equal(keys.size, 50);
});

test('违规域名按主机名匹配：子域名命中、路径误杀不再发生', async () => {
  const kv = mockKv();
  const blockedHost = ['foo', 'github', 'io'].join('.');
  const hit = await create(kv, { body: { longUrl: b64(`https://${blockedHost}/x`), shortKey: 'blk1' } });
  assert.equal(hit.json.Code, 1);
  assert.notEqual(kv.store.get('blk1'), `https://${blockedHost}/x`);

  const pathOnly = await create(kv, { body: { longUrl: b64(`${LOCAL}/github.io/page`), shortKey: 'okpath' } });
  assert.equal(pathOnly.json.Code, 1);
  assert.equal(kv.store.get('okpath'), `${LOCAL}/github.io/page`);
});

test('OPTIONS 预检、方法限制、无 KV、坏 JSON', async () => {
  const kv = mockKv();
  const opt = await createShort({
    request: new Request(`${LOCAL}/short`, { method: 'OPTIONS' }),
    env: {},
    params: {},
  });
  assert.equal(opt.status, 204);

  const put = await create(kv, { method: 'PUT' });
  assert.equal(put.status, 405);

  const noKv = await createShort({
    request: new Request(`${LOCAL}/short`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }),
    env: {},
    params: {},
  });
  assert.equal((await noKv.json()).Code, 500);

  const badJson = await create(kv, { body: '{oops', contentType: 'application/json' });
  assert.equal(badJson.json.Code, 201);
  assert.equal(badJson.json.Stack, undefined);
});

test('可选 CREATE_TOKEN：无口令 401，带口令通过', async () => {
  const kv = mockKv();
  const denied = await create(kv, { body: { longUrl: b64(`${LOCAL}/secret`) }, env: { CREATE_TOKEN: 'test-token' } });
  assert.equal(denied.status, 401);
  const ok = await create(kv, {
    body: { longUrl: b64(`${LOCAL}/secret`), shortKey: 'sec1' },
    env: { CREATE_TOKEN: 'test-token' },
    headers: { 'x-api-token': 'test-token' },
  });
  assert.equal(ok.json.Code, 1);
});

test('跳转：不存在 404、无 KV 500、存量坏值不跳', async () => {
  const kv = mockKv({ broken: 'not a url', legacy: `ftp://127.0.0.1:2121/file` });
  for (const key of ['missing', 'broken', 'legacy']) {
    const resp = await redirectShort({
      request: new Request(`${LOCAL}/${key}`),
      env: { LINKS: kv },
      params: { shortKey: key },
    });
    assert.equal(resp.status, 404, key);
  }
  const noKv = await redirectShort({
    request: new Request(`${LOCAL}/x`),
    env: {},
    params: { shortKey: 'x' },
  });
  assert.equal(noKv.status, 500);
});

test('Workers 单文件版：创建/跳转/多段路径/首页回退（本地 mock）', async () => {
  const kv = mockKv();
  const code = await readFile(new URL('../_workers.js', import.meta.url), 'utf8');
  let handler;
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    crypto,
    LINKS: kv,
    fetch: async () => new Response('<html>local home</html>', { status: 200 }),
    addEventListener: (type, fn) => { handler = fn; },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  assert.equal(typeof handler, 'function');

  async function dispatch(request) {
    let responsePromise;
    handler({ request, respondWith: (p) => { responsePromise = p; } });
    return responsePromise;
  }

  const created = await dispatch(new Request(`${LOCAL}/short`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:8788' },
    body: JSON.stringify({ longUrl: b64(`${LOCAL}/worker-target`), shortKey: 'w1' }),
  }));
  assert.equal((await created.json()).Code, 1);

  const jumped = await dispatch(new Request(`${LOCAL}/w1`));
  assert.equal(jumped.status, 301);
  assert.equal(jumped.headers.get('location'), `${LOCAL}/worker-target`);

  const multi = await dispatch(new Request(`${LOCAL}/w1/extra`));
  assert.equal(multi.status, 404);

  const home = await dispatch(new Request(`${LOCAL}/`));
  assert.equal(home.status, 200);
  assert.match(await home.text(), /local home/);
});
