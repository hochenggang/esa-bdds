/**
 * 百度 OAuth token 的存放与自动续期。
 *
 * 事实约束（来自 doc.md）：
 * - access_token 有效期 30 天，refresh_token 名义 10 年但**单次有效**；
 * - ESA KV 是最终一致（秒级到 300 秒），没有 CAS；
 * - 边缘函数每次执行只有 4 个子请求，不能重试风暴。
 *
 * 因此策略是"只在临近过期时刷新 + 刷新失败就重读 KV 判断是不是别人刚轮换过"。
 */

import { errors } from './errors.js';
import { sleep } from './util.js';

const TOKEN_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/token';
const DEFAULT_EXPIRES_IN = 30 * 24 * 3600;

export class TokenStore {
  #kv;
  #config;
  #fetch;
  #now;
  #cache = null;

  constructor({ kv, config, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    this.#kv = kv;
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  /** KV 里没有 token 就返回 null；读取失败向上抛，别伪装成"未授权"。 */
  async read() {
    const value = await this.#kv.get(this.#config.tokenKey, { type: 'json' });
    if (!value || typeof value !== 'object' || !value.access_token) return null;
    return value;
  }

  async write(token) {
    await this.#kv.put(this.#config.tokenKey, JSON.stringify(token));
    this.#cache = token;
    return token;
  }

  async clear() {
    this.#cache = null;
    await this.#kv.delete(this.#config.tokenKey);
  }

  async status() {
    const token = await this.read();
    if (!token) return { authorized: false };
    const nowSeconds = Math.floor(this.#now() / 1000);
    return {
      authorized: true,
      expires_at: token.expires_at,
      expires_in: token.expires_at - nowSeconds,
      scope: token.scope ?? '',
      updated_at: token.updated_at ?? null,
    };
  }

  /** 拿到一个可用 token；临近过期就先刷新。 */
  async ensure() {
    const nowSeconds = Math.floor(this.#now() / 1000);
    if (this.#cache && this.#cache.expires_at - 30 > nowSeconds) {
      return this.#cache;
    }

    const stored = await this.read();
    if (!stored) throw errors.needsAuth();

    if (stored.expires_at - this.#config.refreshAheadSeconds <= nowSeconds) {
      return this.#refresh(stored);
    }
    this.#cache = stored;
    return stored;
  }

  /** 上游明确说 token 失效时调用：无论是否临近过期都换一次。 */
  async forceRefresh() {
    const stored = await this.read();
    if (!stored) throw errors.needsAuth();
    return this.#refresh(stored);
  }

  async #refresh(current) {
    const query = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: current.refresh_token ?? '',
      client_id: this.#config.clientId,
      client_secret: this.#config.clientSecret,
    });
    const data = await this.#postToken(query.toString());

    if (!data || data.error) {
      // refresh_token 单次有效：如果并发刷新里别的实例先赢，KV 里已经是新 token。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await sleep(attempt === 0 ? 200 : 500);
        const latest = await this.read();
        if (latest && latest.access_token !== current.access_token) {
          this.#cache = latest;
          return latest;
        }
      }
      throw errors.needsAuth();
    }

    return this.write(this.#toToken(data, current));
  }

  /** OAuth 回调里用 code 换第一次 token。 */
  async exchangeCode(code) {
    const query = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.#config.clientId,
      client_secret: this.#config.clientSecret,
      redirect_uri: this.#config.redirectUri,
    });
    const data = await this.#postToken(query.toString());
    if (!data || data.error) {
      throw errors.accessDenied(`Baidu OAuth failed: ${data?.error_description ?? data?.error ?? 'unknown error'}`);
    }
    return this.write(this.#toToken(data, null));
  }

  async #postToken(query) {
    const response = await this.#fetch(`${TOKEN_ENDPOINT}?${query}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    const body = await response.text();
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }

  #toToken(data, previous) {
    const nowSeconds = Math.floor(this.#now() / 1000);
    const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : DEFAULT_EXPIRES_IN;
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token || previous?.refresh_token || '',
      expires_at: nowSeconds + expiresIn,
      scope: data.scope || this.#config.scope,
      updated_at: new Date(this.#now()).toISOString(),
    };
  }
}
