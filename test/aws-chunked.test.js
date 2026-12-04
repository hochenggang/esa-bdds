import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeAwsChunked, isAwsChunked } from '../src/aws-chunked.js';

const encoder = new TextEncoder();
const CRLF = '\r\n';

function chunk(payload, signature = 'a'.repeat(64)) {
  return `${payload.length.toString(16)};chunk-signature=${signature}${CRLF}${payload}${CRLF}`;
}

test('isAwsChunked 只认 STREAMING- 前缀', () => {
  assert.equal(isAwsChunked('STREAMING-AWS4-HMAC-SHA256-PAYLOAD'), true);
  assert.equal(isAwsChunked('UNSIGNED-PAYLOAD'), false);
  assert.equal(isAwsChunked(undefined), false);
});

test('解码单个分块', () => {
  const raw = encoder.encode(`${chunk('hello')}0;chunk-signature=${'b'.repeat(64)}${CRLF}${CRLF}`);
  assert.equal(new TextDecoder().decode(decodeAwsChunked(raw)), 'hello');
});

test('解码多个分块并丢弃 trailer', () => {
  const body = `${chunk('hello ')}${chunk('world')}0;chunk-signature=${'b'.repeat(64)}${CRLF}${CRLF}`;
  assert.equal(new TextDecoder().decode(decodeAwsChunked(encoder.encode(body))), 'hello world');
});

test('UNSIGNED-PAYLOAD-TRAILER 形态（末块后跟 trailer）', () => {
  const body = `${chunk('abc')}0${CRLF}x-amz-checksum-crc32:AAAAAA==${CRLF}${CRLF}`;
  assert.equal(new TextDecoder().decode(decodeAwsChunked(encoder.encode(body))), 'abc');
});

test('截断的请求体抛错', () => {
  assert.throws(() => decodeAwsChunked(encoder.encode('5;chunk-signature=aa\r\nhel')), /truncated/);
  assert.throws(() => decodeAwsChunked(encoder.encode('zz;chunk-signature=aa\r\n')), /bad chunk size/);
});
