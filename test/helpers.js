/** 测试替身：SigV4 签名（官方 SDK）、KV、百度网盘假服务。 */

import { createHash, createHmac } from 'node:crypto';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';

/**
 * @smithy/signature-v4 要求传入的 Hash 构造器同时具备 HMAC 能力：
 * `new Sha256(secret)` 就是一次 HMAC 的初始状态。用 Node crypto 实现这层皮。
 */
class NodeSha256 {
  constructor(secret) {
    this.secret = secret ? Buffer.from(secret) : null;
    this.hash = this.secret ? null : createHash('sha256');
    this.chunks = [];
  }

  update(data) {
    if (this.secret) this.chunks.push(Buffer.from(data));
    else this.hash.update(Buffer.from(data));
  }

  async digest() {
    if (this.secret) {
      return new Uint8Array(createHmac('sha256', this.secret).update(Buffer.concat(this.chunks)).digest());
    }
    return new Uint8Array(this.hash.digest());
  }
}

export const HOST = 'gw.example.com';
export const ACCESS_KEY = 'testak';
export const SECRET_KEY = 'testsk';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function md5Hex(data) {
  return createHash('md5').update(data).digest('hex');
}

export function baseEnv(overrides = {}) {
  return {
    S3_AK: ACCESS_KEY,
    S3_SK: SECRET_KEY,
    S3_REGION: 'esa',
    PAN_APP_NAME: 'abdds',
    PAN_CLIENT_ID: 'client-id',
    PAN_CLIENT_SECRET: 'client-secret',
    PAN_REDIRECT_URI: 'oob',
    KV_NAMESPACE: 'test-kv',
    BUCKETS: 'backup',
    MAX_UPLOAD_BYTES: String(8 * 1024 * 1024),
    ...overrides,
  };
}

export function baseConfig(overrides = {}) {
  return {
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    region: 'esa',
    presignMaxExpires: 604800,
    ...overrides,
  };
}

function signer() {
  return new SignatureV4({
    service: 's3',
    region: 'esa',
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    sha256: NodeSha256,
    // 与真实 S3 客户端一致：路径只编码一次，签名时不再二次转义。
    uriEscapePath: false,
  });
}

export async function signRequest({
  method = 'GET',
  path = '/',
  query = {},
  body,
  headers = {},
  presign = false,
  expiresIn = 900,
}) {
  const payload = body instanceof Uint8Array ? body : body ? new TextEncoder().encode(body) : new Uint8Array(0);
  const request = new HttpRequest({
    protocol: 'https:',
    hostname: HOST,
    method,
    path,
    query,
    headers: {
      host: HOST,
      'x-amz-content-sha256': sha256Hex(payload),
      ...headers,
    },
    body: payload.length ? payload : undefined,
  });

  if (presign) {
    const signed = await signer().presign(request, { expiresIn });
    const url = new URL(`https://${HOST}${path}`);
    for (const [key, value] of Object.entries(signed.query ?? {})) {
      url.searchParams.set(key, String(value));
    }
    return new Request(url.toString(), { method });
  }

  const signed = await signer().sign(request);
  const url = new URL(`https://${HOST}${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));

  const init = { method, headers: signed.headers };
  if (payload.length) init.body = payload;
  return new Request(url.toString(), init);
}

export class FakeKv {
  static store = new Map();

  constructor(options = {}) {
    this.namespace = options.namespace;
  }

  async get(key, options = {}) {
    const raw = FakeKv.store.get(key);
    if (raw === undefined) return undefined;
    return options.type === 'json' ? JSON.parse(raw) : raw;
  }

  async put(key, value) {
    FakeKv.store.set(key, String(value));
    return true;
  }

  async delete(key) {
    FakeKv.store.delete(key);
    return true;
  }
}

export function installKv() {
  FakeKv.store = new Map();
  globalThis.EdgeKV = FakeKv;
  return FakeKv;
}

export function seedToken(expiresIn = 3600) {
  FakeKv.store.set(
    'abdds-token',
    JSON.stringify({
      access_token: 'at-old',
      refresh_token: 'rt-old',
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
      scope: 'basic,netdisk',
    }),
  );
}

/** 假目录的创建时间，固定值方便断言：2025-01-01T00:00:00.000Z。 */
export const DIR_CTIME = 1735689600;

/** 一个够用的百度网盘假服务：内存目录树 + token 端点。 */
export function createPanServer() {
  const root = '/apps/abdds/s3-bdds';
  const state = {
    dirs: new Set([root, `${root}/backup`]),
    files: new Map(), // path -> { size, md5, mtime }
    uploads: new Map(),
    deleted: [],
    calls: [],
    refreshCount: 0,
    omitDirCtime: false,
  };

  async function readParams(url, init) {
    const params = Object.fromEntries(new URL(url).searchParams);
    const contentType = String(init?.headers?.['content-type'] ?? init?.headers?.['Content-Type'] ?? '');
    if (init?.body && contentType.includes('application/x-www-form-urlencoded')) {
      for (const [key, value] of new URLSearchParams(init.body)) params[key] = value;
    }
    if (init?.body && contentType.includes('multipart/form-data')) {
      params.__multipart = { boundary: contentType.split('boundary=')[1], body: init.body };
    }
    return params;
  }

  function json(payload) {
    return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  }

  function childrenOf(dir) {
    const prefix = `${dir}/`;
    const out = [];
    for (const path of state.dirs) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) {
        out.push({
          isdir: 1,
          path,
          server_filename: path.slice(prefix.length),
          server_ctime: state.omitDirCtime ? undefined : DIR_CTIME,
        });
      }
    }
    for (const [path, meta] of state.files) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) {
        out.push({ isdir: 0, path, size: meta.size, md5: meta.md5, server_mtime: meta.mtime });
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async function handler(url, init = {}) {
    const params = await readParams(url, init);
    state.calls.push({ url, method: params.method ?? 'token', params });

    if (url.includes('openapi.baidu.com/oauth/2.0/token')) {
      if (params.grant_type === 'refresh_token') {
        if (params.refresh_token !== 'rt-old') {
          return json({ error: 'invalid_grant', error_description: 'refresh token has been used' });
        }
        state.refreshCount += 1;
        return json({
          access_token: 'at-new',
          refresh_token: 'rt-new',
          expires_in: 2592000,
          scope: 'basic,netdisk',
        });
      }
      if (params.code === 'expired-code') {
        return json({ error: 'invalid_grant', error_description: 'Authorization code has been expired' });
      }
      return json({ access_token: 'at-code', refresh_token: 'rt-code', expires_in: 2592000 });
    }

    if (url.includes('/rest/2.0/xpan/nas')) {
      return json({ errno: 0, baidu_name: 'tester', netdisk_name: 'tester' });
    }

    if (url.includes('/api/quota')) {
      return json({ errno: 0, quota: { total: 1e11, used: 1e9 } });
    }

    switch (params.method) {
      case 'meta': {
        const path = params.path;
        if (state.files.has(path)) {
          const meta = state.files.get(path);
          return json({
            errno: 0,
            list: [
              {
                fs_id: 1,
                path,
                size: meta.size,
                md5: meta.md5,
                isdir: 0,
                server_mtime: meta.mtime,
                dlink: `https://d.pcs.baidu.com/file/fake${meta.size}?fid=1`,
              },
            ],
          });
        }
        if (state.dirs.has(path)) return json({ errno: 0, list: [{ fs_id: 2, path, isdir: 1 }] });
        return json({ errno: -9, errmsg: 'file not exist' });
      }

      case 'create': {
        // 线上实测：目录已存在回 errno 102，不是文档里的 -8。
        if (state.dirs.has(params.path)) return json({ errno: 102, errmsg: 'file already exists' });
        const parent = params.path.slice(0, params.path.lastIndexOf('/'));
        if (parent && !state.dirs.has(parent)) return json({ errno: -9, errmsg: 'parent not exist' });
        state.dirs.add(params.path);
        return json({ errno: 0, path: params.path, isdir: 1 });
      }

      case 'precreate': {
        const parent = params.path.slice(0, params.path.lastIndexOf('/'));
        if (!state.dirs.has(parent)) return json({ errno: -9, errmsg: 'parent not exist' });
        state.uploads.set('up-1', { path: params.path, size: Number(params.size) });
        return json({ errno: 0, uploadid: 'up-1', block_list: [0] });
      }

      case 'locateupload':
        return json({
          error_code: 0,
          host: 'c3.pcs.baidu.com',
          servers: [{ server: 'https://c3.pcs.baidu.com' }],
          expire: 60,
        });

      case 'upload': {
        const multipart = params.__multipart;
        if (!multipart) return json({ errno: -7, errmsg: 'no file' });
        const file = extractFile(multipart);
        state.files.set(params.path, {
          size: file.length,
          md5: md5Hex(file),
          mtime: Math.floor(Date.now() / 1000),
        });
        return json({ errno: 0, path: params.path, size: file.length, md5: md5Hex(file) });
      }

      case 'list': {
        const dir = params.dir;
        if (!state.dirs.has(dir)) return json({ errno: -9, errmsg: 'file not exist' });
        const items = childrenOf(dir);
        const start = Number(params.start ?? 0);
        const limit = Number(params.limit ?? 1000);
        return json({ errno: 0, list: items.slice(start, start + limit) });
      }

      case 'listall': {
        const base = params.path;
        if (!state.dirs.has(base)) return json({ errno: -9, errmsg: 'file not exist' });
        const items = [];
        for (const [path, meta] of state.files) {
          if (path.startsWith(`${base}/`)) {
            items.push({ isdir: 0, path, size: meta.size, md5: meta.md5, server_mtime: meta.mtime });
          }
        }
        items.sort((a, b) => a.path.localeCompare(b.path));
        const start = Number(params.start ?? 0);
        const limit = Number(params.limit ?? 1000);
        const page = items.slice(start, start + limit);
        return json({
          errno: 0,
          list: page,
          has_more: start + limit < items.length,
          cursor: start + limit,
        });
      }

      case 'filemanager': {
        const paths = JSON.parse(params.filelist ?? '[]');
        const info = paths.map((path) => {
          if (!state.files.delete(path)) return { errno: -9, path };
          state.deleted.push(path);
          return { errno: 0, path };
        });
        return json({ errno: 0, info });
      }

      default:
        return json({ errno: -1, errmsg: `unsupported method ${params.method}` });
    }
  }

  return { state, fetch: handler, root };
}

function extractFile(multipart) {
  const boundary = `--${multipart.boundary}`;
  const text = new TextDecoder('latin1').decode(multipart.body);
  const start = text.indexOf('\r\n\r\n') + 4;
  const end = text.lastIndexOf(`\r\n${boundary}--`);
  const slice = text.slice(start, end);
  const bytes = new Uint8Array(slice.length);
  for (let i = 0; i < slice.length; i += 1) bytes[i] = slice.charCodeAt(i) & 0xff;
  return bytes;
}
