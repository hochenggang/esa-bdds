/**
 * 解码 aws-chunked 请求体（`x-amz-content-sha256: STREAMING-...`）。
 *
 * 只做分块重组，不逐块校验 chunk-signature：传输层已是 TLS，
 * 且请求头签名已经覆盖了发起方身份。这个取舍在 README 里写明。
 */

const CR = 13;
const LF = 10;

function indexOfCrlf(bytes, from) {
  for (let i = from; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === CR && bytes[i + 1] === LF) return i;
  }
  return -1;
}

export function isAwsChunked(contentSha256) {
  return typeof contentSha256 === 'string' && contentSha256.startsWith('STREAMING-');
}

export function decodeAwsChunked(payload) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const chunks = [];
  let total = 0;
  let offset = 0;

  for (;;) {
    const lineEnd = indexOfCrlf(bytes, offset);
    if (lineEnd < 0) {
      throw new Error('aws-chunked: truncated chunk header');
    }

    const header = String.fromCharCode(...bytes.subarray(offset, lineEnd));
    const sizeField = header.split(';', 1)[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeField)) {
      throw new Error('aws-chunked: bad chunk size');
    }

    const size = Number.parseInt(sizeField, 16);
    offset = lineEnd + 2;

    if (size === 0) {
      // 后面是可选的 trailer，直接忽略。
      return concat(chunks, total);
    }

    if (offset + size > bytes.length) {
      throw new Error('aws-chunked: truncated chunk body');
    }

    chunks.push(bytes.subarray(offset, offset + size));
    total += size;
    offset += size + 2; // 跳过块尾 CRLF
  }
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
