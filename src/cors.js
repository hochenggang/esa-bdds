/**
 * S3 通道上的跨域支持。
 *
 * 用途只有一个：让浏览器能直接跟这个网关说话（预签名 URL 下载、网页直传）。
 * 默认 `access-control-allow-origin: *`；要收紧就设 `CORS_ORIGIN=https://a.example.com`，
 * 也可以写逗号分隔的多个来源，请求来源命中才回显。设成空字符串则整段关掉。
 *
 * 预检不鉴权：OPTIONS 本来就带不了 SigV4 签名，浏览器也不会在预检里带凭据。
 */

const ALLOW_METHODS = 'GET, PUT, HEAD, POST, DELETE, OPTIONS';
const MAX_AGE = '86400';

/** 常见 S3 客户端会带的头；预检若明确列出，就以它为准。 */
const FALLBACK_ALLOW_HEADERS = [
  'authorization',
  'content-type',
  'content-md5',
  'content-length',
  'x-amz-date',
  'x-amz-content-sha256',
  'x-amz-decoded-content-length',
  'x-amz-security-token',
  'x-amz-user-agent',
  'x-amz-sdk-checksum-algorithm',
  'x-amz-checksum-crc32',
  'x-amz-checksum-crc32c',
  'x-amz-checksum-sha1',
  'x-amz-checksum-sha256',
  'range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'cache-control',
  'accept',
  'origin',
].join(', ');

/** 不让 JS 读到的头（ETag、Range 信息）在跨域里是看不见的，顺手全暴露。 */
const EXPOSE_HEADERS = [
  'etag',
  'last-modified',
  'content-length',
  'content-range',
  'accept-ranges',
  'x-amz-request-id',
].join(', ');

/** 允许来源：`*` 直接放行，否则按逗号分隔的名单匹配请求的 Origin。 */
function allowedOrigin(config, request) {
  const configured = config.corsOrigin;
  if (!configured) return null;
  if (configured === '*') return '*';

  const origin = request.headers.get('origin');
  if (!origin) return null;
  const list = configured
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.includes(origin) ? origin : null;
}

export function corsHeaders(config, request) {
  const origin = allowedOrigin(config, request);
  if (!origin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-expose-headers': EXPOSE_HEADERS,
    // 具体来源时要按 Origin 分缓存，`*` 不需要
    vary: origin === '*' ? 'accept-encoding' : 'origin, accept-encoding',
  };
}

export function preflightResponse(config, request) {
  const cors = corsHeaders(config, request);
  // 跨域关掉时别给 allow-methods，浏览器就会按不允许处理
  if (!Object.keys(cors).length) return new Response(null, { status: 204 });

  return new Response(null, {
    status: 204,
    headers: {
      ...cors,
      'access-control-allow-methods': ALLOW_METHODS,
      'access-control-allow-headers':
        request.headers.get('access-control-request-headers') ?? FALLBACK_ALLOW_HEADERS,
      'access-control-max-age': MAX_AGE,
    },
  });
}

/** 头是不可变的，改就得重新包一层；流式响应也能这么转。 */
export function withCors(response, config, request) {
  const headers = corsHeaders(config, request);
  if (!Object.keys(headers).length) return response;

  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}
