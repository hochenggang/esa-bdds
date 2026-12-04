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

const ENV = () => baseEnv({ ADMIN_TOKEN: 'adm', DEBUG_MODE: '1' });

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

test('/-/debug 探通 KV 三步', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/debug?token=adm'), ENV());
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /"step": "kv.put"/);
  assert.match(body, /"step": "kv.delete"/);
  assert.equal(body.includes('at-code'), false);
});

test('/-/debug 遇到坏 KV 时把真实错误带出来', async () => {
  globalThis.EdgeKV = class {
    constructor() {}
    async put() {
      throw Object.assign(new Error('caught an error during running EdgeKV.put'), {
        cause: new Error('InvalidNameSpace.NotFound: ns not found'),
      });
    }
    async get() {
      throw new Error('nope');
    }
    async delete() {
      throw new Error('nope');
    }
  };
  globalThis.fetch = createPanServer().fetch;

  const response = await handleRequest(new Request('https://gw.example.com/-/debug?token=adm'), ENV());
  const body = await response.text();

  assert.equal(response.status, 500);
  assert.match(body, /InvalidNameSpace\.NotFound/);
});

test('/-/debug 带 build 版本号', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/debug?token=adm'), ENV());
  const body = await response.text();
  assert.match(body, /"build":/);
});

test('/-/debug/meta 把 query 原样透传，并报告 hasDlink', async () => {
  const { pan } = setup();
  seedToken(3600);
  pan.state.files.set('/apps/abdds/backup/probe/a.txt', { size: 2, md5: 'm', mtime: 1 });

  const response = await handleRequest(
    new Request('https://gw.example.com/-/debug/meta?token=adm&path=/apps/abdds/backup/probe/a.txt&dlink=1&web=1'),
    ENV(),
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.extra.dlink, '1');
  assert.equal(payload.extra.web, '1');
  assert.equal(payload.hasDlink, true);
  assert.equal(pan.state.calls.at(-1).params.dlink, '1');
});

test('/-/debug/download 记录 302 跳转并取到内容', async () => {
  const { pan } = setup();
  seedToken(3600);
  pan.state.files.set('/apps/abdds/backup/probe/a.txt', { size: 2, md5: 'm', mtime: 1 });

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('method=download')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://file.example.com/real?t=1' },
      });
    }
    if (target.startsWith('https://file.example.com/')) {
      return new Response('hi', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return pan.fetch(url, init);
  };

  const response = await handleRequest(
    new Request('https://gw.example.com/-/debug/download?token=adm&key=probe/a.txt&via=xpan&follow=2'),
    ENV(),
  );
  const payload = await response.json();

  assert.equal(response.status, 200, JSON.stringify(payload));
  const [result] = payload.results;
  assert.equal(result.via, 'xpan');
  assert.equal(result.ok, true);
  assert.equal(result.hops.length, 2);
  assert.equal(result.hops[0].status, 302);
  assert.equal(result.hops[1].sample, 'hi');
});

test('/-/debug/raw 拒绝非百度域名', async () => {
  setup();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/debug/raw?token=adm&url=https://evil.example.com/x'),
    ENV(),
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /只允许百度系域名/);
});

test('DEBUG_MODE 未设置时 /-/debug 一律 404', async () => {
  setup();
  for (const path of ['/-/debug', '/-/debug/pan', '/-/debug/meta', '/-/debug/download', '/-/debug/raw']) {
    const response = await handleRequest(new Request(`https://gw.example.com${path}`), baseEnv());
    assert.equal(response.status, 404, path);
  }
});

test('DEBUG_MODE=true 就放开', async () => {
  setup();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/debug?token=adm'),
    baseEnv({ DEBUG_MODE: 'true', ADMIN_TOKEN: 'adm' }),
  );
  assert.equal(response.status, 200);
});

test('ADMIN_TOKEN 也可以走 Authorization: Bearer 头，别只认 query', async () => {
  setup();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/debug', {
      headers: { authorization: 'Bearer adm' },
    }),
    baseEnv({ DEBUG_MODE: '1', ADMIN_TOKEN: 'adm' }),
  );
  assert.equal(response.status, 200);

  const denied = await handleRequest(
    new Request('https://gw.example.com/-/debug', {
      headers: { authorization: 'Bearer nope' },
    }),
    baseEnv({ DEBUG_MODE: '1', ADMIN_TOKEN: 'adm' }),
  );
  assert.equal(denied.status, 403);
});

test('DEBUG_MODE 关闭不影响 /-/auth 授权页', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth'), baseEnv());
  assert.equal(response.status, 200);
  assert.match(await response.text(), /redirect_uri=oob/);
});

test('DEBUG_MODE 开着但没配 ADMIN_TOKEN 时 /-/debug 仍然 403', async () => {
  setup();
  seedToken();
  for (const path of ['/-/debug', '/-/debug/meta', '/-/debug/download', '/-/debug/raw', '/-/debug/pan']) {
    const response = await handleRequest(
      new Request(`https://gw.example.com${path}?path=/apps/abdds/backup/a.txt&key=a.txt`),
      baseEnv({ DEBUG_MODE: '1' }),
    );
    assert.equal(response.status, 403, path);
  }
});

test('已授权时 /-/auth 返回 403，And 提示怎么清', async () => {
  setup();
  seedToken();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=adm'), ENV());
  const body = await response.text();

  assert.equal(response.status, 403);
  assert.match(body, /已经授权/);
  assert.match(body, /ESA 控制台/);
  // 页面上不许出现任何能直接清授权的表单/链接
  assert.doesNotMatch(body, /<form/);
  assert.doesNotMatch(body, /\/-\/logout/);
  assert.doesNotMatch(body, /response_type=code/);
});

test('已授权时带 ?force=1 仍然能打开授权页', async () => {
  setup();
  seedToken();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=adm&force=1'), ENV());
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /redirect_uri=oob/);
  assert.match(body, /action="\/-\/code\?token=adm&#38;force=1"/);
});

test('已授权时提交别人的 code 被挡住，不会换掉授权', async () => {
  const { kv } = setup();
  seedToken();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/code?token=adm&code=attacker-code'),
    ENV(),
  );

  assert.equal(response.status, 403);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-old');
});

test('KV 里 token 已过期但还在，也无法用 code 直接覆盖', async () => {
  const { kv } = setup();
  seedToken(-60);
  const response = await handleRequest(
    new Request('https://gw.example.com/-/code?token=adm&code=my-code&force=1'),
    ENV(),
  );

  assert.equal(response.status, 200);
  assert.equal(JSON.parse(kv.store.get('abdds-token')).access_token, 'at-code');
});

test('未配 ADMIN_TOKEN 时 /-/status 只回授权状态，不泄露桶名与 appRoot', async () => {
  const { kv } = setup();
  seedToken();
  const response = await handleRequest(new Request('https://gw.example.com/-/status'), baseEnv());
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.authorized, true);
  assert.equal(payload.buckets, undefined);
  assert.equal(payload.appRoot, undefined);
  assert.equal(kv.store.get('abdds-token').includes('at-old'), true);
});

test('配了 ADMIN_TOKEN 时 /-/status 才给出桶名', async () => {
  setup();
  seedToken();
  const payload = await (
    await handleRequest(new Request('https://gw.example.com/-/status?token=adm'), ENV())
  ).json();
  assert.deepEqual(payload.buckets, ['backup']);
});

test('未配 ADMIN_TOKEN 时 POST /-/logout 被拒，token 不会被别人清掉', async () => {
  const { kv } = setup();
  seedToken();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/logout', { method: 'POST' }),
    baseEnv(),
  );

  assert.equal(response.status, 403);
  assert.equal(kv.store.has('abdds-token'), true);
});

test('未配 ADMIN_TOKEN 时 ?force=1 也救不了：已授权仍是 403', async () => {
  setup();
  seedToken();
  const response = await handleRequest(
    new Request('https://gw.example.com/-/auth?force=1'),
    baseEnv(),
  );
  assert.equal(response.status, 403);
  assert.match(await response.text(), /ADMIN_TOKEN/);
});

test('/-/ 页面带 no-referrer 与 DENY 头，token 不从 Referer 漏出去', async () => {
  setup();
  const response = await handleRequest(new Request('https://gw.example.com/-/auth?token=adm'), ENV());
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
