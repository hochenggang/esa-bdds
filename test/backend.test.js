import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBackend, downloadVariants } from '../src/backend.js';
import { loadConfig } from '../src/config.js';
import { createBudget, PanClient } from '../src/pan.js';
import { baseEnv } from './helpers.js';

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

test('stat 用 block_list[0] 当 ETag（真实 MD5），而不是云端哈希', async () => {
  const { backend } = setup(() =>
    jsonResponse({
      errno: 0,
      list: [{ size: 20, md5: CLOUD_HASH, block_list: [TRUE_MD5], server_mtime: 1 }],
    }),
  );

  const meta = await backend.stat(BUCKET, 'probe/a.txt');
  assert.equal(meta.etag, TRUE_MD5);
  assert.equal(meta.size, 20);
});

test('stat 没有 block_list 时退回云端哈希，保证 ETag 有值', async () => {
  const { backend } = setup(() =>
    jsonResponse({ errno: 0, list: [{ size: 20, md5: CLOUD_HASH, server_mtime: 1 }] }),
  );

  const meta = await backend.stat(BUCKET, 'probe/a.txt');
  assert.equal(meta.etag, CLOUD_HASH);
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
  assert.equal(item.etag, TRUE_MD5);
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

test('PUT 返回的 ETag 是本地算的真实 MD5', async () => {
  const payload = new TextEncoder().encode('hello from abdds-s3\n');
  const { backend, calls } = setup((url) => {
    if (url.includes('method=precreate')) {
      return jsonResponse({ errno: 0, uploadid: 'up-1', return_type: 1 });
    }
    if (url.includes('method=locateupload')) {
      return jsonResponse({ errno: 0, servers: [{ server: 'https://upload.example.com' }] });
    }
    return jsonResponse({ errno: 0, md5: CLOUD_HASH, size: payload.length });
  });

  const result = await backend.write(BUCKET, 'a.txt', payload);
  assert.equal(result.etag, TRUE_MD5);
  assert.equal(result.size, payload.length);
  assert.equal(calls.length, 3);
});
