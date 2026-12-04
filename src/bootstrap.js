/**
 * 引导页：KV 里没有 token 时，来这里走一次 OAuth。
 *
 * 用 `redirect_uri=oob`：百度授权页直接把 code 显示在页面上，用户复制后粘回来即可，
 * 不需要公网回调地址，也不需要处理 state 回跳。
 */

import { downloadVariants } from './backend.js'
import { describeError, errors } from './errors.js';
import { isTransientKvError } from './tokens.js';
import { sleep, timingSafeEqual } from './util.js';

const AUTHORIZE = 'https://openapi.baidu.com/oauth/2.0/authorize';
const CALLBACK = '/-/code';
/** 构建脚本注入；本地 node --test 跑时没有，退化成 dev。 */
const BUILD = typeof __BUILD__ === 'undefined' ? 'dev' : __BUILD__;
const CLIENT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) abdds-s3-probe/1.0';
/** 裸探测只放百度系域名，别让调试口变成通用 SSRF。 */
const ALLOWED_PROBE_HOST = /(^|\.)(baidu\.com|baidupcs\.com|bcebos\.com|bdstatic\.com)$/i;

export async function handleBootstrap(request, url, ctx) {
  const path = url.pathname;
  // runtime 是每请求新建的，把请求挂上去让 requireAdmin 能读鉴权头。
  ctx.request = request;

  // 自检/探测口默认关闭：它们能列元信息、甚至把对象内容取回来。
  // 关着就当没这个路由（404），不告诉探测者"这里有个开关"。
  if (path.startsWith('/-/debug') && !ctx.config.debugMode) {
    return json({ error: 'not_found', message: `No route for ${request.method} ${path}` }, 404);
  }

  if (path === '/-/auth' && request.method === 'GET') return authPage(url, ctx);
  if (path === CALLBACK && (request.method === 'GET' || request.method === 'POST')) {
    return submitCode(request, url, ctx);
  }
  if (path === '/-/status' && request.method === 'GET') return status(url, ctx);
  if (path === '/-/debug' && request.method === 'GET') return debug(url, ctx);
  if (path === '/-/debug/pan' && request.method === 'GET') return panProbe(url, ctx);
  if (path === '/-/debug/meta' && request.method === 'GET') return metaProbe(url, ctx);
  if (path === '/-/debug/raw' && request.method === 'GET') return rawProbe(url, ctx);
  if (path === '/-/debug/download' && request.method === 'GET') return downloadProbe(url, ctx);
  if (path === '/-/logout' && request.method === 'POST') return logout(request, url, ctx);

  return json({ error: 'not_found', message: `No route for ${request.method} ${path}` }, 404);
}

async function authPage(url, ctx) {
  requireAdmin(url, ctx);

  let current = null;
  let failure = null;
  try {
    current = await ctx.tokens.status();
  } catch (error) {
    failure = describeError(error);
  }

  if (failure) {
    const banner = `<p class="warn">EdgeKV 读写失败，授权结果无处可存：<br><code>${escapeHtml(failure)}</code><br>
      先打开 <a href="${escapeHtml(`/-/debug${adminQuery(url)}`)}">/-/debug</a> 排查空间名是否与 <code>KV_NAMESPACE</code> 一致。</p>`;
    return html(page('授权百度网盘', banner), 500);
  }

  // 已经授权就不用再走流程了：日常续期靠 ensure() 在剩余不足 3 天时自动刷新，
  // 只有换账号或 refresh_token 彻底失效才需要重来，那时先清 KV。
  if (current.authorized && !forceAllowed(url, ctx)) {
    return alreadyAuthorizedPage(current, url, ctx);
  }

  const authorizeUrl = buildAuthorizeUrl(ctx.config);
  const action = `${CALLBACK}${authQuery(url)}`;

  const body = `
    <p class="warn">当前未授权，S3 请求会返回 503。按下面两步做一次即可。</p>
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

/**
 * 已授权还打开授权页没有意义，而且会误导人以为要重新授权。
 * 直接 403，把"真想换账号该怎么办"写清楚。
 *
 * 注意：这里只给文字说明，不放任何"清授权"按钮 —— 一个能被打开的页面
 * 顺手就把授权清掉，等于把 DoS 做成了链接。清理只能靠显式 POST /-/logout
 * 或控制台删 KV。
 */
function alreadyAuthorizedPage(current, url, ctx) {
  const seconds = Math.max(0, Number(current.expires_in) || 0);
  const hasAdmin = Boolean(ctx.config.adminToken);
  const forceHint = hasAdmin
    ? '<p class="hint">临时调试可以带 <code>?force=1</code> 跳过这个拦截（需要 admin token）。</p>'
    : '<p class="hint">没有配置 ADMIN_TOKEN，所以 <code>?force=1</code> 不生效，只能按上面的方式清 KV。</p>';
  const body = `
    <p class="ok">当前已经授权，access_token 还有 ${seconds} 秒到期。剩余不足 3 天时会自动续期，不需要再走一次授权。</p>
    <h2>确实要换账号 / 重新授权</h2>
    <ol>
      <li>清掉当前的 token：到 ESA 控制台手工删掉 KV 里 <code>token</code> 这个 key。</li>
      <li>再回来打开 <a href="${escapeHtml(`/-/auth${adminQuery(url)}`)}">/-/auth</a>，就会重新给出授权链接。</li>
    </ol>
    ${forceHint}`;

  return html(page('已授权', body), 403);
}

async function submitCode(request, url, ctx) {
  requireAdmin(url, ctx);

  // 狗洞在这里：已授权时谁塞一个自己的 code，就能把网盘授权换成他的账号。
  if (!forceAllowed(url, ctx)) {
    let current = null;
    try {
      current = await ctx.tokens.status();
    } catch {
      current = null; // KV 读不动就别拦，否则谁都授权不了了
    }
    if (current?.authorized) return alreadyAuthorizedPage(current, url, ctx);
  }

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
    const hint = /EdgeKV/i.test(message)
      ? `code 本身没问题，是 token 存不进 KV。先看 <a href="${escapeHtml(`/-/debug${adminQuery(url)}`)}">/-/debug</a>。`
      : '常见原因：code 过期（10 分钟）、code 已被用过、<code>redirect_uri</code> 与取 code 时不一致。';
    return html(
      page(
        '授权失败',
        `<p class="warn">${escapeHtml(message)}</p>
         <p>${hint}</p>
         <p><a href="${escapeHtml(`/-/auth${adminQuery(url)}`)}">重试</a></p>`,
      ),
      400,
    );
  }
}

async function status(url, ctx) {
  requireAdmin(url, ctx);
  const token = await ctx.tokens.status();
  // 没配 ADMIN_TOKEN 时这就是个匿名接口，只告诉"授没授权、什么时候到期"，
  // 桶名、appRoot 这些不往外说。
  if (!ctx.config.adminToken) return json(token);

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
  requireConfiguredAdmin(url, ctx);
  await ctx.tokens.clear();
  return new Response(null, { status: 204 });
}

/**
 * 自检页：逐步探一遍 EdgeKV，并把真实错误（含 cause）原样吐出来。
 * 线上出现 500 时先看这里，比从 S3 的 InternalError 里猜快得多。
 */
async function debug(url, ctx) {
  requireConfiguredAdmin(url, ctx);

  const probeKey = 'abdds-probe';
  const steps = [];
  const record = async (step, run) => {
    try {
      steps.push({ step, ok: true, result: (await run()) ?? null });
    } catch (error) {
      steps.push({ step, ok: false, error: describeError(error) });
    }
  };

  await record('kv.put', async () => {
    await ctx.kv.put(probeKey, 'ok');
    return 'written';
  });

  // get 单独测：EdgeKV 最终一致，刚写完的 key 常会短暂报 "namespace is not exists"
  const attempts = [];
  let readOk = false;
  let visible = false;
  for (const delay of [0, 80, 250]) {
    if (delay) await sleep(delay);
    try {
      const value = await ctx.kv.get(probeKey, { type: 'text' });
      visible = value === 'ok';
      readOk = true;
      attempts.push({ attempt: attempts.length + 1, ok: true, value: value ?? null });
      break;
    } catch (error) {
      attempts.push({ attempt: attempts.length + 1, ok: false, error: describeError(error) });
      if (!isTransientKvError(error)) break;
    }
  }
  steps.push({ step: 'kv.get', ok: readOk, visible, attempts });

  await record('kv.delete', () => ctx.kv.delete(probeKey));
  await record('token.read', async () => {
    const token = await ctx.tokens.read();
    return token ? { access_token: mask(token.access_token), expires_at: token.expires_at } : null;
  });

  const healthy = steps.every((step) => step.ok);
  return json(
    {
      endpoint: url.origin,
      build: BUILD,
      edgeKvGlobal: typeof globalThis.EdgeKV,
      config: {
        kvNamespace: ctx.config.kvNamespace,
        bucket: primaryBucket(ctx.config),
        appRoot: ctx.config.appRoot,
        region: ctx.config.region,
        downloadMode: ctx.config.downloadMode,
        maxUploadBytes: ctx.config.maxUploadBytes,
        redirectUri: ctx.config.redirectUri,
        clientId: mask(ctx.config.clientId),
        adminToken: ctx.config.adminToken ? 'set' : 'unset',
      },
      kv: steps,
      hint: healthy
        ? visible
          ? null
          : 'kv.get 能读但不回显刚写的内容：EdgeKV 传播延迟（最长约 300 秒），几秒后重试即可。'
        : 'kv.get 持续报 "namespace is not exists" 以外的错误：检查控制台空间名是否与 KV_NAMESPACE 完全一致。',
    },
    healthy ? 200 : 500,
  );
}

function mask(value) {
  const text = String(value ?? '');
  if (text.length <= 8) return text ? '***' : '';
  return `${text.slice(0, 4)}***${text.slice(-4)}`;
}

/**
 * 直接把上游原始返回吐出来：`meta` / `meta?dlink=1` / `list` 各一次。
 * HEAD、GET 出怪问题时，看这里的 errno 比对着 S3 层的 InternalError 猜快得多。
 * 注意：一次最多 4 个子请求，所以这里只探 4 步。
 */
async function panProbe(url, ctx) {
  requireConfiguredAdmin(url, ctx);

  const bucket = url.searchParams.get('bucket') ?? primaryBucket(ctx.config);
  const key = url.searchParams.get('key') ?? '';
  const root = `${ctx.config.appRoot}/${bucket}`;
  const target = key ? `${root}/${key}` : root;

  const steps = [];
  const probe = async (name, run) => {
    try {
      const data = await run();
      steps.push({ step: name, ok: true, data: data ?? null });
    } catch (error) {
      steps.push({
        step: name,
        ok: false,
        errno: error?.code ?? null,
        errmsg: error?.message ?? null,
        error: describeError(error),
      });
    }
  };

  await probe('meta(bucketDir)', () => ctx.client.meta({ path: root }));
  if (key) {
    await probe('meta(key)', () => ctx.client.meta({ path: target }));
    await probe('meta(key,dlink=1)', () => ctx.client.meta({ path: target, withDlink: true }));
  }
  await probe('list(bucketDir,limit=5)', () => ctx.client.list({ dir: root, start: 0, limit: 5 }));

  return json({ appRoot: ctx.config.appRoot, bucketDir: root, target, steps });
}

/**
 * 通用 meta 探针：`path` 之外的所有 query 都原样透传给百度。
 * 用来远程试 `dlink=1` / `web=1` / `thumb=0` 这些组合，不用为每种组合改代码。
 */
async function metaProbe(url, ctx) {
  requireConfiguredAdmin(url, ctx);

  const target = url.searchParams.get('path');
  if (!target) {
    return json(
      {
        error: '需要 path',
        example: '/-/debug/meta?path=/apps/baidu_oss/baidu_oss/probe/a.txt&dlink=1&web=1',
      },
      400,
    );
  }

  const extra = {};
  for (const [key, value] of url.searchParams) {
    if (['path', 'token', 'admin_token'].includes(key)) continue;
    extra[key] = value;
  }

  try {
    const item = await ctx.client.metaRaw({ path: target, extra });
    return json({
      path: target,
      extra,
      fields: item ? Object.keys(item) : [],
      hasDlink: Boolean(item?.dlink),
      hasS3Handle: Boolean(item?.s3_handle),
      dlinkHost: item?.dlink ? safeHost(item.dlink) : null,
      item,
    });
  } catch (error) {
    return json({ path: target, extra, errno: error?.code ?? null, error: describeError(error) }, 400);
  }
}
/**
 * 下载链路探测：不光看状态码，还把每一跳（含 302 跳转）都记下来，
 * 并抓开头一小段内容 —— 用来判断"边缘侧到底能不能把字节流取回来"。
 *
 * 参数：bucket / key / via(dlink|xpan|all) / ua(pan|client) / range / follow(0-2) / sample
 * 注意边缘函数单次最多 4 个子请求，所以一次探测别选 all + follow=2 同时打太多候选。
 */
async function downloadProbe(url, ctx) {
  requireConfiguredAdmin(url, ctx);

  const bucket = url.searchParams.get('bucket') ?? primaryBucket(ctx.config);
  const key = url.searchParams.get('key') ?? '';
  if (!key) return json({ error: '需要 key', example: '/-/debug/download?key=probe/a.txt&via=xpan' }, 400);

  const path = `${ctx.config.appRoot}/${bucket}/${key}`;
  const item = await ctx.client.meta({ path, withDlink: true, withBlocks: true });
  if (!item || item.isdir) return json({ error: '不存在', path }, 404);

  const token = (await ctx.tokens.ensure()).access_token;
  const variants = downloadVariants(item, token);
  const only = url.searchParams.get('via') ?? '';
  const picked = only && only !== 'all' ? variants.filter((v) => v.via === only) : variants;
  if (!picked.length) {
    return json({ error: `没有 ${only} 这个候选`, available: variants.map((v) => v.via) }, 400);
  }

  const options = readTraceOptions(url);
  const results = [];
  for (const variant of picked) {
    results.push(await traceFetch(variant, options));
  }

  return json({
    path,
    size: Number(item.size) || 0,
    hasDlink: Boolean(item.dlink),
    variants: variants.map((variant) => variant.via),
    options,
    results,
  });
}

/**
 * 任意百度域名的裸探测：拿 dlink / 302 后的真实文件地址单独试 UA、Range。
 * 只允许百度系域名，避免变成一个通用 SSRF 跳板。
 */
async function rawProbe(url, ctx) {
  requireConfiguredAdmin(url, ctx);

  const target = url.searchParams.get('url') ?? '';
  if (!target) return json({ error: '需要 url', example: '/-/debug/raw?url=https://d.pcs.baidu.com/file/...' }, 400);

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return json({ error: 'url 不合法' }, 400);
  }
  if (!ALLOWED_PROBE_HOST.test(parsed.hostname)) {
    return json({ error: `只允许百度系域名，收到 ${parsed.hostname}` }, 400);
  }

  const result = await traceFetch({ via: 'raw', url: target }, { ...readTraceOptions(url), follow: 2 });
  return json({ host: parsed.host, ...result });
}

function readTraceOptions(url) {
  const ua = url.searchParams.get('ua');
  return {
    ua: ua === 'client' ? CLIENT_UA : 'pan.baidu.com',
    range: url.searchParams.get('range') ?? '',
    follow: clamp(Number(url.searchParams.get('follow') ?? 1), 0, 2),
    sampleLength: clamp(Number(url.searchParams.get('sample') ?? 32), 8, 96),
    timeoutMs: clamp(Number(url.searchParams.get('timeout') ?? 2200), 300, 4000),
  };
}

/** 逐跳跟，最多跟 follow 跳；每一跳都记录状态、目标主机、耗时和开头一小段。 */
async function traceFetch({ via, url: start }, options) {
  const hops = [];
  let target = start;

  for (let index = 0; index <= options.follow; index += 1) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const headers = { 'user-agent': options.ua };
      if (options.range) headers.range = options.range;
      const response = await fetch(target, { headers, redirect: 'manual', signal: controller.signal });
      const location = response.headers.get('location');
      const done = response.status === 200 || response.status === 206;
      const sample = await peek(response, done ? options.sampleLength : 160);
      hops.push({
        hop: index + 1,
        host: safeHost(target),
        status: response.status,
        ms: Date.now() - started,
        contentType: response.headers.get('content-type'),
        contentLength: response.headers.get('content-length'),
        locationHost: location ? safeHost(location) : null,
        sample,
      });

      if (!(response.status >= 300 && response.status < 400 && location)) {
        return { via, ok: done, hops };
      }
      target = new URL(location, target).toString();
    } catch (error) {
      hops.push({ hop: index + 1, host: safeHost(target), error: describeError(error), ms: Date.now() - started });
      return { via, ok: false, hops };
    } finally {
      clearTimeout(timer);
    }
  }

  return { via, ok: false, hops };
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/** BUCKETS 是列表；调试口默认探第一个。 */
function primaryBucket(config) {
  return config.buckets?.[0] ?? '';
}

/** 读一小段就取消，避免把整文件读进内存。 */
async function peek(response, limit = 64) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  try {
    const { value } = await reader.read();
    return new TextDecoder().decode((value ?? new Uint8Array()).slice(0, limit));
  } finally {
    reader.cancel().catch(() => {});
  }
}

function safeHost(value) {
  try {
    return new URL(value).host;
  } catch {
    return 'invalid-url';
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

function requireAdmin(url, ctx) {
  const expected = ctx.config.adminToken;
  if (!expected) return;
  if (!timingSafeEqual(adminCredential(url, ctx), expected)) {
    throw errors.accessDenied('ADMIN_TOKEN is required for this endpoint.');
  }
}

/** 优先读请求头：query 里的 token 会进日志和 Referer。 */
function adminCredential(url, ctx) {
  const header = ctx?.request?.headers?.get?.('x-admin-token');
  if (header) return header;
  const authorization = ctx?.request?.headers?.get?.('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (bearer) return bearer[1].trim();
  return url.searchParams.get('token') ?? url.searchParams.get('admin_token') ?? '';
}

/**
 * 危险口（清授权、调试探针）不接受"没配 ADMIN_TOKEN 就等于全开放"。
 * 没配就直接 403 —— 否则任何人打开链接就能清掉 token 或把对象内容读走。
 */
function requireConfiguredAdmin(url, ctx) {
  if (!ctx.config.adminToken) {
    throw errors.accessDenied(
      'ADMIN_TOKEN 未配置：该操作必须先设置 ADMIN_TOKEN。清理授权也可以在 ESA 控制台手工删 KV 里的 token。',
    );
  }
  requireAdmin(url, ctx);
}

function adminQuery(url) {
  const token = url.searchParams.get('token') ?? url.searchParams.get('admin_token');
  return token ? `?token=${encodeURIComponent(token)}` : '';
}

/** `?force=1` 是唯一的"已授权也要重来"通道，用来换账号或 refresh_token 报废时救命。 */
function forceRequested(url) {
  return url.searchParams.get('force') === '1';
}

/**
 * force 只有在配了 ADMIN_TOKEN 时才生效：没配就等于人人可绕过，
 * 那还不如让他们去控制台删 KV。
 */
function forceAllowed(url, ctx) {
  return Boolean(ctx.config.adminToken) && forceRequested(url);
}

/** 授权口内部跳转/表单要带上 admin token 和 force。 */
function authQuery(url) {
  const params = new URLSearchParams();
  const token = url.searchParams.get('token') ?? url.searchParams.get('admin_token');
  if (token) params.set('token', token);
  if (forceRequested(url)) params.set('force', '1');
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** `/-/` 下的页面常带 token，别让它从 Referer 漏出去，也别被嵌进别人的 iframe。 */
const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
};

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { ...PAGE_HEADERS, 'content-type': 'application/json; charset=utf-8' },
  });
}

function html(body, status = 200) {
  return new Response(body, {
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
