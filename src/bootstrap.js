/**
 * 引导页：KV 里没有 token 时，来这里走一次 OAuth。
 *
 * 用 `redirect_uri=oob`：百度授权页直接把 code 显示在页面上，用户复制后粘回来即可，
 * 不需要公网回调地址，也不需要处理 state 回跳。
 */

import { errors } from './errors.js';
import { timingSafeEqual } from './util.js';

const AUTHORIZE = 'https://openapi.baidu.com/oauth/2.0/authorize';
const CALLBACK = '/-/code';

export async function handleBootstrap(request, url, ctx) {
  const path = url.pathname;

  if (path === '/-/auth' && request.method === 'GET') return authPage(url, ctx);
  if (path === CALLBACK && (request.method === 'GET' || request.method === 'POST')) {
    return submitCode(request, url, ctx);
  }
  if (path === '/-/status' && request.method === 'GET') return status(url, ctx);
  if (path === '/-/logout' && request.method === 'POST') return logout(request, url, ctx);

  return json({ error: 'not_found', message: `No route for ${request.method} ${path}` }, 404);
}

async function authPage(url, ctx) {
  requireAdmin(url, ctx);
  const authorizeUrl = buildAuthorizeUrl(ctx.config);
  const current = await ctx.tokens.status().catch(() => ({ authorized: false }));
  const action = `${CALLBACK}${adminQuery(url)}`;

  const banner = current.authorized
    ? `<p class="ok">当前已授权，access_token 还有 ${Math.max(0, current.expires_in)} 秒到期（会自动续期）。要换账号再走一次即可。</p>`
    : '<p class="warn">当前未授权，S3 请求会返回 503。按下面两步做一次即可。</p>';

  const body = `
    ${banner}
    <h2>1. 打开授权页</h2>
    <p><a class="btn" href="${escapeHtml(authorizeUrl)}" target="_blank" rel="noreferrer">打开百度授权页</a></p>
    <p class="hint">登录后页面会显示一段 <code>code</code>，点复制。</p>
    <h2>2. 粘回来</h2>
    <form method="post" action="${escapeHtml(action)}">
      <input name="code" placeholder="把 code 粘贴到这里（也可以粘贴整段回调 URL）" autocomplete="off" spellcheck="false" required>
      <button type="submit">提交并保存</button>
    </form>
    <p class="hint">code 有效期 10 分钟，一次性使用。提交成功后 token 会写进 EdgeKV。</p>`;

  return html(page('授权百度网盘', body));
}

async function submitCode(request, url, ctx) {
  requireAdmin(url, ctx);
  const raw = await readCode(request, url);
  const code = normalizeCode(raw);

  if (!code) {
    return html(
      page(
        '缺少 code',
        `<p>没有读到 code。回到 <a href="${escapeHtml(`/-/auth${adminQuery(url)}`)}">授权页</a> 重新复制一次。</p>`,
      ),
      400,
    );
  }

  try {
    const token = await ctx.tokens.exchangeCode(code);
    return html(
      page(
        '授权成功',
        `<p class="ok">access_token 已写入 KV，有效期到 <code>${new Date(token.expires_at * 1000).toISOString()}</code>。</p>
         <p>现在可以回去跑 <code>aws s3api list-buckets</code> 了。</p>
         <p><a href="${escapeHtml(`/-/status${adminQuery(url)}`)}">查看状态</a></p>`,
      ),
    );
  } catch (error) {
    const message = error?.message ?? '换取 token 失败';
    return html(
      page(
        '授权失败',
        `<p class="warn">${escapeHtml(message)}</p>
         <p>常见原因：code 过期（10 分钟）、code 已被用过、<code>redirect_uri</code> 与取 code 时不一致。</p>
         <p><a href="${escapeHtml(`/-/auth${adminQuery(url)}`)}">重试</a></p>`,
      ),
      400,
    );
  }
}

async function status(url, ctx) {
  requireAdmin(url, ctx);
  const token = await ctx.tokens.status();
  return json({
    ...token,
    buckets: ctx.config.buckets,
    appRoot: ctx.config.appRoot,
    region: ctx.config.region,
    downloadMode: ctx.config.downloadMode,
    maxUploadBytes: ctx.config.maxUploadBytes,
  });
}

async function logout(request, url, ctx) {
  requireAdmin(url, ctx);
  await ctx.tokens.clear();
  return new Response(null, { status: 204 });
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

function requireAdmin(url, ctx) {
  const expected = ctx.config.adminToken;
  if (!expected) return;
  const provided = url.searchParams.get('token') ?? url.searchParams.get('admin_token') ?? '';
  if (!timingSafeEqual(provided, expected)) {
    throw errors.accessDenied('ADMIN_TOKEN is required for this endpoint.');
  }
}

function adminQuery(url) {
  const token = url.searchParams.get('token') ?? url.searchParams.get('admin_token');
  return token ? `?token=${encodeURIComponent(token)}` : '';
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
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
