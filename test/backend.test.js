import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBackend, downloadVariants } from '../src/backend.js';
import { loadConfig } from '../src/config.js';
import { createBudget, PanClient } from '../src/pan.js';
import { baseEnv, md5Hex } from './helpers.js';

const BUCKET = 'backup';
const TRUE_MD5 = 'e71e94f64e3328e876f0269b5158f2db';
const CLOUD_HASH = '4f106d8f6ub55919507bb7bcff5beb74';

function setup(respond) {
  const config = loadConfig(baseEnv());
  const tokens = { ensure: async () => ({ access_token: 'at' }), forceRefresh: async () => ({}) };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    return respond(String(url), init);
  };
  const client = new PanClient({ tokens, config, fetchImpl, budget: createBudget(20) });
  return { backend: createBackend({ config, client, tokens }), calls, config };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('stat 只回 size 与 mtime，不算 MD5、也不要 blocks=1', async () => {
  const { backend, calls } = setup(() =>
    jsonResponse({ errno: 0, list: [{ size: 20, md5: CLOUD_HASH, server_mtime: 1 }] }),
  );

  const meta = await backend.stat(BUCKET, 'probe/a.txt');
  assert.equal(meta.size, 20);
  assert.equal(meta.etag, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]).searchParams.get('blocks'), null);
});

test('上游裸 HTTP 404 视为不存在，不让 S3 层变 500', async () => {
  const { backend } = setup(() => new Response('', { status: 404 }));

  assert.equal(await backend.stat(BUCKET, 'probe/gone.txt'), null);
  assert.equal(await backend.read(BUCKET, 'probe/gone.txt'), null);
});

test('没有 dlink 时用 xpan 源接口；s3_handle 不参与（内网域名连不通）', async () => {
  const handle = 'http://bj.newbcs.bae.baidu.com/p3-x?sign=MBOT:abc&time=1';
  const { backend } = setup(() =>
    jsonResponse({
      errno: 0,
      list: [
        {
          size: 20,
          md5: CLOUD_HASH,
          block_list: [TRUE_MD5],
          s3_handle: handle,
          path: '/apps/x/backup/probe/a.txt',
          user_id: 1,
        },
      ],
    }),
  );

  const item = await backend.read(BUCKET, 'probe/a.txt');
  assert.equal(item.via, 'xpan');
  assert.equal(item.etag, undefined);
  assert.deepEqual(downloadVariants({ s3_handle: handle }, 'at').map((v) => v.via), ['xpan']);
});

test('有 dlink 时优先用 dlink，并拼上 access_token', async () => {
  const { backend } = setup(() =>
    jsonResponse({
      errno: 0,
      list: [
        {
          size: 20,
          dlink: 'https://d.pcs.baidu.com/file/abc?fid=1',
          s3_handle: 'http://ignored/handle',
        },
      ],
    }),
  );

  const item = await backend.read(BUCKET, 'probe/a.txt');
  assert.equal(item.via, 'dlink');
  assert.match(item.url, /^https:\/\/d\.pcs\.baidu\.com\/file\/abc\?fid=1&access_token=at$/);
});

test('两者都没有时退回 xpan 源接口，带 app_id 与 user_id', async () => {
  const { backend } = setup(() =>
    jsonResponse({
      errno: 0,
      list: [{ size: 20, path: '/apps/x/backup/probe/a.txt', user_id: 871216787 }],
    }),
  );

  const item = await backend.read(BUCKET, 'probe/a.txt');
  assert.equal(item.via, 'xpan');
  const url = new URL(item.url);
  assert.equal(url.origin + url.pathname, 'https://pan.baidu.com/rest/2.0/xpan/file');
  assert.equal(url.searchParams.get('method'), 'download');
  assert.equal(url.searchParams.get('app_id'), '250528');
  assert.equal(url.searchParams.get('user_id'), '871216787');
  assert.equal(url.searchParams.get('check_blue'), '1');
});

function uploadStub(payload, log) {
  return (url) => {
    if (url.includes('method=precreate')) {
      log.push(new URL(url).search);
      return jsonResponse({ errno: 0, uploadid: 'up-1', return_type: 1 });
    }
    if (url.includes('method=locateupload')) {
      return jsonResponse({ errno: 0, servers: [{ server: 'https://upload.example.com' }] });
    }
    return jsonResponse({ errno: 0, md5: CLOUD_HASH, size: payload.length });
  };
}

test('mkdir 已存在（errno 102）不报错', async () => {
  const { backend } = setup(() => jsonResponse({ errno: 102, errmsg: 'file already exists' }));
  await backend.createBucket('backup');
});

test('list 遇到百度 HTTP 400（目录不存在）→ NoSuchBucket 404', async () => {
  const { backend } = setup(() => new Response('', { status: 400 }));
  await assert.rejects(
    () => backend.list({ bucket: 'ghost' }),
    (error) => error.code === 'NoSuchBucket' && error.status === 404,
  );
});

test('PUT 只算 block_list 的分片 MD5，不再算整文件 content-md5', async () => {
  const payload = new TextEncoder().encode('hello from s3-bdds\n');
  const bodies = [];
  const { backend, calls } = setup((url, init) => {
    if (url.includes('method=precreate')) bodies.push(String(init.body));
    return uploadStub(payload, [])(url, init);
  });

  const result = await backend.write(BUCKET, 'a.txt', payload);
  assert.equal(result.etag, undefined);
  assert.equal(result.size, payload.length);
  assert.equal(calls.length, 3, 'precreate + locateupload + upload');

  const form = new URLSearchParams(bodies[0]);
  assert.equal(form.get('block_list'), JSON.stringify([md5Hex(payload)]));
  assert.equal(form.get('content-md5'), null);
});

test('配死 UPLOAD_HOST 时跳过 precreate 与 locateupload，PUT 只有一次请求', async () => {
  const payload = new TextEncoder().encode('x');
  const env = { ...baseEnv(), UPLOAD_HOST: 'upload.example.com' };
  const config = loadConfig(env);
  const calls = [];
  const client = new PanClient({
    tokens: { ensure: async () => ({ access_token: 'at' }), forceRefresh: async () => ({}) },
    config,
    budget: createBudget(20),
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      return jsonResponse({ errno: 0, size: 1 });
    },
  });
  const backend = createBackend({ config, client, tokens: { ensure: async () => ({ access_token: 'at' }) } });

  await backend.write(BUCKET, 'a.txt', payload);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/upload\.example\.com\/rest\/2\.0\/pcs\/file\?method=upload/);
});
