/**
 * 配置全部来自 ESA 边缘函数的环境变量。
 *
 * 命名刻意保持简短：ESA 控制台里逐个手填，太长容易出错。
 */

const DEFAULTS = {
  region: 'esa',
  appName: 's3-bdds',
  /** 根目录默认放在应用目录下的一层，和别的工具隔开。 */
  rootName: 's3-bdds',
  scope: 'basic,netdisk',
  /** KV 名字保持 abdds_*：线上已经按这个建了空间、存了 token，改名等于要重新授权。 */
  kvNamespace: 'abdds_kv',
  tokenKey: 'abdds-token',
  refreshAheadSeconds: 600,
  /**
   * 单步上传要整包读进内存；ESA 对请求体的硬上限是 4 MiB
   * （实测 4194304 字节通过、4194305 字节直接 599 resource constraints），
   * 所以默认值就是平台上限，别调大。
   */
  maxUploadBytes: 4 * 1024 * 1024,
  subrequestBudget: 4,
  downloadMode: 'auto',
  /** 百度支持 redirect_uri=oob：授权页直接显示 code，人工复制回来。 */
  redirectUri: 'oob',
  presignMaxExpires: 604800,
  /** 浏览器直连（预签名 URL、网页上传）要跨域；`*` 表示不限来源。 */
  corsOrigin: '*',
  /**
   * 保活阈值：`/-/status` 被 cron 定时打时，剩余寿命低于这个天数就顺手刷新。
   * 7 天足够吸收"每 4 小时一次"的抖动，也不会频繁轮换 refresh_token。
   */
  keepaliveDays: 7,
};

const ALIASES = {
  accessKeyId: ['S3_AK', 'S3_ACCESS_KEY_ID'],
  secretAccessKey: ['S3_SK', 'S3_SECRET_ACCESS_KEY'],
  region: ['S3_REGION'],
  appName: ['PAN_APP_NAME', 'PAN_APP'],
  appRoot: ['PAN_APP_ROOT'],
  clientId: ['PAN_CLIENT_ID'],
  clientSecret: ['PAN_CLIENT_SECRET'],
  redirectUri: ['PAN_REDIRECT_URI'],
  kvNamespace: ['KV_NAMESPACE', 'ESA_KV_NAMESPACE'],
  maxUploadBytes: ['MAX_UPLOAD_BYTES'],
  uploadHost: ['UPLOAD_HOST'],
  downloadMode: ['DOWNLOAD_MODE'],
  subrequestBudget: ['SUBREQUEST_BUDGET'],
  corsOrigin: ['CORS_ORIGIN', 'CORS_ALLOW_ORIGIN'],
  keepaliveDays: ['KEEPALIVE_DAYS'],
  quiet: ['QUIET'],
};

function pick(env, key, fallback) {
  for (const name of ALIASES[key] ?? []) {
    const value = env[name];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return fallback;
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** `off` / `none` / `disabled` 等于关掉跨域；其余原样当来源用（默认 `*`）。 */
function toCorsOrigin(value) {
  const text = String(value ?? '').trim();
  return /^(off|none|disabled|0)$/i.test(text) ? '' : text;
}

export function loadConfig(env = {}) {
  const appName = pick(env, 'appName', DEFAULTS.appName);

  return {
    accessKeyId: pick(env, 'accessKeyId', ''),
    secretAccessKey: pick(env, 'secretAccessKey', ''),
    region: pick(env, 'region', DEFAULTS.region),

    appName,
    appRoot: resolveAppRoot(pick(env, 'appRoot', ''), appName),
    clientId: pick(env, 'clientId', ''),
    clientSecret: pick(env, 'clientSecret', ''),
    redirectUri: pick(env, 'redirectUri', DEFAULTS.redirectUri),
    scope: DEFAULTS.scope,

    kvNamespace: pick(env, 'kvNamespace', DEFAULTS.kvNamespace),
    tokenKey: DEFAULTS.tokenKey,
    refreshAheadSeconds: toInt(pick(env, 'refreshAheadSeconds'), DEFAULTS.refreshAheadSeconds),

    maxUploadBytes: toInt(pick(env, 'maxUploadBytes'), DEFAULTS.maxUploadBytes),
    subrequestBudget: toInt(pick(env, 'subrequestBudget'), DEFAULTS.subrequestBudget),
    uploadHost: pick(env, 'uploadHost', ''),
    downloadMode: pick(env, 'downloadMode', DEFAULTS.downloadMode),
    presignMaxExpires: DEFAULTS.presignMaxExpires,
    corsOrigin: toCorsOrigin(pick(env, 'corsOrigin', DEFAULTS.corsOrigin)),
    keepaliveSeconds: toInt(pick(env, 'keepaliveDays'), DEFAULTS.keepaliveDays) * 86400,
    quiet: pick(env, 'quiet', '') === '1',
  };
}

/**
 * 根目录只能在 `/apps/{PAN_APP_NAME}` 之内——应用被授予的就是这一层。
 *
 * - 不配：`/apps/{appName}/s3-bdds`
 * - 配相对名（`demo`）：`/apps/{appName}/demo`
 * - 配绝对路径：原样使用，但必须落在 `/apps/{appName}` 里，否则直接报配置错误
 */
function resolveAppRoot(value, appName) {
  const base = `/apps/${appName}`;
  const raw = String(value ?? '').trim();

  if (!raw) return `${base}/${DEFAULTS.rootName}`;

  const resolved = normalizePath(raw.startsWith('/') ? raw : `${base}/${raw}`);
  if (!resolved || (resolved !== base && !resolved.startsWith(`${base}/`))) {
    throw new Error(
      `PAN_APP_ROOT 只能设在 ${base} 之内（收到 ${raw}）：应用只有 ${base}/* 的读写权限。`,
    );
  }
  return resolved;
}

/**
 * 规范化成绝对路径。`..` 一律拒绝而不是"解析掉"——
 * `/apps/x/../y` 拼出来前缀仍然像在应用内，放过去等于越权。
 */
function normalizePath(value) {
  const parts = [];
  for (const part of String(value).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.length ? `/${parts.join('/')}` : '/';
}

/** 缺什么一次性列出来，别让用户在 500 里猜。 */
export function missingConfig(config) {
  const required = {
    S3_AK: config.accessKeyId,
    S3_SK: config.secretAccessKey,
    PAN_CLIENT_ID: config.clientId,
    PAN_CLIENT_SECRET: config.clientSecret,
  };
  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
}
