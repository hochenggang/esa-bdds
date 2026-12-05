/**
 * S3 协议层看到的"后端文件接口"。
 *
 * 这一层是唯一跟百度网盘打交道的地方：协议层只认
 * stat / read / write / remove / list 这五个动作，
 * 想换成别的后端（OSS、WebDAV）只要再实现一遍这个对象。
 */

import { errors } from './errors.js';
import { chunkMd5s } from './md5.js';
import { baseName, joinPath, parentPath } from './paths.js';
import { isNotFoundCode, PanError, UPLOAD_CHUNK_SIZE } from './pan.js';

const MAX_KNOWN_DIRS = 500;
const DOWNLOAD_ENDPOINT = 'https://pan.baidu.com/rest/2.0/xpan/file';
const APP_ID = '250528';

/**
 * 桶名只做"能安全拼进路径"的校验，别的什么都不限：
 * 桶就是 appRoot 下的一个目录，建桶 = mkdir，也不需要预先声明。
 */
const BUCKET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/**
 * 一个对象可能的下载地址，按优先级排列；第一个就是 read() 用的。
 *
 * 只有两条路：
 * - `dlink`：网盘直链，自带签名，但**要拼 access_token**，且强校验 UA；
 * - xpan 源接口 `file?method=download`：带 token 请求，正常会 302 到真正的文件地址。
 *
 * `s3_handle` 不参与：它指向 bcs 内网域名，边缘侧连不通，只会拖到超时。
 */
export function downloadVariants(item, token) {
  const variants = [];
  if (item.dlink) {
    const separator = item.dlink.includes('?') ? '&' : '?';
    variants.push({
      via: 'dlink',
      url: `${item.dlink}${separator}access_token=${encodeURIComponent(token)}`,
    });
  }
  variants.push({ via: 'xpan', url: xpanDownloadUrl(item, token) });
  return variants;
}

function xpanDownloadUrl(item, token) {
  const query = new URLSearchParams({
    method: 'download',
    access_token: token,
    app_id: APP_ID,
    user_id: String(item.user_id ?? ''),
    path: String(item.path ?? ''),
    check_blue: '1',
    esl: '1',
  });
  return `${DOWNLOAD_ENDPOINT}?${query}`;
}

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

  function bucketPath(bucket) {
    if (!BUCKET_NAME.test(String(bucket ?? ''))) throw errors.invalidBucketName(bucket);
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
    /** 桶 = appRoot 下的目录：直接列一层目录名，时间取网盘自己的 server_ctime。 */
    async listBuckets() {
      try {
        const data = await client.list({ dir: root, start: 0, limit: 1000 });
        const items = Array.isArray(data.list) ? data.list : [];
        return items
          .filter((item) => item.isdir)
          .map((item) => ({
            name: item.server_filename ?? baseName(item.path ?? ''),
            createdAt: toSeconds(item.server_ctime ?? item.ctime ?? item.server_mtime ?? item.mtime),
          }))
          .filter((bucket) => bucket.name)
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (error) {
        // appRoot 还没建过（新账号）：就是"一个桶都没有"，不是错误。
        if (error instanceof PanError && (isNotFoundCode(error.code) || error.code === 400)) return [];
        throw error;
      }
    },

    /**
     * 桶是目录：查桶就一次 meta。没建过 → 404，正好是 S3 的语义；
     * 建过的空桶也能 HEAD 到 200。
     */
    async statBucket(bucket) {
      return Boolean(await client.meta({ path: bucketPath(bucket) }));
    },

    async createBucket(bucket) {
      const path = bucketPath(bucket);
      try {
        // 常见情况：父目录在，一次 mkdir 就够；桶已存在时上游回 102，client 直接吞掉。
        await client.mkdir(path);
      } catch (error) {
        if (!(error instanceof PanError && isNotFoundCode(error.code))) throw error;
        // 父目录不存在：按"应用目录 → 根目录 → 桶"补建。`/apps` 一定存在（那是授权根），
        // 所以最坏也只多 3 跳：失败 1 + 补建 3 = 4，正好卡在子请求上限。
        for (const level of new Set([`/apps/${config.appName}`, root, path])) {
          await client.mkdir(level);
        }
      }
    },

    async removeBucket(bucket) {
      // 只校验名字：删桶不动数据，避免一次误操作把备份清空。
      bucketPath(bucket);
    },

    async stat(bucket, key) {
      const item = await client.meta({ path: objectPath(bucket, key) });
      if (!item || item.isdir) return null;
      return {
        size: Number(item.size) || 0,
        mtime: secondsToMillis(item.server_mtime ?? item.mtime),
      };
    },

    /**
     * 返回下载地址，交给 302。
     * 优先级：dlink（要拼 access_token）→ xpan 源接口。
     */
    async read(bucket, key) {
      const item = await client.meta({ path: objectPath(bucket, key), withDlink: true });
      if (!item || item.isdir) return null;
      const token = (await tokens.ensure()).access_token;
      return {
        ...downloadVariants(item, token)[0],
        size: Number(item.size) || 0,
        mtime: secondsToMillis(item.server_mtime ?? item.mtime),
      };
    },

    async write(bucket, key, bytes) {
      const path = objectPath(bucket, key);
      await ensureParents(bucket, key);

      try {
        // uploadid 唯一的用处是喂给 locateupload 换上传域名。
        // 配死 UPLOAD_HOST 时整段跳过：不调 precreate，也就一个 MD5 都不用算。
        const host =
          config.uploadHost ||
          (await client.locateUpload({
            path,
            uploadid: (
              await client.precreate({
                path,
                size: bytes.length,
                blockList: chunkMd5s(bytes, UPLOAD_CHUNK_SIZE),
              })
            ).uploadid,
          }));
        const result = await client.uploadFile({ host, path, bytes, filename: baseName(key) });
        return { size: Number(result.size) || bytes.length };
      } catch (error) {
        // 父目录不存在：预上传会先失败。清掉目录缓存，让客户端重试时重建（下一次热路径只剩 3 个子请求）。
        if (error instanceof PanError && isNotFoundCode(error.code)) {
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
        if (isNotFoundCode(result.errno)) return { key, ok: true }; // 不存在也算删成功
        return { key, ok: false, code: 'InternalError', message: String(result.errmsg ?? `errno ${result.errno}`) };
      });
    },

    async list({ bucket, prefix = '', delimiter = '', maxKeys = 1000, token }) {
      const base = bucketPath(bucket);
      try {
        return delimiter
          ? await shallowList({ base, prefix, delimiter, maxKeys, token, client })
          : await recursiveList({ base, prefix, maxKeys, token, client });
      } catch (error) {
        // 目录不存在：百度对 list 不回 JSON，直接给 HTTP 400；也有场景回 -9。
        // 都按 S3 语义报 NoSuchBucket，而不是 500。
        if (error instanceof PanError && (isNotFoundCode(error.code) || error.code === 400)) {
          throw errors.noSuchBucket(bucket);
        }
        throw error;
      }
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
    lastModified: secondsToMillis(item.server_mtime ?? item.mtime),
  };
}

/** 网盘给的是 Unix 秒；缺失或 0 就是真的不知道，不要编一个时间出来。 */
function toSeconds(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function secondsToMillis(value) {
  const seconds = Number(value) || 0;
  return seconds > 0 ? seconds * 1000 : Date.now();
}
