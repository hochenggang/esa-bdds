import assert from 'node:assert/strict';
import { test } from 'node:test';

import { S3Error } from '../src/errors.js';
import { verifyPayloadHash, verifyRequest } from '../src/sigv4.js';
import { baseConfig, signRequest } from './helpers.js';

test('header 签名：GET 带 query 与中文 key', async () => {
  const request = await signRequest({
    method: 'GET',
    path: '/backup/%E5%A4%87%E4%BB%BD/app.conf',
    query: { 'list-type': '2', prefix: 'a b' },
  });
  const auth = await verifyRequest(request, baseConfig());
  assert.equal(auth.presigned, false);
  assert.equal(auth.accessKeyId, 'testak');
});

test('header 签名：PUT 带 body，payload 哈希一致', async () => {
  const body = new TextEncoder().encode('server { listen 80; }');
  const request = await signRequest({ method: 'PUT', path: '/backup/nginx.conf', body });
  const auth = await verifyRequest(request, baseConfig(), { rawBody: body });
  await verifyPayloadHash(body, auth.payloadHash);
});

test('payload 被篡改时哈希校验失败', async () => {
  const body = new TextEncoder().encode('original');
  const request = await signRequest({ method: 'PUT', path: '/backup/x', body });
  const auth = await verifyRequest(request, baseConfig(), { rawBody: body });
  await assert.rejects(
    () => verifyPayloadHash(new TextEncoder().encode('tampered'), auth.payloadHash),
    (error) => error instanceof S3Error && error.code === 'XAmzContentSHA256Mismatch',
  );
});

test('presigned URL 可通过校验', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/nginx.conf', presign: true, expiresIn: 300 });
  const auth = await verifyRequest(request, baseConfig());
  assert.equal(auth.presigned, true);
});

test('尾部字符被改动 → SignatureDoesNotMatch', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/nginx.conf' });
  const signature = request.headers.get('authorization').split('Signature=')[1];
  const tampered = signature.replace(/.$/, (char) => (char === '0' ? '1' : '0'));
  const headers = new Headers(request.headers);
  headers.set('authorization', request.headers.get('authorization').replace(signature, tampered));

  await assert.rejects(
    () => verifyRequest(new Request(request.url, { method: 'GET', headers }), baseConfig()),
    (error) => error.code === 'SignatureDoesNotMatch',
  );
});

test('region 不匹配 → AuthorizationHeaderMalformed', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/a' });
  await assert.rejects(
    () => verifyRequest(request, baseConfig({ region: 'cn-hangzhou' })),
    (error) => error.code === 'AuthorizationHeaderMalformed',
  );
});

test('AK 不匹配 → InvalidAccessKeyId', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/a' });
  await assert.rejects(
    () => verifyRequest(request, baseConfig({ accessKeyId: 'other' })),
    (error) => error.code === 'InvalidAccessKeyId',
  );
});

test('缺少 Authorization → AccessDenied', async () => {
  const request = new Request('https://gw.example.com/backup/a', { method: 'GET' });
  await assert.rejects(
    () => verifyRequest(request, baseConfig()),
    (error) => error.code === 'AccessDenied',
  );
});

test('时间偏移超过 15 分钟 → RequestTimeTooSkewed', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/a' });
  await assert.rejects(
    () => verifyRequest(request, baseConfig(), { now: Date.now() + 3600 * 1000 }),
    (error) => error.code === 'RequestTimeTooSkewed',
  );
});

test('presigned 过期 → RequestExpired', async () => {
  const request = await signRequest({ method: 'GET', path: '/backup/a', presign: true, expiresIn: 60 });
  await assert.rejects(
    () => verifyRequest(request, baseConfig(), { now: Date.now() + 120 * 1000 }),
    (error) => error.code === 'RequestExpired',
  );
});
