import { errors } from './errors.js';

/** EdgeKV 只在 ESA 运行时里存在，测试用 stub 注入。 */
export function openKv(config) {
  if (typeof globalThis.EdgeKV !== 'function') {
    throw new Error('EdgeKV is not available in this runtime. Bind the KV namespace in the ESA console.');
  }
  return new globalThis.EdgeKV({ namespace: config.kvNamespace });
}

export function assertKvReady() {
  if (typeof globalThis.EdgeKV !== 'function') {
    throw errors.internal('EdgeKV binding is missing. Create a KV namespace in the ESA console first.');
  }
}
