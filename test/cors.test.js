import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { baseEnv, createPanServer, installKv } from './helpers.js';

function setup(env = {}) {
  installKv();
  globalThis.fetch = createPanServer().fetch;
  return baseEnv(env);
}

test('OPTIONS 预检直接 204，默认放行任意来源', async () => {
  const response = await handleRequest(
    new Request('https://gw.example.com/backup/a.txt', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'authorization, x-amz-date, x-amz-content-sha256',
      },
    }),
    setup(),
  );

  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.match(response.headers.get('access-control-allow-methods'), /PUT/);
  assert.equal(
    response.headers.get('access-control-allow-headers'),
    'authorization, x-amz-date, x-amz-content-sha256',
  );
  assert.equal(response.headers.get('access-control-max-age'), '86400');
});

test('预检没列请求头时给一份够用的默认白名单', async () => {
  const response = await handleRequest(
    new Request('https://gw.example.com/backup/a.txt', { method: 'OPTIONS' }),
    setup(),
  );
  assert.match(response.headers.get('access-control-allow-headers'), /x-amz-content-sha256/);
});

test('正常响应和错误响应都带跨域头', async () => {
  const env = setup();

  // 没签名 → 403，但跨域头要有，否则浏览器连错误码都读不到
  const denied = await handleRequest(new Request('https://gw.example.com/backup/a.txt'), env);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), '*');
  assert.match(denied.headers.get('access-control-expose-headers'), /etag/);
});

test('CORS_ORIGIN 收紧到具体来源：命中才回显', async () => {
  const env = setup({ CORS_ORIGIN: 'https://a.example.com,https://b.example.com' });

  const hit = await handleRequest(
    new Request('https://gw.example.com/backup', { headers: { origin: 'https://b.example.com' } }),
    env,
  );
  assert.equal(hit.headers.get('access-control-allow-origin'), 'https://b.example.com');
  assert.match(hit.headers.get('vary') ?? '', /origin/i);

  const miss = await handleRequest(
    new Request('https://gw.example.com/backup', { headers: { origin: 'https://evil.example.com' } }),
    env,
  );
  assert.equal(miss.headers.get('access-control-allow-origin'), null);
});

test('CORS_ORIGIN=off 就整段关掉', async () => {
  const env = setup({ CORS_ORIGIN: 'off' });
  const response = await handleRequest(
    new Request('https://gw.example.com/backup', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com' },
    }),
    env,
  );
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('access-control-allow-methods'), null);
});
