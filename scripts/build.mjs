/**
 * 打成一个 ESM 单文件，直接贴进 ESA 边缘函数（代码包上限 4 MB）。
 */

import { build } from 'esbuild';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'dist/index.js');
const builtAt = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');

await mkdir(dirname(outfile), { recursive: true });

await build({
  entryPoints: [resolve(root, 'src/index.js')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  minify: true,
  // 打进去一个构建时间戳，/-/debug 里能看到，用来确认线上跑的是哪一版
  define: { __BUILD__: JSON.stringify(builtAt) },
  banner: {
    js: `/* abdds-s3 — minimal S3 gateway for Alibaba Cloud ESA edge functions (build ${builtAt}) */`,
  },
});

const { size } = await stat(outfile);
console.log(`dist/index.js  ${(size / 1024).toFixed(1)} KB`);
