/**
 * 配置全部来自 ESA 边缘函数的环境变量。
 *
 * 命名刻意保持简短：ESA 控制台里逐个手填，太长容易出错。
 */

const DEFAULTS = {
  region: 'esa',
  appName: 'abdds',
  scope: 'basic,netdisk',
  kvNamespace: 'abdds_kv',
  tokenKey: 'abdds-token',
  refreshAheadSeconds: 600,
  /** 单步上传要整包读进内存，还要算一次 MD5；16 MB 给 CPU 与内存留了余量。 */
  maxUploadBytes: 16 * 1024 * 1024,
  subrequestBudget: 4,
  downloadMode: 'auto',
  /** 百度支持 redirect_uri=oob：授权页直接显示 code，人工复制回来。 */
  redirectUri: 'oob',
  presignMaxExpires: 604800,
  /** 自检/探测页默认关闭：它们能读元信息、甚至直接把文件下载下来。 */
  debugMode: false,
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
  adminToken: ['ADMIN_TOKEN'],
  maxUploadBytes: ['MAX_UPLOAD_BYTES'],
  uploadHost: ['UPLOAD_HOST'],
  downloadMode: ['DOWNLOAD_MODE'],
  subrequestBudget: ['SUBREQUEST_BUDGET'],
  buckets: ['BUCKETS'],
  debugMode: ['DEBUG_MODE', 'DEBUG'],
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

/** 认 1/true/on/yes/enabled，其余一律当关闭 —— 安全开关宁可少开。 */
function toBool(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return /^(1|true|on|yes|enabled)$/i.test(String(value).trim());
}

export function loadConfig(env = {}) {
  const appName = pick(env, 'appName', DEFAULTS.appName);
  const buckets = pick(env, 'buckets', appName)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return {
    accessKeyId: pick(env, 'accessKeyId', ''),
    secretAccessKey: pick(env, 'secretAccessKey', ''),
    region: pick(env, 'region', DEFAULTS.region),
    buckets,

    appName,
    appRoot: trimSlash(pick(env, 'appRoot', `/apps/${appName}`)),
    clientId: pick(env, 'clientId', ''),
    clientSecret: pick(env, 'clientSecret', ''),
    redirectUri: pick(env, 'redirectUri', DEFAULTS.redirectUri),
    scope: DEFAULTS.scope,

    kvNamespace: pick(env, 'kvNamespace', DEFAULTS.kvNamespace),
    tokenKey: DEFAULTS.tokenKey,
    refreshAheadSeconds: toInt(pick(env, 'refreshAheadSeconds'), DEFAULTS.refreshAheadSeconds),

    adminToken: pick(env, 'adminToken', ''),
    maxUploadBytes: toInt(pick(env, 'maxUploadBytes'), DEFAULTS.maxUploadBytes),
    subrequestBudget: toInt(pick(env, 'subrequestBudget'), DEFAULTS.subrequestBudget),
    uploadHost: pick(env, 'uploadHost', ''),
    downloadMode: pick(env, 'downloadMode', DEFAULTS.downloadMode),
    presignMaxExpires: DEFAULTS.presignMaxExpires,
    debugMode: toBool(pick(env, 'debugMode', ''), DEFAULTS.debugMode),
    quiet: pick(env, 'quiet', '') === '1',
  };
}

function trimSlash(value) {
  const stripped = value.replace(/\/+$/, '');
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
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
