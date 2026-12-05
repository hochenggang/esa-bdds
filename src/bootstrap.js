/**
 * 授权引导：KV 里没有 token 时，来这里走一次 OAuth。
 *
 * 用 `redirect_uri=oob`：百度授权页直接把 code 显示在页面上，用户复制后粘回来即可，
 * 不需要公网回调地址，也不需要处理 state 回跳。
 *
 * 没有 admin token：这个口的所有权判定就是"KV 里有没有 token"。
 * 已授权一律 403、不带任何页面——否则任何人都能塞一个自己的 code 把网关换成他的网盘。
 * 真要换账号，到 ESA 控制台删掉 KV 里的 token 再回来。
 */

import { describeError, errors } from './errors.js';

const AUTHORIZE = 'https://openapi.baidu.com/oauth/2.0/authorize';
const CALLBACK = '/-/code';

const ROUTES = {
  '/-/auth': { GET: authPage },
  [CALLBACK]: { GET: submitCode, POST: submitCode },
  '/-/status': { GET: status },
};

export async function handleBootstrap(request, url, ctx) {
  const handler = ROUTES[url.pathname]?.[request.method];
  if (!handler) return notFound(request, url);
  return handler(request, url, ctx);
}

async function authPage(request, url, ctx) {
  await requireUnauthorized(ctx);

  const body = `
    <p class="warn">当前未授权，S3 请求会返回 503。按下面两步做一次即可。</p>
    <h2>1. 打开授权页</h2>
    <p><a class="btn" href="${escapeHtml(buildAuthorizeUrl(ctx.config))}" target="_blank" rel="noreferrer">打开百度授权页</a></p>
    <p class="hint">登录后页面会显示一段 <code>code</code>，点复制。</p>
    <h2>2. 粘回来</h2>
    <form method="post" action="${CALLBACK}">
      <input name="code" placeholder="把 code 粘贴到这里（也可以粘贴整段回调 URL）" autocomplete="off" spellcheck="false" required>
      <button type="submit">提交并保存</button>
    </form>
    <p class="hint">code 有效期 10 分钟，一次性使用。提交成功后 token 会写进 EdgeKV。</p>`;

  return htmlPage('授权百度网盘', body);
}

async function submitCode(request, url, ctx) {
  await requireUnauthorized(ctx);

  const code = normalizeCode(await readCode(request, url));
  if (!code) return plain('缺少 code：回到 /-/auth 复制一次。', 400);

  try {
    const token = await ctx.tokens.exchangeCode(code);
    const expiresAt = new Date(token.expires_at * 1000).toISOString();
    return htmlPage(
      '授权成功',
      `<p class="ok">access_token 已写入 KV，有效期到 <code>${escapeHtml(expiresAt)}</code>。</p>
       <p><a href="/-/status">查看状态</a></p>`,
    );
  } catch (error) {
    // 百度说 code 无效/过期（invalid_grant）：KV 里就算有残渣也清掉，保证下次能直接重来。
    if (error?.details?.oauthError) await clearQuietly(ctx.tokens);
    return plain(`授权失败：${describeError(error)}`, 400);
  }
}

async function status(request, url, ctx) {
  // 保活：cron 每 4 小时打一次这个口，剩余寿命低于阈值时顺手续一次。
  // 不能只读 KV —— 那要等到有真实 S3 请求才会触发 ensure()，
  // 长期没人用就会把 access_token 放到过期。
  const kept = await ctx.tokens.keepalive(ctx.config.keepaliveSeconds);
  if (!kept) return json({ authorized: false });

  const token = kept.token;
  const expired = kept.remaining <= 0;
  return json({
    authorized: !expired || kept.refreshed,
    expires_at: token.expires_at,
    expires_in: token.expires_at - Math.floor(Date.now() / 1000),
    scope: token.scope ?? '',
    updated_at: token.updated_at ?? null,
    refresh: {
      refreshed: kept.refreshed,
      remaining_seconds: kept.remaining,
      below_seconds: ctx.config.keepaliveSeconds,
      ...(kept.error ? { error: kept.error } : {}),
    },
  });
}

/**
 * 授权口的门禁：KV 里有 token 就 403，连页面都不给。
 * 这是唯一的所有权判定——已授权时谁都进不来，所以不必再要 admin token。
 */
async function requireUnauthorized(ctx) {
  const token = await ctx.tokens.read();
  if (token) throw errors.accessDenied('Already authorized.');
}

async function clearQuietly(tokens) {
  try {
    await tokens.clear();
  } catch {
    // 清不掉也不影响本次结果：下次进来还是会被门禁挡住，用户手动删 KV 即可。
  }
}

function buildAuthorizeUrl(config) {
  const target = new URL(AUTHORIZE);
  target.searchParams.set('response_type', 'code');
  target.searchParams.set('client_id', config.clientId);
  target.searchParams.set('redirect_uri', config.redirectUri);
  target.searchParams.set('scope', config.scope);
  return target.toString();
}

async function readCode(request, url) {
  if (request.method === 'GET') return url.searchParams.get('code') ?? '';

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json')) {
    const data = await request.json().catch(() => null);
    return String(data?.code ?? '');
  }
  if (contentType.includes('form')) {
    const form = await request.formData().catch(() => null);
    return String(form?.get('code') ?? '');
  }
  return request.text();
}

/** 允许直接粘整段回调 URL；顺手去掉换行与空格。 */
function normalizeCode(raw) {
  const cleaned = String(raw ?? '').replace(/\s+/g, '');
  if (!cleaned) return '';
  const match = /[?&]code=([^&]+)/.exec(cleaned);
  if (!match) return cleaned;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** `/-/` 下的页面别被缓存，也别被嵌进别人的 iframe。 */
const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
};

function notFound(request, url) {
  return json({ error: 'not_found', message: `No route for ${request.method} ${url.pathname}` }, 404);
}

function plain(message, status = 500) {
  return new Response(message, {
    status,
    headers: { ...PAGE_HEADERS, 'content-type': 'text/plain; charset=utf-8' },
  });
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { ...PAGE_HEADERS, 'content-type': 'application/json; charset=utf-8' },
  });
}

function htmlPage(title, content, status = 200) {
  return new Response(page(title, content), {
    status,
    headers: { ...PAGE_HEADERS, 'content-type': 'text/html; charset=utf-8' },
  });
}

function page(title, content) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:640px;margin:56px auto;padding:0 20px;color:#1f2328}
  h1{font-size:20px;margin:0 0 18px}
  h2{font-size:14px;margin:24px 0 8px;color:#57606a;text-transform:uppercase;letter-spacing:.04em}
  code{background:#f1f3f5;padding:2px 6px;border-radius:4px;font-size:13px}
  p{margin:8px 0}
  .btn{display:inline-block;background:#1f6feb;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-weight:500}
  .btn:hover{background:#1a5fd0}
  input{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #d0d7de;border-radius:6px;font-size:14px}
  button{margin-top:10px;background:#1f2328;color:#fff;border:0;padding:9px 16px;border-radius:6px;font-size:14px;cursor:pointer}
  .hint{color:#57606a;font-size:13px}
  .ok{color:#1a7f37;background:#eaf7ee;padding:8px 12px;border-radius:6px}
  .warn{color:#9a6700;background:#fff8e5;padding:8px 12px;border-radius:6px}
  form{margin:0}
</style></head><body><h1>${escapeHtml(title)}</h1>${content}</body></html>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
