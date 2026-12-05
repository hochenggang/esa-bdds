import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { baseEnv, createPanServer, installKv, seedToken } from './helpers.js';

/** 和别的 bootstrap 用例分开：这些专门盯着"cron 打 /-/status 能不能保活"。 */
function setup() {
  const kv = installKv();
  const pan = createPanServer();
  globalThis.fetch = pan.fetch;
  return { kv, pan };
}

const DAY = 24 * 3600;

test('cron 打 /-/status：剩余不足 7 天会顺手刷新', async () => {
  const { kv, pan } = setup();
  seedToken(3 * DAY);

  const response = await handleRequest(new Request('https://gw.example.com/-/status'), baseEnv());
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.authorized, true);
  assert.equal(payload.refresh.refreshed, true);
  assert.ok(payload.refresh.remaining_seconds > 29 * DAY, '刷新后剩余寿命应回到 30 天');
  assert.equal(payload.refresh.below_seconds, 7 * DAY);

  assert.equal(pan.state.refreshCount, 1);
  const stored = JSON.parse(kv.store.get('abdds-token'));
  assert.equal(stored.access_token, 'at-new');
  assert.equal(stored.refresh_token, 'rt-new');
  assert.ok(payload.expires_in > 29 * DAY, `刷新后应重新有 30 天，实际 ${payload.expires_in}`);
});

test('剩余充足时不刷新，只读 KV', async () => {
  const { kv, pan } = setup();
  seedToken(20 * DAY);

  const payload = await (await handleRequest(new Request('https://gw.example.com/-/status'), baseEnv())).json();

  assert.equal(payload.refresh.refreshed, false);
  assert.equal(payload.refresh.remaining_seconds, 20 * DAY);
  assert.equal(pan.state.refreshCount, 0);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-old');
});

test('已经过期也能续上：cron 停了几十天也不会锁死', async () => {
  const { pan } = setup();
  seedToken(-5 * DAY);

  const payload = await (await handleRequest(new Request('https://gw.example.com/-/status'), baseEnv())).json();

  assert.equal(payload.authorized, true);
  assert.equal(payload.refresh.refreshed, true);
  assert.equal(pan.state.refreshCount, 1);
});

test('刷新失败时 /-/status 仍然 200，authorized 变 false 并给出原因', async () => {
  const { kv } = setup();
  kv.store.set(
    'abdds-token',
    JSON.stringify({
      access_token: 'at-bad',
      refresh_token: 'rt-bogus',
      expires_at: Math.floor(Date.now() / 1000) - 60,
    }),
  );

  const response = await handleRequest(new Request('https://gw.example.com/-/status'), baseEnv());
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.authorized, false);
  assert.equal(payload.refresh.refreshed, false);
  assert.ok(payload.refresh.error, '要说明为什么续不上');
});

test('KEEPALIVE_DAYS 可调：设 30 天时剩 20 天也会提前续', async () => {
  const { pan } = setup();
  seedToken(20 * DAY);

  const payload = await (
    await handleRequest(
      new Request('https://gw.example.com/-/status'),
      baseEnv({ KEEPALIVE_DAYS: '30' }),
    )
  ).json();

  assert.equal(payload.refresh.refreshed, true);
  assert.equal(payload.refresh.below_seconds, 30 * DAY);
  assert.equal(pan.state.refreshCount, 1);
});
