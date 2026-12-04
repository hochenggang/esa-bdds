import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { chunkMd5s, md5Hex } from '../src/md5.js';

const encoder = new TextEncoder();

function nodeMd5(bytes) {
  return createHash('md5').update(Buffer.from(bytes)).digest('hex');
}

test('md5 标准测试向量', () => {
  assert.equal(md5Hex(encoder.encode('')), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(encoder.encode('a')), '0cc175b9c0f1b6a831c399e269772661');
  assert.equal(md5Hex(encoder.encode('abc')), '900150983cd24fb0d6963f7d28e17f72');
});

test('长度覆盖 0..200，含填充边界 55/56/63/64', () => {
  for (let length = 0; length <= 200; length += 1) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + 11) & 0xff;
    assert.equal(md5Hex(bytes), nodeMd5(bytes), `length=${length}`);
  }
});

test('非 ASCII 与高位字节', () => {
  const samples = [encoder.encode('中文测试'), new Uint8Array([0, 1, 2, 255, 254, 128, 64, 32])];
  for (const sample of samples) {
    assert.equal(md5Hex(sample), nodeMd5(sample));
  }
});

test('chunkMd5s 按片切分，空文件回落到单片', () => {
  const bytes = new Uint8Array(10).fill(7);
  const chunks = chunkMd5s(bytes, 4);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0], nodeMd5(bytes.subarray(0, 4)));
  assert.equal(chunks[2], nodeMd5(bytes.subarray(8)));
  assert.deepEqual(chunkMd5s(new Uint8Array(0), 4), ['d41d8cd98f00b204e9800998ecf8427e']);
});
