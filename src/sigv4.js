/**
 * SigV4 校验（服务端方向）。
 *
 * 生态里能找到的 JS 库（aws4 / @smithy/signature-v4 / aws4fetch / sigflint）
 * 全部只负责"签名"，没有"校验"，而且都假定自己能支配请求构造。
 * 服务端校验要做的恰恰相反：从已到达的请求里还原 canonical request。
 * 所以这里的实现是必须的，只是尽量写薄；正确性由 @smithy/signature-v4
 * 在测试里当 oracle 来背书（见 test/sigv4.test.js）。
 */

import { errors } from './errors.js';
import { hex, hmacSha256, sha256Hex, timingSafeEqual, uriEncode, utf8 } from './util.js';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const SERVICE = 's3';
const TERMINATOR = 'aws4_request';
const MAX_SKEW_SECONDS = 900;

/** 查询参数名大小写不敏感（SDK 把 header hoist 到 query 时可能保留小写）。 */
function param(searchParams, name) {
  const target = name.toLowerCase();
  for (const [key, value] of searchParams) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

function hasParam(searchParams, name) {
  return param(searchParams, name) !== null;
}

/** 从原始 URL 里截路径，避免 URL 规范化改动编码。 */
function rawPath(urlString) {
  const schemeEnd = urlString.indexOf('://');
  const pathStart = urlString.indexOf('/', schemeEnd === -1 ? 0 : schemeEnd + 3);
  if (pathStart === -1) return '/';
  const queryStart = urlString.indexOf('?', pathStart);
  return queryStart === -1 ? urlString.slice(pathStart) : urlString.slice(pathStart, queryStart);
}

function canonicalQuery(url, isPresigned) {
  const pairs = [];
  for (const [key, value] of url.searchParams) {
    if (isPresigned && key.toLowerCase() === 'x-amz-signature') continue;
    pairs.push([uriEncode(key), uriEncode(value)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] === b[1]) return 0;
    return a[1] < b[1] ? -1 : 1;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function canonicalHeaders(request, signedHeaders, url, rawBody) {
  const names = signedHeaders.split(';');
  let out = '';
  for (const name of names) {
    let value = request.headers.get(name);
    if (value === null) {
      if (name === 'host') value = url.host;
      else if (name === 'content-length') value = String(rawBody.length);
      else value = '';
    }
    out += `${name}:${value.trim().replace(/\s+/g, ' ')}\n`;
  }
  return out;
}

function parseAmzDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value ?? '');
  if (!match) return null;
  const [, y, m, d, hh, mm, ss] = match;
  return Math.floor(Date.UTC(+y, +m - 1, +d, +hh, +mm, +ss) / 1000);
}

function parseCredential(value, expectedAccessKeyId, expectedRegion) {  const parts = (value ?? '').split('/');
  if (parts.length !== 5) {
    throw errors.authorizationHeaderMalformed('Credential must be <access-key>/<date>/<region>/s3/aws4_request.');
  }
  const [accessKeyId, date, region, service, terminator] = parts;
  if (service !== SERVICE || terminator !== TERMINATOR) {
    throw errors.authorizationHeaderMalformed('Credential scope must end with /s3/aws4_request.');
  }
  if (accessKeyId !== expectedAccessKeyId) {
    throw errors.invalidAccessKey();
  }
  if (region !== expectedRegion) {
    throw errors.authorizationHeaderMalformed(
      `Credential should be scoped to region '${expectedRegion}', not '${region}'.`,
    );
  }
  return { accessKeyId, date, region };
}

function parseAuthorizationHeader(header) {
  if (!header.startsWith(`${ALGORITHM} `)) {
    throw errors.authorizationHeaderMalformed(`Authorization header must start with ${ALGORITHM}.`);
  }
  const fields = {};
  for (const chunk of header.slice(ALGORITHM.length + 1).split(',')) {
    const index = chunk.indexOf('=');
    if (index === -1) continue;
    fields[chunk.slice(0, index).trim()] = chunk.slice(index + 1).trim();
  }
  if (!fields.Credential || !fields.SignedHeaders || !fields.Signature) {
    throw errors.authorizationHeaderMalformed('Authorization header is missing Credential/SignedHeaders/Signature.');
  }
  return fields;
}

async function signingKey(secretAccessKey, date, region) {
  const kDate = await hmacSha256(utf8(`AWS4${secretAccessKey}`), date);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, SERVICE);
  return hmacSha256(kService, TERMINATOR);
}

/**
 * @param {Request} request
 * @param {object} config 需要 accessKeyId / secretAccessKey / region / presignMaxExpires
 * @param {{ rawBody?: Uint8Array, now?: number }} options rawBody 是解码 aws-chunked 之前的原始字节
 * @returns {Promise<{ accessKeyId: string, presigned: boolean, payloadHash: string }>}
 */
export async function verifyRequest(request, config, options = {}) {
  const rawBody = options.rawBody ?? new Uint8Array(0);
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  const url = new URL(request.url);
  const isPresigned = hasParam(url.searchParams, 'X-Amz-Signature');

  let signedHeaders;
  let signature;
  let credential;
  let amzDate;
  let payloadHash;
  let hasPayloadHashFromRequest = true;
  let expires = 0;

  if (isPresigned) {
    const algorithm = param(url.searchParams, 'X-Amz-Algorithm');
    if (algorithm !== ALGORITHM) {
      throw errors.invalidArgument('Unsupported X-Amz-Algorithm.', 'X-Amz-Algorithm', algorithm);
    }
    credential = param(url.searchParams, 'X-Amz-Credential');
    amzDate = param(url.searchParams, 'X-Amz-Date');
    signedHeaders = param(url.searchParams, 'X-Amz-SignedHeaders');
    signature = param(url.searchParams, 'X-Amz-Signature');
    // 预签名默认按 UNSIGNED-PAYLOAD 处理；若客户端显式签了内容哈希（会被 hoist 到 query），就尊重它。
    const explicitHash =
      param(url.searchParams, 'X-Amz-Content-Sha256') ?? request.headers.get('x-amz-content-sha256');
    hasPayloadHashFromRequest = Boolean(explicitHash);
    payloadHash = explicitHash ?? 'UNSIGNED-PAYLOAD';
    expires = Number.parseInt(param(url.searchParams, 'X-Amz-Expires') ?? '0', 10);
    if (!signedHeaders || !signature) {
      throw errors.authorizationHeaderMalformed('Presigned URL is missing X-Amz-SignedHeaders or X-Amz-Signature.');
    }
    if (!Number.isFinite(expires) || expires <= 0 || expires > config.presignMaxExpires) {
      throw errors.invalidArgument(
        `X-Amz-Expires must be between 1 and ${config.presignMaxExpires} seconds.`,
        'X-Amz-Expires',
        String(expires),
      );
    }
  } else {
    const header = request.headers.get('authorization');
    if (!header) throw errors.missingAuth();
    const fields = parseAuthorizationHeader(header);
    credential = fields.Credential;
    signedHeaders = fields.SignedHeaders;
    signature = fields.Signature;
    amzDate = request.headers.get('x-amz-date') ?? request.headers.get('date');
    payloadHash = request.headers.get('x-amz-content-sha256') ?? (await sha256Hex(rawBody));
  }

  const scope = parseCredential(credential, config.accessKeyId, config.region);
  const requestTime = parseAmzDate(amzDate);
  if (requestTime === null) {
    throw errors.authorizationHeaderMalformed('X-Amz-Date must look like 20261204T101010Z.');
  }

  if (requestTime - nowSeconds > MAX_SKEW_SECONDS || nowSeconds - requestTime > MAX_SKEW_SECONDS) {
    if (isPresigned) throw errors.requestExpired();
    throw errors.requestTimeSkewed();
  }
  if (isPresigned && nowSeconds > requestTime + expires) {
    throw errors.requestExpired();
  }

  const canonicalRequest = (hash) =>
    [
      request.method,
      rawPath(request.url),
      canonicalQuery(url, isPresigned),
      canonicalHeaders(request, signedHeaders, url, rawBody),
      signedHeaders,
      hash,
    ].join('\n');

  const key = await signingKey(config.secretAccessKey, scope.date, scope.region);
  const secret = `${scope.date}/${scope.region}/${SERVICE}/${TERMINATOR}`;

  const sign = async (hash) => {
    const stringToSign = [
      ALGORITHM,
      amzDate,
      secret,
      await sha256Hex(canonicalRequest(hash)),
    ].join('\n');
    return hex(await hmacSha256(key, stringToSign));
  };

  /**
   * 预签名没有显式 `X-Amz-Content-Sha256` 时，不同客户端签的内容哈希不一样：
   *   - 多数 S3 SDK 用 `UNSIGNED-PAYLOAD`；
   *   - `@smithy/signature-v4` 的 presign 用**空 body 的真实 sha256**。
   * 两种都接受，只在第一种不匹配时多算一次。
   */
  const candidates = [payloadHash];
  if (isPresigned && !hasPayloadHashFromRequest) {
    const emptyHash = await sha256Hex(rawBody);
    if (emptyHash !== payloadHash) candidates.push(emptyHash);
  }

  for (const hash of candidates) {
    if (timingSafeEqual(await sign(hash), signature.toLowerCase())) {
      return { accessKeyId: scope.accessKeyId, presigned: isPresigned, payloadHash: hash };
    }
  }
  throw errors.signatureMismatch();
}

/** 请求体与 x-amz-content-sha256 的一致性校验（chunked 与非签名载荷跳过）。 */
export async function verifyPayloadHash(rawBody, payloadHash) {
  if (!payloadHash) return;
  const normalized = payloadHash.trim().toLowerCase();
  if (normalized === 'unsigned-payload' || normalized.startsWith('streaming-')) return;
  if (!/^[0-9a-f]{64}$/.test(normalized)) return;
  const actual = await sha256Hex(rawBody);
  if (!timingSafeEqual(actual, normalized)) {
    throw errors.xAmzContentSha256Mismatch();
  }
}
