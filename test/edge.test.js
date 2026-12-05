import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { resetDirCache } from '../src/backend.js';
import { baseEnv, createPanServer, installKv, md5Hex, seedToken, signRequest } from './helpers.js';

function setup() {
  installKv();
  resetDirCache();
  seedToken(3600);
  const pan = createPanServer();
  globalThis.fetch = pan.fetch;
  return pan;
}

async function put(path, body, headers = {}) {
  const request = await signRequest({ method: 'PUT', path, body, headers });
  return handleRequest(request, baseEnv());
}

test('aws-chunked（STREAMING）请求体可落盘', async () => {
  const pan = setup();
  const content = new TextEncoder().encode('streamed body');
  const chunk = `${content.length.toString(16)};chunk-signature=${'a'.repeat(64)}\r\n`;
  const body = new TextEncoder().encode(`${chunk}${new TextDecoder().decode(content)}\r\n0;chunk-signature=${'b'.repeat(64)}\r\n\r\n`);

  const response = await put('/backup/chunked.conf', body, {
    'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
  });

  assert.equal(response.status, 200);
  const stored = pan.state.files.get('/apps/abdds/s3-bdds/backup/chunked.conf');
  assert.equal(stored.size, content.length);
  assert.equal(stored.md5, md5Hex(content));
});

test('子请求预算用尽 → 503 SlowDown，重试后成功', async () => {
  const pan = setup();

  // 三层新目录：建 3 次 + precreate 1 次就用满 4 个子请求。
  const first = await put('/backup/budget1/a/b/c.conf', new TextEncoder().encode('x'));
  assert.equal(first.status, 503);
  assert.match(await first.text(), /SlowDown/);

  const second = await put('/backup/budget1/a/b/c.conf', new TextEncoder().encode('x'));
  assert.equal(second.status, 200);
  assert.ok(pan.state.files.has('/apps/abdds/s3-bdds/backup/budget1/a/b/c.conf'));
});

test('目录被外部删掉后，缓存失效并自动重建', async () => {
  const pan = setup();
  assert.equal((await put('/backup/gone/a.conf', new TextEncoder().encode('1'))).status, 200);

  // 模拟用户在网盘 App 里把目录删了。
  pan.state.dirs.delete('/apps/abdds/s3-bdds/backup/gone');

  const first = await put('/backup/gone/b.conf', new TextEncoder().encode('2'));
  assert.equal(first.status, 503);

  const second = await put('/backup/gone/b.conf', new TextEncoder().encode('2'));
  assert.equal(second.status, 200);
  assert.equal(pan.state.dirs.has('/apps/abdds/s3-bdds/backup/gone'), true);
});

test('key 里的 %2F 与空格按 S3 语义还原', async () => {
  const pan = setup();
  // 两层新目录会先用光子请求预算，客户端按 503 重试一次即可（真实 S3 SDK 就是这么做的）。
  let response = await put('/backup/dir%2Fsub/my%20file.conf', new TextEncoder().encode('v'));
  if (response.status === 503) {
    response = await put('/backup/dir%2Fsub/my%20file.conf', new TextEncoder().encode('v'));
  }
  assert.equal(response.status, 200);
  assert.ok(pan.state.files.has('/apps/abdds/s3-bdds/backup/dir/sub/my file.conf'));
});

test('CopyObject 未实现 → 501', async () => {
  setup();
  const response = await put('/backup/copy.conf', new TextEncoder().encode('x'), {
    'x-amz-copy-source': '/backup/a.txt',
  });
  assert.equal(response.status, 501);
});

test('PUT 与 HEAD 都不返回 ETag（不算 MD5），但大小照样对', async () => {
  const pan = setup();
  const body = new TextEncoder().encode('important config\n');
  const response = await put('/backup/noetag.conf', body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), null);
  assert.equal(pan.state.files.get('/apps/abdds/s3-bdds/backup/noetag.conf').size, body.length);

  const head = await handleRequest(
    await signRequest({ method: 'HEAD', path: '/backup/noetag.conf' }),
    baseEnv(),
  );
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(body.length));
  assert.equal(head.headers.get('etag'), null);
});

test('PUT 空文件也能成功', async () => {
  const pan = setup();
  const response = await put('/backup/empty.conf', new Uint8Array(0));
  assert.equal(response.status, 200);
  assert.equal(pan.state.files.get('/apps/abdds/s3-bdds/backup/empty.conf').size, 0);
});

test('ListObjects v1（不带 list-type）也能用', async () => {
  const pan = setup();
  await put('/backup/v1.conf', new TextEncoder().encode('x'));

  const request = await signRequest({ method: 'GET', path: '/backup', query: { prefix: 'v1' } });
  const response = await handleRequest(request, baseEnv());
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /<Marker><\/Marker>/);
  assert.match(body, /v1\.conf/);
});
