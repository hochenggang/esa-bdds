/**
 * S3 协议层：路由 + 鉴权 + XML 编解码。
 *
 * 只实现"备份几个配置文件"需要的最小面：
 *   ListBuckets / CreateBucket / HeadBucket / DeleteBucket / GetBucketLocation
 *   ListObjects(v1/v2) / DeleteObjects
 *   PutObject(单步) / GetObject(302) / HeadObject / DeleteObject
 * 其余一律 501 NotImplemented —— 尤其是分片上传，本项目明确不做。
 */

import { decodeAwsChunked, isAwsChunked } from './aws-chunked.js';
import { errors, S3Error, toS3Error } from './errors.js';
import { PanError } from './pan.js';
import { verifyPayloadHash, verifyRequest } from './sigv4.js';
import {
  deleteResultXml,
  errorXml,
  listBucketsXml,
  listObjectsXml,
  locationXml,
  parseDeleteKeys,
  xmlResponse,
} from './s3xml.js';

const BUCKET_QUERY = new Set([
  'list-type',
  'prefix',
  'delimiter',
  'max-keys',
  'continuation-token',
  'start-after',
  'marker',
  'encoding-type',
  'fetch-owner',
  'location',
  'delete',
]);

const OBJECT_QUERY = new Set([
  'response-content-type',
  'response-content-disposition',
  'response-cache-control',
  'response-expires',
  'response-content-language',
  'response-content-encoding',
]);

export async function handleS3(request, ctx) {
  const requestId = randomId();
  try {
    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);

    if (segments.length === 0) {
      assertOnly(url.searchParams, new Set());
      const auth = await authenticate(request, ctx);
      if (request.method !== 'GET') throw errors.methodNotAllowed(request.method, 'SERVICE');
      return xmlResponse(listBucketsXml(ctx.config.buckets, auth.accessKeyId), 200, {
        'x-amz-request-id': requestId,
      });
    }

    const bucket = decodeSegment(segments[0]);
    const key = segments.slice(1).map(decodeSegment).join('/');

    if (!key) {
      return await handleBucket(request, url, bucket, ctx, requestId);
    }
    return await handleObject(request, url, bucket, key, ctx, requestId);
  } catch (error) {
    return errorResponse(error, requestId, request.method === 'HEAD');
  }
}

async function handleBucket(request, url, bucket, ctx, requestId) {
  const params = url.searchParams;

  if (request.method === 'GET' && params.has('location')) {
    await authenticate(request, ctx);
    assertOnly(params, new Set(['location']));
    return xmlResponse(locationXml(ctx.config.region), 200, { 'x-amz-request-id': requestId });
  }

  if (request.method === 'POST' && params.has('delete')) {
    assertOnly(params, new Set(['delete']));
    const body = await readAndVerify(request, ctx);
    const keys = parseDeleteKeys(new TextDecoder().decode(body));
    if (keys.length === 0) throw errors.malformedXML('DeleteObjects requires at least one <Key>.');
    if (keys.length > 1000) throw errors.malformedXML('DeleteObjects accepts at most 1000 keys.');
    const results = await ctx.backend.remove(bucket, keys);
    return xmlResponse(deleteResultXml(results), 200, { 'x-amz-request-id': requestId });
  }

  assertOnly(params, BUCKET_QUERY);
  await authenticate(request, ctx);

  switch (request.method) {
    case 'GET':
      return await listObjects(url, bucket, ctx, requestId);
    case 'PUT':
      await ctx.backend.createBucket(bucket);
      return empty(200, { 'x-amz-request-id': requestId, location: `/${bucket}` });
    case 'HEAD': {
      const exists = await ctx.backend.statBucket(bucket);
      return empty(exists ? 200 : 404, { 'x-amz-request-id': requestId });
    }
    case 'DELETE':
      await ctx.backend.removeBucket(bucket);
      return empty(204, { 'x-amz-request-id': requestId });
    default:
      throw errors.methodNotAllowed(request.method, 'BUCKET');
  }
}

async function handleObject(request, url, bucket, key, ctx, requestId) {
  const params = url.searchParams;
  assertOnly(params, OBJECT_QUERY);

  if (request.headers.has('x-amz-copy-source')) {
    throw errors.notImplemented('CopyObject is not implemented.');
  }

  switch (request.method) {
    case 'GET':
    case 'HEAD': {
      await authenticate(request, ctx);
      if (request.method === 'HEAD') {
        const meta = await ctx.backend.stat(bucket, key);
        if (!meta) throw errors.noSuchKey(key);
        return redirectOrHead('HEAD', meta, requestId);
      }
      const item = await ctx.backend.read(bucket, key);
      if (!item) throw errors.noSuchKey(key);
      if (ctx.config.downloadMode !== 'proxy') {
        return redirectOrHead('GET', item, requestId);
      }
      return await proxyDownload(request, item, requestId);
    }
    case 'PUT': {
      const body = await readAndVerify(request, ctx);
      const result = await ctx.backend.write(bucket, key, body);
      return empty(200, { 'x-amz-request-id': requestId, etag: `"${result.etag}"` });
    }
    case 'DELETE': {
      await authenticate(request, ctx);
      await ctx.backend.remove(bucket, [key]);
      return empty(204, { 'x-amz-request-id': requestId });
    }
    default:
      throw errors.methodNotAllowed(request.method, 'OBJECT');
  }
}

async function listObjects(url, bucket, ctx, requestId) {
  const params = url.searchParams;
  const listType = params.get('list-type');
  if (listType && listType !== '2') {
    throw errors.notImplemented(`list-type=${listType} is not supported.`);
  }
  const v2 = listType === '2';
  const prefix = params.get('prefix') ?? '';
  const delimiter = params.get('delimiter') ?? '';
  const requested = Number.parseInt(params.get('max-keys') ?? '1000', 10);
  const maxKeys = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 1000;
  const token = v2 ? params.get('continuation-token') : params.get('marker');

  const page = await ctx.backend.list({ bucket, prefix, delimiter, maxKeys, token });

  return xmlResponse(
    listObjectsXml({
      name: bucket,
      prefix,
      delimiter,
      maxKeys,
      truncated: page.truncated,
      nextToken: page.nextToken,
      marker: page.nextToken,
      contents: page.contents,
      commonPrefixes: page.commonPrefixes,
      v2,
    }),
    200,
    { 'x-amz-request-id': requestId },
  );
}

/** 校验签名 + 读请求体。顺序很重要：先把原始字节读出来，才能验证 STREAMING 的签名。 */
async function readAndVerify(request, ctx) {
  const raw = await readRawBody(request, ctx.config);
  const auth = await verifyRequest(request, ctx.config, { rawBody: raw });
  await verifyPayloadHash(raw, auth.payloadHash);

  const body = isAwsChunked(auth.payloadHash) ? safeDecodeChunked(raw) : raw;
  if (body.length > ctx.config.maxUploadBytes) {
    throw errors.entityTooLarge(ctx.config.maxUploadBytes);
  }
  return body;
}

async function authenticate(request, ctx) {
  const raw = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array(0) : undefined;
  return verifyRequest(request, ctx.config, { rawBody: raw });
}

async function readRawBody(request, config) {
  const declared = Number(
    request.headers.get('x-amz-decoded-content-length') ?? request.headers.get('content-length') ?? 0,
  );
  if (Number.isFinite(declared) && declared > config.maxUploadBytes) {
    throw errors.entityTooLarge(config.maxUploadBytes);
  }
  // aws-chunked 有分块头开销，留 1 KB/块 + 1 MB 余量。
  const ceiling = config.maxUploadBytes + Math.ceil(config.maxUploadBytes / 1024) + 1024 * 1024;
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.length > ceiling) throw errors.entityTooLarge(config.maxUploadBytes);
  return raw;
}

function safeDecodeChunked(raw) {
  try {
    return decodeAwsChunked(raw);
  } catch (error) {
    throw errors.invalidArgument(error.message, 'x-amz-content-sha256', 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD');
  }
}

function redirectOrHead(method, item, requestId) {
  const headers = {
    'x-amz-request-id': requestId,
    etag: item.etag ? `"${item.etag}"` : undefined,
    'last-modified': new Date(item.mtime).toUTCString(),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  if (method === 'HEAD') {
    return empty(200, { ...headers, 'content-length': String(item.size) });
  }
  return new Response(null, { status: 302, headers: { ...headers, location: item.url } });
}

/** 兜底：dlink 可能因为 UA 防盗链拒绝边缘节点，直接把字节流转回来。 */
async function proxyDownload(request, item, requestId) {
  const headers = {};
  const range = request.headers.get('range');
  if (range) headers.range = range;

  const upstream = await fetch(item.url, { headers: { ...headers, 'user-agent': 'pan.baidu.com' } });
  if (!upstream.ok && upstream.status !== 206) {
    throw errors.internal(`dlink returned HTTP ${upstream.status}.`);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'content-length': upstream.headers.get('content-length') ?? String(item.size),
      'content-range': upstream.headers.get('content-range') ?? '',
      'accept-ranges': 'bytes',
      'x-amz-request-id': requestId,
      etag: item.etag ? `"${item.etag}"` : undefined,
    },
  });
}

function assertOnly(params, allowed) {
  for (const key of params.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-amz-') || lower === 'x-id') continue;
    if (!allowed.has(key)) {
      throw errors.notImplemented(`Query parameter '${key}' is not supported.`);
    }
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw errors.invalidArgument('Invalid percent-encoding in the request path.', 'path', value);
  }
}

function empty(status, headers = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) clean[key] = value;
  }
  return new Response(null, { status, headers: clean });
}

function errorResponse(error, requestId, isHead) {
  const mapped = mapError(error);
  const headers = {
    'x-amz-request-id': requestId,
    'content-type': 'application/xml; charset=utf-8',
  };
  if (mapped.details?.RetryAfter) headers['retry-after'] = String(mapped.details.RetryAfter);
  if (isHead) return new Response(null, { status: mapped.status, headers });
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${errorXml(mapped, requestId)}`, {
    status: mapped.status,
    headers,
  });
}

function mapError(error) {
  if (error instanceof S3Error) return error;
  if (error instanceof PanError) {
    // token 过期但没来得及续期：返回 503 让客户端重试，下一次会自动刷新。
    if ([-6, 111, 31045, 20017].includes(error.code)) return errors.needsAuth();
    if ([-10].includes(error.code)) {
      return new S3Error('InsufficientStorage', 'Baidu Pan quota is full.', 507);
    }
    if ([31024].includes(error.code)) return errors.accessDenied('No upload permission for this folder.');
    return errors.internal(`Baidu Pan error ${error.code}.`);
  }
  return toS3Error(error);
}

function randomId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out.toUpperCase();
}
