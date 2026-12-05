import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { errors } from '../src/errors.js';
import { FakeKv, baseConfig, baseEnv, createPanServer, seedToken } from './helpers.js';
import { TokenStore } from '../src/tokens.js';

function setup(envOverrides = {}) {
  const kv = new FakeKv({ namespace: 'test' });
  FakeKv.store = new Map();
  const config = loadConfig(baseEnv(envOverrides));
  const pan = createPanServer();
  return { kv, config, pan };
}

test('KV 没有 token → needsAuth（503）', async () => {
  const { kv, config } = setup();
  const store = new TokenStore({ kv, config });
  await assert.rejects(() => store.ensure(), (error) => error.code === 'ServiceUnavailable');
});

test('临近过期自动刷新，并把新 refresh_token 写回 KV', async () => {
  const { kv, config, pan } = setup();
  seedToken(120); // 小于 600 秒的提前量
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });

  const token = await store.ensure();
  assert.equal(token.access_token, 'at-new');
  assert.equal(token.refresh_token, 'rt-new');
  assert.equal(pan.state.refreshCount, 1);

  const stored = await kv.get('abdds-token', { type: 'json' });
  assert.equal(stored.access_token, 'at-new');
});

test('未临近过期不刷新', async () => {
  const { kv, config, pan } = setup();
  seedToken(30 * 24 * 3600);
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });

  const token = await store.ensure();
  assert.equal(token.access_token, 'at-old');
  assert.equal(pan.state.refreshCount, 0);
});

test('刷新失败但 KV 已被别的实例轮换 → 复用新 token', async () => {
  const { kv, config, pan } = setup();
  seedToken(60);

  // 第一次刷新返回 invalid_grant，同时模拟另一个 isolate 已经写好新 token。
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    if (url.includes('oauth/2.0/token')) {
      await kv.put(
        'abdds-token',
        JSON.stringify({
          access_token: 'at-rotated',
          refresh_token: 'rt-rotated',
          expires_at: Math.floor(Date.now() / 1000) + 2592000,
        }),
      );
      return new Response(JSON.stringify({ error: 'invalid_grant' }));
    }
    return pan.fetch(url, init);
  };

  const store = new TokenStore({ kv, config, fetchImpl });
  const token = await store.ensure();
  assert.equal(calls, 1);
  assert.equal(token.access_token, 'at-rotated');
});

test('刷新彻底失败 → needsAuth', async () => {
  const { kv, config, pan } = setup();
  FakeKv.store.set(
    'abdds-token',
    JSON.stringify({
      access_token: 'at-bad',
      refresh_token: 'rt-bogus',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    }),
  );
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });
  await assert.rejects(() => store.ensure(), (error) => error.code === 'ServiceUnavailable');
});

test('exchangeCode 写入 access/refresh token', async () => {
  const { kv, config, pan } = setup();
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });
  const token = await store.exchangeCode('the-code');
  assert.equal(token.access_token, 'at-code');
  assert.equal(token.refresh_token, 'rt-code');
  assert.equal((await store.status()).authorized, true);
});

test('code 无效/过期时抛 400，并把百度的 error 码放进 details', async () => {
  const { config, pan } = setup();
  const store = new TokenStore({ kv: new FakeKv({ namespace: 'test' }), config, fetchImpl: pan.fetch });

  await assert.rejects(
    () => store.exchangeCode('expired-code'),
    (error) => error.status === 400 && error.details.oauthError === 'invalid_grant',
  );
});

test('clear 清空 KV', async () => {
  const { kv, config, pan } = setup();
  seedToken(3600);
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });
  await store.clear();
  await assert.rejects(() => store.ensure(), (error) => error.code === 'ServiceUnavailable');
  assert.equal(await kv.get('abdds-token'), undefined);
});

test('状态里不泄露 token 本身', async () => {
  const { kv, config, pan } = setup();
  seedToken(3600);
  const store = new TokenStore({ kv, config, fetchImpl: pan.fetch });
  const status = await store.status();
  assert.equal(JSON.stringify(status).includes('at-old'), false);
});

test('accessDenied 带状态码', () => {
  assert.equal(errors.accessDenied().status, 403);
  assert.equal(baseConfig().region, 'esa');
});

test('刚写入的 key 报 namespace 不存在 → 重试后读到', async () => {
  const { config } = setup();
  seedToken(30 * 24 * 3600, { access_token: 'at-fresh' });

  let calls = 0;
  const flaky = {
    async get() {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('caught an error during running `EdgeKV.get`'), {
          cause: new Error('namespace is not exists'),
        });
      }
      return JSON.stringify({ access_token: 'at-fresh', expires_at: 9999999999 });
    },
    async put() {},
    async delete() {},
  };

  const token = await new TokenStore({ kv: flaky, config }).read();
  assert.equal(token.access_token, 'at-fresh');
  assert.equal(calls, 2);
});

test('KV 持续不可读 → 503 + Retry-After，而不是 500', async () => {
  const { config } = setup();
  const broken = {
    async get() {
      throw new Error('caught an error during running `EdgeKV.get`', {
        cause: new Error('namespace is not exists'),
      });
    },
    async put() {},
    async delete() {},
  };

  await assert.rejects(
    () => new TokenStore({ kv: broken, config }).ensure(),
    (error) => error.status === 503 && error.details.RetryAfter > 0,
  );
});
