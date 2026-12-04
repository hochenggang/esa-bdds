/**
 * 跨运行时的小工具（ESA 边缘函数 / Node 22 测试环境通用）。
 *
 * 只依赖 Web 标准：TextEncoder、Uint8Array、crypto.subtle、btoa/atob。
 * 不引入 node:crypto，否则无法在边缘函数里运行。
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8(text) {
  return encoder.encode(text);
}

export function text(bytes) {
  return decoder.decode(bytes);
}

export function hex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function fromHex(value) {
  const clean = value.length % 2 ? `0${value}` : value;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function concatBytes(...chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? utf8(input) : input;
  return hex(await sha256(bytes));
}

/** HMAC-SHA256，key 与 message 均接受字符串或字节数组。 */
export async function hmacSha256(key, message) {
  const keyBytes = typeof key === 'string' ? utf8(key) : key;
  const msgBytes = typeof message === 'string' ? utf8(message) : message;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, msgBytes));
}

/** 定长比较，避免签名校验泄露时序信息。 */
export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** RFC 3986 编码（SigV4 要求，encodeURIComponent 不转义 !'()*）。 */
export function uriEncode(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function base64UrlEncode(value) {
  const bytes = typeof value === 'string' ? utf8(value) : value;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 秒级时间戳，便于 token 过期比较。 */
export function unixSeconds(now = Date.now()) {
  return Math.floor(now / 1000);
}
