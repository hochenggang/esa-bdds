import assert from 'node:assert/strict';
import { test } from 'node:test';

import { S3Error } from '../src/errors.js';
import { verifyPayloadHash, verifyRequest } from '../src/sigv4.js';
import { ACCESS_KEY, SECRET_KEY, baseConfig, baseEnv, signRequest } from './helpers.js';
import { loadConfig } from '../src/config.js';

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

test('presigned URL 用空 body 真实 sha256 签名（@smithy 风格）也能通过', async () => {
  // 有些客户端预签名时不用 UNSIGNED-PAYLOAD，而是把空 body 的 sha256 签进去。
  const config = loadConfig(baseEnv());
  const { SignatureV4 } = await import('@smithy/signature-v4');
  const { HttpRequest } = await import('@smithy/protocol-http');
  const { createHash, createHmac } = await import('node:crypto');

  class NodeSha256 {
    constructor(secret) {
      this.secret = secret ? Buffer.from(secret) : null;
      this.hash = this.secret ? null : createHash('sha256');
      this.chunks = [];
    }
    update(data) {
      if (this.secret) this.chunks.push(Buffer.from(data));
      else this.hash.update(Buffer.from(data));
    }
    async digest() {
      if (this.secret) {
        return new Uint8Array(createHmac('sha256', this.secret).update(Buffer.concat(this.chunks)).digest());
      }
      return new Uint8Array(this.hash.digest());
    }
  }

  const signer = new SignatureV4({
    service: 's3',
    region: 'esa',
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    sha256: NodeSha256,
    uriEscapePath: false,
  });

  const signed = await signer.presign(
    new HttpRequest({
      protocol: 'https:',
      hostname: 'gw.example.com',
      method: 'GET',
      path: '/backup/nginx.conf',
      headers: { host: 'gw.example.com' },
    }),
    { expiresIn: 300 },
  );

  const url = `https://gw.example.com/backup/nginx.conf?${new URLSearchParams(signed.query)}`;
  const auth = await verifyRequest(new Request(url), config);
  assert.equal(auth.presigned, true);
});
