# abdds-s3

跑在**阿里云 ESA 边缘函数**上的最小 S3 兼容网关，后端是**百度网盘**。目标只有一个：让 `aws s3 cp` / `rclone copy` 能往百度网盘 `/apps/{应用名}/{桶}/{key}` 备份几个配置文件。

```
S3 客户端 ──SigV4──▶ ESA 边缘函数 ──OAuth──▶ 百度网盘开放平台
                       │
                       └─ EdgeKV：access_token / refresh_token
```

## 能力边界

| 操作 | S3 API | 说明 |
| --- | --- | --- |
| 列桶 | `GET /` | 桶来自 `BUCKETS` 环境变量，纯虚拟概念，网盘上没有对应者 |
| 建桶 / 查桶 / 删桶 | `PUT` `HEAD` `DELETE /{bucket}` | 建桶 = 建目录；查桶只看配置不打网盘；删桶不删数据 |
| 列对象 | `GET /{bucket}?list-type=2`（兼容 v1） | `prefix` / `delimiter` / `max-keys` / `continuation-token` |
| 批量删除 | `POST /{bucket}?delete` | 一次最多 1000 个 key |
| 上传 | `PUT /{bucket}/{key}` | 不分片，整包进内存，一次单步上传 |
| 下载 | `GET /{bucket}/{key}` | 默认中转字节流（200/206，支持 Range），失败才退回 302 |
| 元信息 | `HEAD /{bucket}/{key}` | size + Last-Modified，**没有 ETag** |
| 删除 | `DELETE /{bucket}/{key}` | 幂等，不存在也 204 |

不支持（统一 `501 NotImplemented`）：分片上传（`?uploads` / `?partNumber` / `?uploadId`）、`CopyObject`、ACL、tagging、versioning、lifecycle、policy、select、restore。

三条使用约束：

- **单文件不超过 `MAX_UPLOAD_BYTES`（默认 16 MB）**，且要让客户端的分片阈值高于它，否则会撞上 501。
- 只支持 **path-style**（`https://host/{bucket}/{key}`）。自定义 endpoint 下 aws cli / rclone 默认就是 path-style；`bucket.host/key` 不解析。
- **region 随便填**，服务端不校验（`S3_REGION` 只影响 `GetBucketLocation` 的返回）。

### 每个操作打几次百度接口

ESA 单次执行上限 **4 个子请求**，所以这个数字是硬约束：

| 操作 | 子请求 | 说明 |
| --- | --- | --- |
| `GET /`、`HEAD /{bucket}` | 0 | 纯配置判断 |
| `PUT /{bucket}` | 1 | `mkdir` |
| `HEAD /{bucket}/{key}` | 1 | 一次 `meta`，取 size 与 mtime |
| `GET /{bucket}/{key}`（`auto` / `proxy`） | 3 | `meta` + `file?method=download`（302）+ 真实文件地址（200） |
| `GET /{bucket}/{key}`（`redirect`） | 1 | 只要 `meta`，302 让客户端自己跟 |
| `PUT /{bucket}/{key}` | 3 | `precreate` → `locateupload` → 单步 `method=upload` |
| 同上，配了 `UPLOAD_HOST` | **1** | 域名写死，前两步整段跳过 |
| 同上，但父目录是新建的 | +1 / 层 | isolate 级缓存住，同目录第二次不再要 |
| 任何操作，恰好需要续 token | +1 | `refresh_token` 换新 token |

最紧的是"新建目录的 PUT"和"需要续期的 GET"，都正好 4 个，没有余量。

**上传怎么压到 1 次**：单步上传接口本身一次 POST 就落盘，但它必须在 `{UPLOAD_HOST}` 上调用；这个域名要走 `locateupload`，而 `locateupload` 必须先有 `precreate` 返回的 `uploadid`。`upload` 调用本身并不带 `uploadid`，所以把 `UPLOAD_HOST` 配死（如 `c3.pcs.baidu.com`）就能把前两步全省掉。

## 部署

### 1. 建 KV 命名空间

控制台 →「边缘计算和 AI」→「KV 存储」→ 新建，名字与 `KV_NAMESPACE` 一致（默认 `abdds_kv`，**大小写敏感**）。单空间 1 GB、value ≤ 1.8 MB，存 token 绰绰有余。

### 2. 打包

```bash
npm install
npm test          # 101 passed
npm run build     # → dist/index.js，约 50 KB
```

### 3. 建边缘函数

「边缘函数」→ 新建，运行时选 JavaScript，把 `dist/index.js` 内容贴进去，配环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `S3_AK` | ✅ | 给客户端用的 AccessKeyId，自己编（如 `abdds`） |
| `S3_SK` | ✅ | 对应的 SecretAccessKey，≥32 位随机串 |
| `PAN_CLIENT_ID` | ✅ | 百度网盘应用的 API Key |
| `PAN_CLIENT_SECRET` | ✅ | 应用的 Secret Key |
| `ADMIN_TOKEN` | 强烈建议 | 保护 `/-/` 下的管理口，不配等于把清授权、调试探针全放开 |
| `KV_NAMESPACE` |  | 默认 `abdds_kv` |
| `PAN_APP_NAME` |  | 默认 `abdds`，即落到 `/apps/abdds` |
| `PAN_APP_ROOT` |  | 覆盖根目录，默认 `/apps/{PAN_APP_NAME}` |
| `BUCKETS` |  | 逗号分隔，默认等于 `PAN_APP_NAME` |
| `PAN_REDIRECT_URI` |  | 默认 `oob`：百度授权页直接显示 code，人工复制，不需要公网回调 |
| `S3_REGION` |  | 默认 `esa`，只影响 `GetBucketLocation` |
| `MAX_UPLOAD_BYTES` |  | 默认 `16777216`（16 MB） |
| `DOWNLOAD_MODE` |  | `auto`（默认）/ `redirect` / `proxy` |
| `CORS_ORIGIN` |  | 默认 `*`；填具体来源（逗号分隔）只回显命中的 Origin；`off` 关闭 |
| `UPLOAD_HOST` |  | 写死上传域名，PUT 从 3 个子请求降到 1 个 |
| `DEBUG_MODE` |  | 默认关；`1` 才放出 `/-/debug*`（还需 `ADMIN_TOKEN`） |
| `SUBREQUEST_BUDGET` |  | 默认 4，跟平台限制对齐 |

### 4. 配路由

绑一个路由（如 `gw.example.com/*`），开 HTTPS。`/-/auth` 走同一个域名。

### 5. 走一次授权（人工贴 code）

`redirect_uri=oob`，不用公网回调、不用在百度后台登记回调地址。浏览器打开：

```
https://gw.example.com/-/auth?token=<ADMIN_TOKEN>
```

1. 点「打开百度授权页」→ 登录 → 页面显示一段 `code`，复制；
2. 粘回输入框提交。

code 10 分钟有效、一次性；成功后 access_token / refresh_token 写进 KV。没有浏览器就 curl：

```bash
curl "https://gw.example.com/-/code?token=<ADMIN_TOKEN>&code=<CODE>"
curl "https://gw.example.com/-/status?token=<ADMIN_TOKEN>"
```

之后 token 在到期前 600 秒自动用 refresh_token 续期，不用再进浏览器。

## 客户端配置

```bash
export AWS_ACCESS_KEY_ID=abdds
export AWS_SECRET_ACCESS_KEY=<S3_SK>
S3="aws --endpoint-url https://gw.example.com --region esa"

$S3 s3api list-buckets
$S3 s3api put-object --bucket backup --key etc/nginx.conf --body ./nginx.conf
$S3 s3api head-object --bucket backup --key etc/nginx.conf
$S3 s3api list-objects-v2 --bucket backup --prefix etc/
$S3 s3 cp s3://backup/etc/nginx.conf ./restore.conf
```

aws cli 默认 8 MB 就转分片上传（本网关不支持），调高：

```bash
aws configure set default.s3.multipart_threshold 16MB
aws configure set default.s3.multipart_chunksize 16MB
```

rclone（默认 200 MB 才切片，正好不用改）：

```ini
[abdds]
type = s3
provider = Other
access_key_id = abdds
secret_access_key = <S3_SK>
endpoint = https://gw.example.com
region = esa
```

```bash
rclone mkdir abdds:backup
rclone copy ./conf abdds:backup/etc -v
```

## 管理与安全

### 每个口子的实际权限

| 路径 | 方法 | 没配 `ADMIN_TOKEN` | 配了之后 |
| --- | --- | --- | --- |
| `/-/auth` | GET | 可用（首次授权得能打开）；**已授权则 403** | 要凭据 |
| `/-/code` | GET/POST | 可用；**已授权则 403** | 要凭据，`?force=1` 才能覆盖 |
| `/-/status` | GET | 只回 `authorized` / `expires_at` | 要凭据，回完整配置 |
| `/-/logout` | POST | **403**（拒绝匿名清授权） | 要凭据 |
| `/-/debug*` | GET | **403** | 要凭据 + `DEBUG_MODE=1` |

`ADMIN_TOKEN` 支持三种带法，优先用头（query 会进访问日志和 Referer）：

```bash
curl -H "Authorization: Bearer <ADMIN_TOKEN>" https://gw.example.com/-/status
curl -H "X-Admin-Token: <ADMIN_TOKEN>" https://gw.example.com/-/debug
curl "https://gw.example.com/-/status?token=<ADMIN_TOKEN>"
```

### 已授权就别再走授权流程

token 有值就说明授权完成，续期由函数自己做。所以 `/-/auth` 和 `/-/code` 在已授权时直接 403，页面只给文字说明、**不放任何"清授权"按钮**——一个被顺手打开的页面就能清掉授权，等于把 DoS 做成可分享的 URL。

真要换账号或 refresh_token 报废：

```bash
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" https://gw.example.com/-/logout
# 或者到控制台直接删 KV 里 token 这个 key
```

清完 `/-/auth` 恢复成正常授权页。`?force=1` 可跳过这道拦截，但**只在配了 `ADMIN_TOKEN` 时才算数**。

### 自检与探针

默认关闭。排查时设 `DEBUG_MODE=1` 重新部署，然后：

```
/-/debug             KV 四步探测（put/get/delete/token.read）+ 生效配置 + 构建版本 build
/-/debug/pan         meta(桶目录) / meta(key) / meta(key,dlink=1) / list 各一次，给原始 errno
/-/debug/meta        只打一次 meta，除 path 外 query 原样透传给百度
/-/debug/download    逐跳记录下载每一跳的状态、主机、耗时、开头内容
/-/debug/raw         单独打一个百度系 URL，试 UA / Range（只放行 *.baidu.com / *.baidupcs.com / *.bcebos.com）
```

`/-/debug/download` 参数：`via=dlink|xpan|all`、`ua=pan|client`、`range`、`follow=0-2`、`sample=8-96`、`timeout`。它们的 `follow` 都手动跟 302（不丢 UA），最多两跳。

`build` 字段是打包时间戳，用来确认线上跑的是哪一版，别拿旧包排查新问题。排完记得把 `DEBUG_MODE` 关回去：这些口能读对象元信息，`download` 甚至能取回文件内容。

### 剩下的风险

1. `ADMIN_TOKEN` 未配时，首次授权前任何知道 URL 的人都能塞自己的 code 把网关绑到他的网盘。先配 `ADMIN_TOKEN` 再上线。
2. `ADMIN_TOKEN` 泄露 ≈ 能换授权、能清授权；`S3_SK` 泄露 ≈ 全盘读写。都当密码对待。
3. `/-/` 页面统一带 `no-store` + `no-referrer` + `X-Frame-Options: DENY`，避免 token 从 Referer 漏给百度、或页面被嵌进 iframe 里点。

## 实现取舍

### 子请求只有 4 个

这是所有设计的起点。父目录用 **isolate 级缓存**记住，同目录第二次写入不再 `mkdir`；新目录层级 ≥ 2 时第一次会返回 `503 SlowDown`，第二次成功（S3 SDK 默认重试 5xx，用户无感）；目录被人在网盘 App 里删掉时，`-9` 会让整段缓存失效 + 重建，不会卡死。

### 不分片，也不给 ETag

分片上传要 5 个以上子请求，直接不做。相应地单文件限制在 `MAX_UPLOAD_BYTES`（默认 16 MB）：整包读进内存 + multipart 封装，已经贴着 100 ms CPU 与单实例内存的红线。

ETag 也不给。百度 `meta`/`list` 里的 `md5` 是**云端哈希**（形如 `4f106d8f6ub55919507bb7bcff5beb74`，不是 32 位 hex），本来不能当 ETag；要真实 MD5 就只能本地算，16 MB 就是几千万字节的纯 JS 哈希，白烧 CPU。所以：

- `PUT` / `HEAD` / `GET` / `LIST` 都不返回 ETag，`meta` 也不再要 `blocks=1`；
- 唯一还算 MD5 的地方是 `precreate` 的 `block_list`——百度**不接受空数组**（实测 `[]` 就是 `errno 2` 参数错误），只能如实给各 4 MB 片的 MD5；`content-md5` 已不传；
- 连这一处也想省：配 `UPLOAD_HOST`，`precreate` 整段跳过；
- 代价：rclone / aws cli 拿不到 ETag 做内容比对，只按 size / 时间判断。S3 客户端允许 ETag 缺省。

### 下载：先中转，挡不住才 302

下载地址实际只有一条：xpan 源接口 `file?method=download`（带 token，正常 302 到 `*.baidupcs.com` 的真实地址）。`dlink` 抓不到——对 App 目录下的文件，百度 `meta?dlink=1`（试过 `&web=1`、`&thumb=0` 三组组合）根本不返回 `dlink`，只给 `s3_handle`，而 `s3_handle` 指向 `bj.newbcs.bae.baidu.com` 内网域名，边缘侧连不通，实测直接把探测拖成网关 504。

三种模式：

- `auto`（默认）：带 `User-Agent: pan.baidu.com` 取流，**手动**跟 302（`fetch` 自动跟随会把 UA 带丢，命中防盗链 `31326`），最多两跳，拿到 200/206 就把字节流传给客户端并透传 `content-length` / `content-range` / Range；失败才退回 302。
- `redirect`：直接 302，省两个子请求，但客户端 UA 得像 `pan.baidu.com`。
- `proxy`：只中转，失败直接报错。

### 预签名两种内容哈希都认

预签名 URL 没有显式 `X-Amz-Content-Sha256` 时，不同客户端签的东西不一样：多数 SDK 签 `UNSIGNED-PAYLOAD`，`@smithy/signature-v4` 的 `presign()` 签的是**空 body 的真实 sha256**（`e3b0c442…`）。校验时两种都试，先试默认的，不匹配再补算空 body 哈希，所以两边都能用。

### KV 是最终一致的

刚 `put` 进去的 key，立刻 `get` 会报 `namespace is not exists`（不是空间没建，是写入还在扩散，实测几十秒到几分钟）。处理方式：

- 读失败重试 3 次（0 / 80 / 250 ms）；
- 真过不去给 `503 ServiceUnavailable` + `Retry-After`，让 S3 客户端自己重试，不冒 500、也不误报"未授权"；
- refresh_token 单次有效，并发刷新输的一方会读到 `invalid_grant`；代码回读 KV，发现 access_token 已被轮换就复用。极端情况（KV 延迟 > 700 ms）仍可能要求重新授权，属于已知取舍。

EdgeKV 的业务错误会被包成 `caught an error during running EdgeKV.put`，真因只在 `cause` 里，所以统一用 `describeError()` 把 cause 链拼出来再返回。

线上所有走 KV 的请求同时 500，基本就是两件事：控制台没建同名空间（名字大小写敏感），或函数与空间不在同一个阿里云账号下。

### 其他

- **CORS**：默认 `access-control-allow-origin: *`，够浏览器用预签名 URL 下载或直传。`OPTIONS` 预检**不鉴权**直接 204（浏览器不会在预检里带签名），并把请求的 `access-control-request-headers` 原样回显；所有响应（含 403/404、302、流式中转）都带跨域头，否则 JS 连错误码都读不到。只作用于 S3 通道，`/-/` 管理页不加。
- **aws-chunked 只重组、不验块签名**：`STREAMING-AWS4-HMAC-SHA256-PAYLOAD` 的每块签名没逐块校验，靠 TLS 与请求头签名兜底，为的是压住 CPU 与代码量。
- **列表顺序**跟随网盘返回（`order=name`），S3 要求字典序，够接近；分页用原始游标。
- **`meta` 对不存在的路径有时直接回 HTTP 404 且没有 JSON**，网关统一按"不存在"处理，不会冒 500。

## 目录结构

```
src/
  index.js         ESA 入口：export default { fetch(request, context, env) }
  app.js           组装运行时，把 /-/ 管理路由与 S3 路由分开
  s3.js            S3 协议层：路由、鉴权、XML 响应
  sigv4.js         SigV4 校验（header + presigned，不校验 region）
  cors.js          OPTIONS 预检与跨域响应头
  aws-chunked.js   aws-chunked 请求体解码
  s3xml.js         S3 XML 序列化 / 解析
  backend.js       ← 唯一的后端接口：stat/read/write/remove/list 五个方法
  pan.js           百度网盘 REST 客户端（带子请求预算）
  tokens.js        token 存取、提前刷新、并发轮换兜底
  kv.js            EdgeKV 绑定
  config.js        环境变量 → 配置
  errors.js        错误码 → HTTP 状态
  paths.js         key ↔ 网盘路径
  md5.js           纯 JS MD5（只给 precreate 的 block_list 用）
  util.js          编码、HMAC、sleep 等小工具
  bootstrap.js     /-/auth、/-/code、/-/status、/-/logout、/-/debug*
test/              node:test，101 个用例
scripts/build.mjs  esbuild 打成单文件，注入 build 时间戳
scripts/live.mjs   对已部署网关跑真机冒烟
```

换后端只需要重写 `backend.js` 那五个方法，S3 协议层不用动。

## 测试

```bash
npm test
```

- SigV4 用官方 `@smithy/signature-v4` 当 oracle 反向校验：header、presigned、篡改、时钟偏移、任意 region；
- 端到端用假的百度网盘服务 + 假的 EdgeKV，覆盖 PUT/GET/HEAD/DELETE/List/DeleteObjects、503 未授权、子请求预算、目录被删、`%2F` 与空格 key、aws-chunked、预签名取内容；
- 管理口覆盖授权页、`/-/code` 的 GET 与表单提交、粘贴整段回调 URL、已授权即 403、`ADMIN_TOKEN` 未配时的拒绝、`DEBUG_MODE` 开关、跨域。

真机冒烟（对已部署的网关）：

```bash
ENDPOINT=https://s3-bdds.imhcg.cn S3_AK=... S3_SK=... REGION=esa node scripts/live.mjs
```

15 项：ListBuckets / HeadBucket / Put / Head / Get（含内容比对）/ ListV2 / Delimiter / Delete / 删后 404 / 错误签名 403 / 任意 region / 分片 501 / Range 206 / 预签名 URL 直连 / 中文与空格 key。`KEEP=1` 保留测试对象，方便接着用 `/-/debug/*` 复查。
