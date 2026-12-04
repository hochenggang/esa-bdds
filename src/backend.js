/**
 * S3 协议层看到的"后端文件接口"。
 *
 * 这一层是唯一跟百度网盘打交道的地方：协议层只认
 * stat / read / write / remove / list 这五个动作，
 * 想换成别的后端（OSS、WebDAV）只要再实现一遍这个对象。
 */

import { errors } from './errors.js';
import { md5Hex, chunkMd5s } from './md5.js';
import { baseName, joinPath, parentPath } from './paths.js';
import { PanError, UPLOAD_CHUNK_SIZE } from './pan.js';

const MAX_KNOWN_DIRS = 500;

/** isolate 级缓存：省掉每个 PUT 都去建目录的子请求。 */
const knownDirs = new Set();

function rememberDir(path) {
  if (knownDirs.size >= MAX_KNOWN_DIRS) knownDirs.clear();
  knownDirs.add(path);
}

/** 目录可能在网盘 App 里被手工删掉，缓存必须能整体失效，否则会永远 503。 */
function forgetDirs(prefix) {
  for (const path of [...knownDirs]) {
    if (path.startsWith(prefix)) knownDirs.delete(path);
  }
}

/** 测试用：清空 isolate 级目录缓存。 */
export function resetDirCache() {
  knownDirs.clear();
}

export function createBackend({ config, client, tokens }) {
  const root = config.appRoot;

  function assertBucket(bucket) {
    if (!config.buckets.includes(bucket)) throw errors.noSuchBucket(bucket);
  }

  function bucketPath(bucket) {
    assertBucket(bucket);
    return `${root}/${bucket}`;
  }

  function objectPath(bucket, key) {
    return `${bucketPath(bucket)}/${key}`;
  }

  async function ensureParents(bucket, key) {
    const segments = key.split('/');
    segments.pop();
    if (!segments.length) return;
    let current = bucketPath(bucket);
    for (const segment of segments) {
      current += `/${segment}`;
      if (knownDirs.has(current)) continue;
      await client.mkdir(current);
      rememberDir(current);
    }
  }

  return {
    async statBucket(bucket) {
      assertBucket(bucket);
      return (await client.meta({ path: bucketPath(bucket) })) !== null;
    },

    async createBucket(bucket) {
      assertBucket(bucket);
      await client.mkdir(bucketPath(bucket));
    },

    async removeBucket(bucket) {
      // 桶是虚拟概念：删桶不动数据，避免误伤备份。
      assertBucket(bucket);
    },

    async stat(bucket, key) {
      const item = await client.meta({ path: objectPath(bucket, key) });
      if (!item || item.isdir) return null;
      return {
        size: Number(item.size) || 0,
        etag: String(item.md5 || ''),
        mtime: secondsToMillis(item.server_mtime ?? item.mtime),
      };
    },

    /** 返回带 access_token 的直链，交给 302。 */
    async read(bucket, key) {
      const item = await client.meta({ path: objectPath(bucket, key), withDlink: true });
      if (!item || item.isdir || !item.dlink) return null;
      const token = (await tokens.ensure()).access_token;
      const separator = item.dlink.includes('?') ? '&' : '?';
      return {
        url: `${item.dlink}${separator}access_token=${encodeURIComponent(token)}`,
        size: Number(item.size) || 0,
        etag: String(item.md5 || ''),
        mtime: secondsToMillis(item.server_mtime ?? item.mtime),
      };
    },

    async write(bucket, key, bytes) {
      const path = objectPath(bucket, key);
      await ensureParents(bucket, key);

      const etag = md5Hex(bytes);
      try {
        // 单步上传：precreate 只用来拿 uploadid，真正落盘靠一次 multipart POST。
        const precreate = await client.precreate({
          path,
          size: bytes.length,
          blockList: chunkMd5s(bytes, UPLOAD_CHUNK_SIZE),
          contentMd5: etag,
        });
        const host = config.uploadHost || (await client.locateUpload({ path, uploadid: precreate.uploadid }));
        const result = await client.uploadFile({ host, path, bytes, filename: baseName(key) });
        return { etag: String(result.md5 || etag), size: Number(result.size) || bytes.length };
      } catch (error) {
        // 父目录不存在：预上传会先失败。清掉目录缓存，让客户端重试时重建（下一次热路径只剩 3 个子请求）。
        if (error instanceof PanError && [-9, 31066].includes(error.code)) {
          forgetDirs(`${bucketPath(bucket)}/`);
          await ensureParents(bucket, key);
          throw errors.slowDown('Parent folder was just created. Retry this upload.');
        }
        throw error;
      }
    },

    async remove(bucket, keys) {
      const paths = keys.map((key) => objectPath(bucket, key));
      if (!paths.length) return [];
      const data = await client.remove(paths);
      const info = Array.isArray(data.info) ? data.info : [];
      return keys.map((key, index) => {
        const result = info[index];
        if (!result || typeof result.errno !== 'number' || result.errno === 0) return { key, ok: true };
        if ([-9, 31066, 31190].includes(result.errno)) return { key, ok: true }; // 不存在也算删成功
        return { key, ok: false, code: 'InternalError', message: String(result.errmsg ?? `errno ${result.errno}`) };
      });
    },

    async list({ bucket, prefix = '', delimiter = '', maxKeys = 1000, token }) {
      const base = bucketPath(bucket);
      return delimiter
        ? shallowList({ base, prefix, delimiter, maxKeys, token, client })
        : recursiveList({ base, prefix, maxKeys, token, client });
    },
  };
}

async function shallowList({ base, prefix, delimiter, maxKeys, token, client }) {
  const start = Number.parseInt(token ?? '0', 10) || 0;
  const dir = dirForPrefix(base, prefix);
  const dirRel = dir === base ? '' : dir.slice(base.length + 1);

  const data = await client.list({ dir, start, limit: 1000 });
  const items = Array.isArray(data.list) ? data.list : [];

  const contents = [];
  const commonPrefixes = [];
  let truncated = false;
  let nextStart = start + items.length;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const name = item.server_filename ?? baseName(item.path ?? '');
    if (!name) continue;
    const key = dirRel ? `${dirRel}/${name}` : name;
    const total = contents.length + commonPrefixes.length;

    if (item.isdir) {
      const commonPrefix = `${key}/`;
      if (!commonPrefix.startsWith(prefix)) continue;
      if (total >= maxKeys) {
        truncated = true;
        nextStart = start + index;
        break;
      }
      commonPrefixes.push(commonPrefix);
    } else {
      if (!key.startsWith(prefix)) continue;
      if (total >= maxKeys) {
        truncated = true;
        nextStart = start + index;
        break;
      }
      contents.push(toObject(key, item));
    }
  }

  if (!truncated && items.length === 1000) truncated = true;
  return { contents, commonPrefixes, truncated, nextToken: truncated ? String(nextStart) : undefined };
}

async function recursiveList({ base, prefix, maxKeys, token, client }) {
  const start = Number.parseInt(token ?? '0', 10) || 0;
  const data = await client.listAll({ path: base, start, limit: 1000 });
  const items = Array.isArray(data.list) ? data.list : [];

  const contents = [];
  let truncated = false;
  let nextStart = start + items.length;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.isdir) continue;
    const key = String(item.path ?? '').slice(base.length + 1);
    if (!key || !key.startsWith(prefix)) continue;
    if (contents.length >= maxKeys) {
      truncated = true;
      nextStart = start + index;
      break;
    }
    contents.push(toObject(key, item));
  }

  const hasMore = Boolean(data.has_more) || items.length === 1000;
  if (!truncated && hasMore) truncated = true;
  if (truncated && data.cursor !== undefined && contents.length && nextStart === start + items.length) {
    nextStart = Number(data.cursor) || nextStart;
  }

  return { contents, commonPrefixes: [], truncated, nextToken: truncated ? String(nextStart) : undefined };
}

function dirForPrefix(base, prefix) {
  if (!prefix) return base;
  if (prefix.endsWith('/')) return joinPath(base, prefix);
  return prefix.includes('/') ? joinPath(base, parentPath(prefix)) : base;
}

function toObject(key, item) {
  return {
    key,
    size: Number(item.size) || 0,
    etag: String(item.md5 || ''),
    lastModified: secondsToMillis(item.server_mtime ?? item.mtime),
  };
}

function secondsToMillis(value) {
  const seconds = Number(value) || 0;
  return seconds > 0 ? seconds * 1000 : Date.now();
}
