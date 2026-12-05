import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRequest } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { baseEnv } from './helpers.js';

test('默认根目录 = /apps/{PAN_APP_NAME}/s3-bdds', () => {
  assert.equal(loadConfig(baseEnv()).appRoot, '/apps/abdds/s3-bdds');
});

test('PAN_APP_ROOT 写相对名时挂在应用目录下', () => {
  assert.equal(loadConfig(baseEnv({ PAN_APP_ROOT: 'demo' })).appRoot, '/apps/abdds/demo');
});

test('PAN_APP_ROOT 写绝对路径时原样使用并去掉尾斜杠', () => {
  assert.equal(loadConfig(baseEnv({ PAN_APP_ROOT: '/apps/abdds/legacy/' })).appRoot, '/apps/abdds/legacy');
});

test('PAN_APP_ROOT 越出 /apps/{PAN_APP_NAME} 直接报配置错误', async () => {
  for (const root of ['/apps/other/x', '/apps', '/root', '../other']) {
    const response = await handleRequest(new Request('https://gw.example.com/'), baseEnv({ PAN_APP_ROOT: root }));
    assert.equal(response.status, 500, root);
    assert.match(await response.text(), /PAN_APP_ROOT/);
  }
});
