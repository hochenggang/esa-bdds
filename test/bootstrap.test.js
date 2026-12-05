import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { baseEnv, createPanServer, installKv, seedToken } from './helpers.js';

function setup() {
  const kv = installKv();
  const pan = createPanServer();
  globalThis.fetch = pan.fetch;
  return { kv, pan };
}

const url = (path) => new Request(`https://gw.example.com${path}`);

test('/-/auth 未授权时给出 oob 授权链接与 code 表单', async () => {
  setup();
  const response = await handleRequest(url('/-/auth'), baseEnv());
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /https:\/\/openapi\.baidu\.com\/oauth\/2\.0\/authorize\?/);
  assert.match(body, /redirect_uri=oob/);
  assert.match(body, /response_type=code/);
  assert.match(body, /action="\/-\/code"/);
  assert.match(body, /未授权/);
});

test('已授权时 /-/auth 直接 403，不返回任何页面或指引', async () => {
  setup();
  seedToken();
  const response = await handleRequest(url('/-/auth'), baseEnv());
  const body = await response.text();

  assert.equal(response.status, 403);
  assert.equal(response.headers.get('content-type').startsWith('text/plain'), true);
  assert.doesNotMatch(body, /<\/?(html|form|a)\b/);
  assert.doesNotMatch(body, /控制台|KV|删除/);
});

test('已授权时 /-/code 也 403，别人的 code 换不掉授权', async () => {
  const { kv } = setup();
  seedToken();
  const response = await handleRequest(url('/-/code?code=attacker-code'), baseEnv());

  assert.equal(response.status, 403);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-old');
});

test('token 已过期但还在 KV 里，同样算已授权 → 403', async () => {
  setup();
  seedToken(-60);
  const response = await handleRequest(url('/-/auth'), baseEnv());
  assert.equal(response.status, 403);
});

test('GET /-/code?code=xxx 换取 token 并写入 KV', async () => {
  const { kv, pan } = setup();
  const response = await handleRequest(url('/-/code?code=the-code'), baseEnv());

  assert.equal(response.status, 200);
  assert.match(await response.text(), /授权成功/);

  const stored = JSON.parse(kv.store.get('abdds-token'));
  assert.equal(stored.access_token, 'at-code');
  assert.equal(stored.refresh_token, 'rt-code');
  assert.equal(pan.state.calls.at(-1).params.code, 'the-code');
});

test('POST 表单提交 code', async () => {
  const { kv } = setup();
  const request = new Request('https://gw.example.com/-/code', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'code=form-code',
  });

  const response = await handleRequest(request, baseEnv());
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-code');
});

test('粘贴整段回调 URL 也能提取出 code', async () => {
  const { pan } = setup();
  const pasted = encodeURIComponent('https://gw.example.com/-/oauth/callback?code=real-code&state=x');
  const response = await handleRequest(url(`/-/code?code=${pasted}`), baseEnv());

  assert.equal(response.status, 200);
  assert.equal(pan.state.calls.at(-1).params.code, 'real-code');
});

test('code 为空 → 400', async () => {
  setup();
  const response = await handleRequest(url('/-/code?code='), baseEnv());
  assert.equal(response.status, 400);
  assert.match(await response.text(), /缺少 code/);
});

test('百度报 code 过期 → 400，并把 KV 里的残渣自动删掉', async () => {
  const { kv } = setup();
  // 空串会被 read() 当成"没有 token"，门禁放行；这里模拟 KV 里留下的脏 key。
  kv.store.set('abdds-token', '');

  const response = await handleRequest(url('/-/code?code=expired-code'), baseEnv());

  assert.equal(response.status, 400);
  assert.match(await response.text(), /expired/i);
  assert.equal(kv.store.has('abdds-token'), false);
});

test('/-/status 未授权时只回 authorized:false', async () => {
  setup();
  const payload = await (await handleRequest(url('/-/status'), baseEnv())).json();
  assert.deepEqual(payload, { authorized: false });
});

test('/-/status 已授权时不泄露 token 与桶配置', async () => {
  setup();
  seedToken(30 * 24 * 3600);
  const body = await (await handleRequest(url('/-/status'), baseEnv())).text();

  assert.match(body, /"authorized": true/);
  assert.equal(body.includes('at-old'), false);
  assert.equal(body.includes('backup'), false);
});

test('已删除的口一律 404：/-/logout、/-/debug*', async () => {
  setup();
  seedToken();
  const cases = [
    ['POST', '/-/logout'],
    ['GET', '/-/debug'],
    ['GET', '/-/debug/pan'],
    ['GET', '/-/debug/meta'],
    ['GET', '/-/debug/raw'],
    ['GET', '/-/debug/download'],
  ];

  for (const [method, path] of cases) {
    const response = await handleRequest(
      new Request(`https://gw.example.com${path}`, { method }),
      baseEnv({ ADMIN_TOKEN: 'adm', DEBUG_MODE: '1' }),
    );
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});

test('/-/ 页面带 no-store 与 DENY 头', async () => {
  setup();
  const response = await handleRequest(url('/-/auth'), baseEnv());
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
