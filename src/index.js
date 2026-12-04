/**
 * 阿里云 ESA 边缘函数入口。
 *
 * ESA 的签名是 fetch(request, context, env)，env 在第三个参数（不是 Workers 的第二个）。
 * 这里对两者都兼容：第二个参数如果是普通绑定对象也能用。
 */

import { handleRequest } from './app.js';

export default {
  async fetch(request, context, env) {
    const bindings = env ?? (context && typeof context === 'object' ? context : {});
    return handleRequest(request, bindings);
  },
};
