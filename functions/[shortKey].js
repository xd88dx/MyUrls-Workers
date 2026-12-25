// functions/[shortKey].js — 短链接跳转（Cloudflare Pages Functions）
// 注意：_workers.js 里有同一跳转逻辑，改这里时请同步改那边。

export async function onRequest(context) {
  const { env, params } = context;
  const kv = env && env.LINKS;
  const notFound = () =>
    new Response('该短链接不存在或已失效\nThis short link does not exist or has expired', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });

  // 旧版没判空：KV 未绑定时直接抛错变 500 白页
  if (!kv) {
    return new Response(
      '请去Pages控制台-设置 将变量名称设定为“LINKS”并绑定KV命名空间然后重试部署！',
      { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }

  try {
    const shortKey = params.shortKey;
    if (!shortKey || shortKey.length > 512) return notFound();
    const longUrl = await kv.get(shortKey);
    if (!longUrl) return notFound();

    // 存量数据可能是旧版无校验时写入的非 http/https 或损坏链接，
    // 只跳转 http/https，其余按失效处理，避免 Response.redirect 抛错或危险协议跳转
    let target;
    try {
      target = new URL(longUrl);
    } catch {
      return notFound();
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return notFound();

    // 短链接创建后不可修改，301 + 一小时缓存可显著减少 KV 读取；
    // 管理员在 KV 控制台手动改值后，最多一小时内仍可能跳旧地址。
    return new Response(null, {
      status: 301,
      headers: {
        Location: target.href,
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error('[shortKey].js error:', err);
    return new Response('Internal Server Error', { status: 500 });
  }
}
