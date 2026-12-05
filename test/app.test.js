import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { resetDirCache } from '../src/backend.js';
import { baseEnv, createPanServer, installKv, md5Hex, seedToken, signRequest } from './helpers.js';

function setup({ authorized = true } = {}) {
  installKv();
  resetDirCache();
  if (authorized) seedToken(3600);
  const pan = createPanServer();
  globalThis.fetch = pan.fetch;
  return pan;
}

async function call(pan, options, env = baseEnv()) {
  const request = await signRequest(options);
  return handleRequest(request, env);
}

test('GET / 列出桶', async () => {
  setup();
  const request = await signRequest({ method: 'GET', path: '/' });
  const response = await handleRequest(request, baseEnv());
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /<ListAllMyBucketsResult/);
  assert.match(body, /<Name>backup<\/Name>/);
});

test('ListBuckets 列的是 appRoot 下的真实目录，不是配置', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/archive' });

  const body = await (await call(pan, { method: 'GET', path: '/' })).text();
  assert.match(body, /<Name>backup<\/Name>/);
  assert.match(body, /<Name>archive<\/Name>/);
  // 时间取网盘目录的 server_ctime，不是写死的 1970
  assert.equal(body.match(/<CreationDate>/g).length, 2);
  assert.match(body, /<CreationDate>2025-01-01T00:00:00\.000Z<\/CreationDate>/);
  assert.doesNotMatch(body, /1970-01-01/);
});

test('网盘没给目录创建时间时，CreationDate 回 1970 表示未知', async () => {
  const pan = setup();
  pan.state.omitDirCtime = true;

  const body = await (await call(pan, { method: 'GET', path: '/' })).text();
  assert.match(body, /<CreationDate>1970-01-01T00:00:00\.000Z<\/CreationDate>/);
});

test('PUT 对象：自动建父目录 + 单步上传', async () => {
  const pan = setup();
  const body = new TextEncoder().encode('server { listen 80; }\n');

  const response = await call(pan, { method: 'PUT', path: '/backup/etc/nginx.conf', body });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), null, '不算 MD5，也就没有 ETag');

  const stored = pan.state.files.get('/apps/abdds/s3-bdds/backup/etc/nginx.conf');
  assert.ok(stored, '文件应落在百度网盘路径下');
  assert.equal(stored.size, body.length);
  assert.equal(pan.state.dirs.has('/apps/abdds/s3-bdds/backup/etc'), true);
});

test('同一目录第二次写入复用目录缓存，子请求降到 3 个', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/etc/a.conf', body: new TextEncoder().encode('a') });

  pan.state.calls.length = 0;
  const response = await call(pan, {
    method: 'PUT',
    path: '/backup/etc/b.conf',
    body: new TextEncoder().encode('b'),
  });
  assert.equal(response.status, 200);
  assert.equal(pan.state.calls.length, 3, '预上传 + 取域名 + 上传');
});

test('GET 对象返回 302 到带 token 的 dlink', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/etc/nginx.conf', body: new TextEncoder().encode('x') });

  const response = await call(pan, { method: 'GET', path: '/backup/etc/nginx.conf' }, baseEnv({ DOWNLOAD_MODE: 'redirect' }));
  assert.equal(response.status, 302);
  const location = response.headers.get('location');
  assert.match(location, /^https:\/\/d\.pcs\.baidu\.com\/file\/fake1\?/);
  assert.match(location, /access_token=at-old/);
});

test('HEAD 对象返回大小，不带 ETag', async () => {
  const pan = setup();
  const body = new TextEncoder().encode('12345');
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body });

  const request = await signRequest({ method: 'HEAD', path: '/backup/a.txt' });
  const response = await handleRequest(request, baseEnv());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), '5');
  assert.equal(response.headers.get('etag'), null);
});

test('ListObjectsV2 折叠 CommonPrefixes', async () => {
  const pan = setup();
  for (const key of ['x/one.txt', 'x/two.txt', 'y/three.txt']) {
    await call(pan, { method: 'PUT', path: `/backup/${key}`, body: new TextEncoder().encode(key) });
  }

  const request = await signRequest({
    method: 'GET',
    path: '/backup',
    query: { 'list-type': '2', delimiter: '/' },
  });
  const response = await handleRequest(request, baseEnv());
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /<Prefix>x\/<\/Prefix>/);
  assert.match(body, /<Prefix>y\/<\/Prefix>/);
  assert.match(body, /<KeyCount>2<\/KeyCount>/);
});

test('ListObjectsV2 支持 prefix 与 continuation-token', async () => {
  const pan = setup();
  for (const key of ['a-1.conf', 'a-2.conf', 'b-1.conf']) {
    await call(pan, { method: 'PUT', path: `/backup/${key}`, body: new TextEncoder().encode(key) });
  }

  const first = await call(pan, {
    method: 'GET',
    path: '/backup',
    query: { 'list-type': '2', prefix: 'a-', 'max-keys': '1' },
  });
  const firstBody = await first.text();
  assert.match(firstBody, /<IsTruncated>true<\/IsTruncated>/);
  const token = /<NextContinuationToken>(.*?)<\/NextContinuationToken>/.exec(firstBody)?.[1];
  assert.ok(token);

  const second = await call(pan, {
    method: 'GET',
    path: '/backup',
    query: { 'list-type': '2', prefix: 'a-', 'continuation-token': token },
  });
  const secondBody = await second.text();
  assert.match(secondBody, /a-2\.conf/);
});

test('DeleteObjects 一次删除多个 key', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body: new TextEncoder().encode('a') });
  await call(pan, { method: 'PUT', path: '/backup/b.txt', body: new TextEncoder().encode('b') });

  const xml = '<Delete><Object><Key>a.txt</Key></Object><Object><Key>b.txt</Key></Object></Delete>';
  const response = await call(pan, { method: 'POST', path: '/backup', query: { delete: '' }, body: xml });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /<Deleted><Key>a\.txt<\/Key><\/Deleted>/);
  assert.equal(pan.state.files.has('/apps/abdds/s3-bdds/backup/a.txt'), false);
});

test('DELETE 对象是幂等的：不存在也返回 204', async () => {
  const pan = setup();
  const response = await call(pan, { method: 'DELETE', path: '/backup/missing.txt' });
  assert.equal(response.status, 204);
});

test('分片上传一律 501', async () => {
  const pan = setup();
  const response = await call(pan, { method: 'POST', path: '/backup/big.bin', query: { uploads: '' } });
  assert.equal(response.status, 501);
  const body = await response.text();
  assert.match(body, /<Code>NotImplemented<\/Code>/);
});

test('未授权时返回 503 并指向 /-/auth', async () => {
  setup({ authorized: false });
  const response = await call(null, { method: 'GET', path: '/backup/a.txt' });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.match(body, /ServiceUnavailable/);
  assert.match(body, /\/-\/auth/);
});

test('没建过的桶：List 404 NoSuchBucket，缺 key 404 NoSuchKey', async () => {
  setup();
  const unknownBucket = await call(null, { method: 'GET', path: '/nope', query: { 'list-type': '2' } });
  assert.equal(unknownBucket.status, 404);
  assert.match(await unknownBucket.text(), /NoSuchBucket/);

  const missing = await call(null, { method: 'GET', path: '/backup/ghost.conf' });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /NoSuchKey/);
});

test('CreateBucket 不再要求预先声明：任意合法名字都能建', async () => {
  const pan = setup();
  const create = await call(pan, { method: 'PUT', path: '/archive' });
  assert.equal(create.status, 200);
  assert.equal(pan.state.dirs.has('/apps/abdds/s3-bdds/archive'), true);

  assert.equal((await call(pan, { method: 'HEAD', path: '/archive' })).status, 200);
  assert.equal((await call(pan, { method: 'GET', path: '/archive', query: { 'list-type': '2' } })).status, 200);

  // 建过的桶可以直接写，父目录也自动补齐
  const put = await call(pan, { method: 'PUT', path: '/archive/etc/a.conf', body: new TextEncoder().encode('a') });
  assert.equal(put.status, 200);
});

test('根目录还没建时建桶会补出应用目录与根目录', async () => {
  const pan = setup();
  // 真实账号里 /apps 与应用目录一定在，缺的是我们自己那层根目录
  pan.state.dirs.add('/apps');
  pan.state.dirs.add('/apps/abdds');
  pan.state.dirs.delete('/apps/abdds/s3-bdds');
  pan.state.dirs.delete('/apps/abdds/s3-bdds/backup');

  const create = await call(pan, { method: 'PUT', path: '/backup' });
  assert.equal(create.status, 200);
  assert.equal(pan.state.dirs.has('/apps/abdds/s3-bdds'), true);
  assert.equal(pan.state.dirs.has('/apps/abdds/s3-bdds/backup'), true);
});

test('没建的桶 HeadBucket 404；非法桶名 400', async () => {
  const pan = setup();
  assert.equal((await call(pan, { method: 'HEAD', path: '/ghost' })).status, 404);
  assert.equal((await call(pan, { method: 'HEAD', path: '/backup' })).status, 200);

  const invalid = await call(pan, { method: 'PUT', path: '/bad%20name' });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /InvalidBucketName/);
});

test('不支持的子资源（?acl）返回 501', async () => {
  setup();
  const response = await call(null, { method: 'GET', path: '/backup', query: { acl: '' } });
  assert.equal(response.status, 501);
});

test('预签名 URL 可以下载', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body: new TextEncoder().encode('a') });

  const request = await signRequest({ method: 'GET', path: '/backup/a.txt', presign: true, expiresIn: 300 });
  const response = await handleRequest(request, baseEnv({ DOWNLOAD_MODE: 'redirect' }));
  assert.equal(response.status, 302);
});

test('超大请求体直接 413，不进入上游', async () => {
  const pan = setup();
  const big = new Uint8Array(64 * 1024);
  const request = await signRequest({ method: 'PUT', path: '/backup/big.bin', body: big });
  const response = await handleRequest(request, baseEnv({ MAX_UPLOAD_BYTES: '1024' }));
  assert.equal(response.status, 400);
  assert.match(await response.text(), /EntityTooLarge/);
  assert.equal(pan.state.files.size, 0);
});

test('auto 模式：优先流式中转，直接返回文件内容', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body: new TextEncoder().encode('hi') });

  globalThis.fetch = async (url, init) =>
    String(url).startsWith('https://d.pcs.baidu.com/')
      ? new Response('hi', {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': '2' },
        })
      : pan.fetch(url, init);

  const response = await call(pan, { method: 'GET', path: '/backup/a.txt' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'hi');
  assert.equal(response.headers.get('content-length'), '2');
});

test('auto 模式：中转被防盗链拒绝时退回 302', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body: new TextEncoder().encode('hi') });

  globalThis.fetch = async (url, init) =>
    String(url).startsWith('https://d.pcs.baidu.com/')
      ? new Response('forbidden', { status: 403 })
      : pan.fetch(url, init);

  const response = await call(pan, { method: 'GET', path: '/backup/a.txt' });
  assert.equal(response.status, 302);
  assert.match(response.headers.get('location'), /^https:\/\/d\.pcs\.baidu\.com\//);
});

test('auto 模式：上游 302 会带 UA 跟一跳', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/a.txt', body: new TextEncoder().encode('hi') });

  const seen = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith('https://d.pcs.baidu.com/')) {
      seen.push({ url: target, ua: init?.headers?.['user-agent'] });
      return new Response(null, {
        status: 302,
        headers: { location: 'https://file.example.com/real?a=1' },
      });
    }
    if (target.startsWith('https://file.example.com/')) {
      seen.push({ url: target, ua: init?.headers?.['user-agent'] });
      return new Response('hi', { status: 200 });
    }
    return pan.fetch(url, init);
  };

  const response = await call(pan, { method: 'GET', path: '/backup/a.txt' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'hi');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].ua, 'pan.baidu.com');
});

test('预签名 URL 在默认 auto 模式下也能取到内容（不只 302）', async () => {
  const pan = setup();
  await call(pan, { method: 'PUT', path: '/backup/p.txt', body: new TextEncoder().encode('signed body') });

  globalThis.fetch = async (url, init) =>
    String(url).startsWith('https://d.pcs.baidu.com/')
      ? new Response('signed body', {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': '11' },
        })
      : pan.fetch(url, init);

  const request = await signRequest({ method: 'GET', path: '/backup/p.txt', presign: true, expiresIn: 300 });
  const response = await handleRequest(request, baseEnv());

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'signed body');
  assert.equal(response.headers.get('content-length'), '11');
});
