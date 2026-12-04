/**
 * 百度网盘 REST 客户端。只包本项目用到的接口，一律带子请求预算。
 */

import { errors } from './errors.js';
import { concatBytes, utf8 } from './util.js';

const PAN_HOST = 'https://pan.baidu.com';
const PCS_HOST = 'https://d.pcs.baidu.com';
const APP_ID = '250528';
const UA = 'pan.baidu.com';
const PART_SIZE = 4 * 1024 * 1024;
const AUTH_ERRORS = new Set([111, -6, 31045, 20017]);
const ALREADY_EXISTS = new Set([-8, 31061]);
/** doc.md：`-3` / `-9` / `31066` / `31190` 表示"文件不存在"；裸 404 也是。 */
const NOT_FOUND = new Set([-3, -9, 31066, 31190, 404]);

export const UPLOAD_CHUNK_SIZE = PART_SIZE;

export function isNotFoundCode(code) {
  return NOT_FOUND.has(code);
}

export class PanError extends Error {
  constructor(code, message, body) {
    super(message);
    this.name = 'PanError';
    this.code = code;
    this.body = body;
  }
}

export function createBudget(max) {
  return { used: 0, max };
}

export class PanClient {
  #tokens;
  #config;
  #fetch;
  #budget;

  constructor({ tokens, config, fetchImpl = globalThis.fetch, budget }) {
    this.#tokens = tokens;
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#budget = budget;
  }

  get used() {
    return this.#budget.used;
  }

  /** ---- 目录 / 元信息 ---- */

  async mkdir(path) {
    try {
      return await this.#call((token) =>
        this.#json(
          `${PAN_HOST}/rest/2.0/xpan/file`,
          { method: 'create', access_token: token },
          { path, isdir: 1, rtype: 0 },
        ),
      );
    } catch (error) {
      if (error instanceof PanError && ALREADY_EXISTS.has(error.code)) return { errno: 0 };
      throw error;
    }
  }

  async meta({ path, withDlink = false }) {
    const extra = {
      dlink: withDlink ? 1 : 0,
      // dlink 只在 web=1 时返回
      web: withDlink ? 1 : 0,
    };
    try {
      return await this.metaRaw({ path, extra });
    } catch (error) {
      // 不存在 → 让 S3 层给 404，而不是 500。权限类（-7）继续抛。
      if (error instanceof PanError && NOT_FOUND.has(error.code)) return null;
      throw error;
    }
  }

  /** 原样调 `method=meta`，参数由调用方给（自检页要用它试各种组合）。 */
  async metaRaw({ path, extra = {} }) {
    const data = await this.#call((token) =>
      this.#json(`${PAN_HOST}/rest/2.0/xpan/file`, {
        method: 'meta',
        access_token: token,
        path,
        ...extra,
      }),
    );
    const item = data.list?.[0] ?? data.info ?? null;
    return item;
  }

  async list({ dir, start = 0, limit = 1000 }) {
    return this.#call((token) =>
      this.#json(`${PAN_HOST}/rest/2.0/xpan/file`, {
        method: 'list',
        access_token: token,
        dir,
        start,
        limit,
        order: 'name',
        web: 0,
      }),
    );
  }

  async listAll({ path, start = 0, limit = 1000 }) {
    return this.#call((token) =>
      this.#json(`${PAN_HOST}/rest/2.0/xpan/multimedia`, {
        method: 'listall',
        access_token: token,
        path,
        recursion: 1,
        start,
        limit,
        web: 0,
      }),
    );
  }

  async remove(paths) {
    return this.#call((token) =>
      this.#json(
        `${PAN_HOST}/rest/2.0/xpan/file`,
        { method: 'filemanager', access_token: token, opera: 'delete', async: 0 },
        { filelist: JSON.stringify(paths) },
      ),
    );
  }

  /** ---- 上传：precreate（可选）→ locateupload（可选）→ 单步 upload ---- */

  /**
   * `block_list` 必填且**不能是空数组**（实测 `[]` 直接 errno 2 参数错误），
   * 只能如实给出各 4 MB 分片的 MD5。所以不配 UPLOAD_HOST 时这块 CPU 省不掉；
   * 配了就一直走单步 upload，压根不调这个接口。
   */
  async precreate({ path, size, blockList }) {
    return this.#call((token) =>
      this.#json(
        `${PAN_HOST}/rest/2.0/xpan/file`,
        { method: 'precreate', access_token: token },
        {
          path,
          size,
          isdir: 0,
          autoinit: 1,
          rtype: 3, // 覆盖同名文件，符合 S3 PUT 语义
          block_list: JSON.stringify(blockList),
        },
      ),
    );
  }

  async locateUpload({ path, uploadid }) {
    const data = await this.#call((token) =>
      this.#json(`${PCS_HOST}/rest/2.0/pcs/file`, {
        method: 'locateupload',
        appid: APP_ID,
        access_token: token,
        path,
        uploadid,
        upload_version: '2.0',
      }),
    );
    const host = data.host || pickServer(data.servers) || pickServer(data.bak_servers);
    if (!host) throw errors.internal('locateupload did not return an upload host.');
    return host;
  }

  async uploadFile({ host, path, bytes, filename, ondup = 'overwrite' }) {
    const base = host.startsWith('http') ? host.replace(/\/+$/, '') : `https://${host}`;
    const query = new URLSearchParams({ method: 'upload', access_token: await this.#token(), path, ondup });
    const boundary = `----abdds${randomHex(12)}`;
    const body = buildMultipart(bytes, filename, boundary);

    const data = await this.#request(`${base}/rest/2.0/pcs/file?${query}`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    return this.#assertOk(data);
  }

  /** ---- 内部 ---- */

  async #token() {
    return (await this.#tokens.ensure()).access_token;
  }

  /** token 失效时刷一次再重试；其他错误直接抛。 */
  async #call(build) {
    try {
      return await build(await this.#token());
    } catch (error) {
      if (!(error instanceof PanError) || !AUTH_ERRORS.has(error.code)) throw error;
      await this.#tokens.forceRefresh();
      return build(await this.#token());
    }
  }

  #json(url, query, form) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) search.set(key, String(value));
    }
    const target = `${url}?${search}`;
    const init = { method: form ? 'POST' : 'GET' };
    if (form) {
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(form)) {
        if (value !== undefined && value !== null) body.set(key, String(value));
      }
      init.body = body;
      init.headers = { 'content-type': 'application/x-www-form-urlencoded' };
    }
    return this.#request(target, init).then((data) => this.#assertOk(data));
  }

  async #request(url, init = {}) {
    if (this.#budget.used >= this.#budget.max) {
      throw errors.slowDown();
    }
    this.#budget.used += 1;

    const response = await this.#fetch(url, {
      ...init,
      headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers ?? {}) },
    });

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    // 百度对不存在路径有时不给 JSON，直接回 HTTP 404 —— 交给调用方按"不存在"处理。
    if (!response.ok) {
      throw new PanError(response.status, `Baidu Pan returned HTTP ${response.status}.`, data);
    }
    if (!data || typeof data !== 'object') {
      throw errors.internal(`Baidu Pan returned a non-JSON response (HTTP ${response.status}).`);
    }
    return data;
  }

  #assertOk(data) {
    if (!data || typeof data !== 'object') throw new PanError(-1, 'Empty response from Baidu Pan.', data);
    const code = typeof data.errno === 'number' ? data.errno : typeof data.error_code === 'number' ? data.error_code : 0;
    if (code !== 0) {
      throw new PanError(code, data.errmsg || data.error_msg || `Baidu Pan error ${code}`, data);
    }
    return data;
  }
}

function pickServer(list) {
  if (!Array.isArray(list)) return '';
  const https = list.find((item) => String(item?.server ?? '').startsWith('https://'));
  return (https ?? list[0])?.server ?? '';
}

function buildMultipart(bytes, filename, boundary) {
  const safeName = String(filename).replace(/["\r\n\\]/g, '_');
  const head = utf8(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
  );
  const tail = utf8(`\r\n--${boundary}--\r\n`);
  return concatBytes(head, bytes, tail);
}

function randomHex(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
