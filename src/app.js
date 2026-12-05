import { createBackend } from './backend.js';
import { handleBootstrap } from './bootstrap.js';
import { loadConfig, missingConfig } from './config.js';
import { preflightResponse, withCors } from './cors.js';
import { toS3Error } from './errors.js';
import { openKv } from './kv.js';
import { createBudget, PanClient } from './pan.js';
import { handleS3 } from './s3.js';
import { TokenStore } from './tokens.js';

export async function handleRequest(request, bindings = {}) {
  const url = new URL(request.url);

  if (url.pathname === '/favicon.ico') return new Response(null, { status: 404 });

  let config;
  try {
    config = loadConfig(bindings);
  } catch (error) {
    return plain(`配置错误：${error.message}`, 500);
  }

  const missing = missingConfig(config);
  if (missing.length) {
    return plain(`缺少环境变量：${missing.join('、')}`, 500);
  }

  let runtime;
  try {
    runtime = createRuntime(config);
  } catch (error) {
    return plain(error.message, 500);
  }

  if (url.pathname.startsWith('/-/')) {
    try {
      return await handleBootstrap(request, url, runtime);
    } catch (error) {
      const mapped = toS3Error(error);
      return plain(`${mapped.code}: ${mapped.message}`, mapped.status);
    }
  }

  // 预检不鉴权：浏览器不会在 OPTIONS 里带签名，也不该让它先过鉴权。
  if (request.method === 'OPTIONS') return preflightResponse(config, request);

  return withCors(await handleS3(request, runtime), config, request);
}

export function createRuntime(config) {
  const kv = openKv(config);
  const tokens = new TokenStore({ kv, config });
  const client = new PanClient({ tokens, config, budget: createBudget(config.subrequestBudget) });
  const backend = createBackend({ config, client, tokens });
  return { config, tokens, backend };
}

function plain(message, status) {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}