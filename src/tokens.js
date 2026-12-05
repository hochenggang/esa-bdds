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

import { describeError, errors, S3Error } from './errors.js';
import { sleep } from './util.js';

const TOKEN_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/token';
const DEFAULT_EXPIRES_IN = 30 * 24 * 3600;
const KV_READ_DELAYS = [0, 80, 250];

/**
 * EdgeKV 最终一致：刚 put 进去的 key，立刻 get 会报
 * `namespace is not exists`（写入还在传播）。这类错误等一会儿就好了，
 * 属于"暂时"，不该当成 500 永久故障，也不该让客户端以为没授权。
 */
const TRANSIENT_KV_ERROR = /not exist|timeout|timed out|try again|unavailable|busy|internal/i;

export function isTransientKvError(error) {
  return TRANSIENT_KV_ERROR.test(describeError(error));
}

function normalizeToken(value) {
  if (!value || typeof value !== 'object' || !value.access_token) return null;
  return value;
}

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
    const raw = await this.#kvGet(this.#config.tokenKey);
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'object') return normalizeToken(raw);

    try {
      return normalizeToken(JSON.parse(raw));
    } catch {
      throw errors.internal(
        `EdgeKV key '${this.#config.tokenKey}' is not valid JSON. Delete it in the console and re-authorize.`,
      );
    }
  }

  async write(token) {
    const payload = JSON.stringify(token);
    try {
      await this.#kv.put(this.#config.tokenKey, payload);
    } catch (error) {
      throw errors.internal(`EdgeKV put failed: ${describeError(error)}`);
    }
    this.#cache = token;
    return token;
  }

  async clear() {
    this.#cache = null;
    try {
      await this.#kv.delete(this.#config.tokenKey);
    } catch (error) {
      throw errors.internal(`EdgeKV delete failed: ${describeError(error)}`);
    }
  }

  /**
   * 默认读文本再自己解析：EdgeKV 的 `type: "json"` 在部分运行时不可用，
   * 而这里的数据本来就是我们自己写进去的 JSON 字符串。
   *
   * 读失败最多试 3 次（0/80/250ms）。刚写入的 key 会短暂报 namespace 不存在，
   * 重试基本都能过；真过不去时给 503 + Retry-After，让 S3 客户端自己再来。
   */
  async #kvGet(key) {
    let lastError;
    for (const delay of KV_READ_DELAYS) {
      if (delay) await sleep(delay);
      try {
        return await this.#kv.get(key, { type: 'text' });
      } catch (error) {
        lastError = error;
        if (!isTransientKvError(error)) break;
      }
    }

    const detail = `EdgeKV get failed (namespace='${this.#config.kvNamespace}'): ${describeError(lastError)}`;
    if (isTransientKvError(lastError)) throw errors.unavailable(detail);
    throw errors.internal(detail);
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

  /**
   * 保活：剩余寿命低于阈值就主动续一次。
   *
   * `ensure()` 只在剩 10 分钟时才刷新，而 cron 每 4 小时才来一次，
   * 撞不进这个窗口。所以状态口用更宽的阈值（默认 7 天）：
   * 每 4 小时打一次 `/-/status`，最多到"还剩 6 天 20 小时"就会换新 token。
   *
   * 不抛错：刷新失败时把旧 token 与原因一起返回，让状态页还能照常回答。
   * 返回 null 表示 KV 里压根没有 token。
   */
  async keepalive(minRemainingSeconds = 7 * 24 * 3600) {
    const stored = await this.read();
    if (!stored) return null;

    const nowSeconds = Math.floor(this.#now() / 1000);
    const remaining = stored.expires_at - nowSeconds;
    if (remaining >= minRemainingSeconds) {
      this.#cache = stored;
      return { token: stored, refreshed: false, remaining };
    }

    try {
      const token = await this.#refresh(stored);
      return { token, refreshed: true, remaining: token.expires_at - nowSeconds };
    } catch (error) {
      return { token: stored, refreshed: false, remaining, error: describeError(error) };
    }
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
      // 带上百度的 error 码：授权页据此判断"code 过期/用过"，好顺手清掉 KV 残渣。
      const reason = data?.error_description ?? data?.error ?? 'unknown error';
      throw new S3Error('AccessDenied', `Baidu OAuth failed: ${reason}`, 400, {
        oauthError: data?.error ?? 'unknown',
      });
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
