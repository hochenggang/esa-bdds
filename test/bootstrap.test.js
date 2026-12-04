import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { baseEnv, createPanServer, installKv } from './helpers.js';

function setup() {
  const kv = installKv();
  const pan = createPanServer();
  globalThis.fetch = pan.fetch;
  return { kv, pan };
}

const ENV = () => baseEnv({ ADMIN_TOKEN: 'adm' });

test('/-/auth 渲染 oob 授权链接与 code 表单', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=adm'), ENV());
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /https:\/\/openapi\.baidu\.com\/oauth\/2\.0\/authorize\?/);
  assert.match(body, /redirect_uri=oob/);
  assert.match(body, /response_type=code/);
  assert.match(body, /action="\/-\/code\?token=adm"/);
});

test('/-/auth 未授权时提示 503', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=adm'), ENV());
  assert.match(await response.text(), /未授权/);
});

test('/-/auth 用错 ADMIN_TOKEN → 403', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=bad'), ENV());
  assert.equal(response.status, 403);
});

test('GET /-/code?code=xxx 直接换取 token', async () => {
  const { kv, pan } = setup();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/code?token=adm&code=the-code'),
    ENV(),
  );

  assert.equal(response.status, 200);
  assert.match(await response.text(), /授权成功/);

  const stored = JSON.parse(kv.store.get('abdds-token'));
  assert.equal(stored.access_token, 'at-code');
  assert.equal(stored.refresh_token, 'rt-code');
  assert.equal(pan.state.calls.at(-1).params.code, 'the-code');
});

test('POST 表单提交 code', async () => {
  const { kv } = setup();
  const request = new Request('https://gw.example.com/-/code?token=adm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'code=form-code',
  });
  const response = await handleRequest(request, ENV());
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-code');
});

test('粘贴整段回调 URL 也能提取出 code', async () => {
  const { pan } = setup();
  const pasted = encodeURIComponent('https://gw.example.com/-/oauth/callback?code=real-code&state=x');
  const response = await handleRequest(
    new Request(`https://gw.example.com/-/code?token=adm&code=${pasted}`),
    ENV(),
  );

  assert.equal(response.status, 200);
  assert.equal(pan.state.calls.at(-1).params.code, 'real-code');
});

test('code 为空 → 400 并引导回授权页', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/code?token=adm&code='), ENV());
  assert.equal(response.status, 400);
  assert.match(await response.text(), /缺少 code/);
});

test('/-/status 返回授权状态，不泄露 token', async () => {
  const { kv } = setup();
  await handleRequest(new Request('https://gw.example.com/-/code?token=adm&code=the-code'), ENV());

  const response = await handleRequest(new Request('https://gw.example.com/-/status?token=adm'), ENV());
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /"authorized": true/);
  assert.equal(body.includes('at-code'), false);
  assert.ok(kv.store.has('abdds-token'));
});

test('POST /-/logout 清空 KV，再次 status 变未授权', async () => {
  const { kv } = setup();
  await handleRequest(new Request('https://gw.example.com/-/code?token=adm&code=the-code'), ENV());

  const logout = await handleRequest(
    new Request('https://gw.example.com/-/logout?token=adm', { method: 'POST' }),
    ENV(),
  );
  assert.equal(logout.status, 204);
  assert.equal(kv.store.has('abdds-token'), false);

  const status = await handleRequest(new Request('https://gw.example.com/-/status?token=adm'), ENV());
  assert.match(await status.text(), /"authorized": false/);
});
