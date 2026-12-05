# s3-bdds

跑在**阿里云 ESA 边缘函数**上的最小 S3 兼容网关，后端是**百度网盘**。让 `aws s3 cp` / `rclone copy` 能直接往百度网盘传小文件——**适合小文件，单文件上限 4 MiB**，这是平台硬限制，不是可调参数，也不支持分片上传。

```
S3 客户端 ──SigV4──▶ ESA 边缘函数 ──OAuth──▶ 百度网盘开放平台
                       │
                       └─ EdgeKV：access_token / refresh_token
```

落盘位置由 `PAN_APP_NAME` 与 `PAN_APP_ROOT` 决定：

```
/apps/{PAN_APP_NAME}/{根目录}/{桶}/{key}
```

- 不配 `PAN_APP_ROOT`：根目录就是 `s3-bdds`，即 `/apps/{PAN_APP_NAME}/s3-bdds/{桶}/{key}`；
- `PAN_APP_ROOT=demo`：`/apps/{PAN_APP_NAME}/demo/{桶}/{key}`；
- `PAN_APP_ROOT=/apps/{PAN_APP_NAME}/legacy`：绝对路径原样用。

应用只有 `/apps/{PAN_APP_NAME}/*` 的读写权限，所以根目录越出这一层会直接报配置错误（HTTP 500 带原因），不会发出半个请求。

## 单文件上限 4 MiB

**这个网关只能传小文件：单次 `PUT` 的请求体不能超过 4194304 字节（4 MiB）。** 超一点都不行，而且不是网关自己拦的，是 ESA 边缘函数运行时直接掐断。

- 实测边界精确到 1 字节：`4194304` 字节返回 `200`，`4194305` 字节立刻返回 `599 Error: the request has been forcibly terminated due to its violation of resource constraints!`，文件根本不会落盘，随后 `HEAD` 是 404。
- 官方《边缘函数使用限制》表里列了 CPU 100 ms、响应时间 120 s、网关等待 10 s、代码包 4 MB、子请求 4 个，**没有请求体这一项**；控制台能调的「规格」只有 CPU 时间片（5 / 50 / 100 ms），内存固定 128 MB，也没有请求体参数。也就是说：文档没写、控制台没开关，属于运行时内部的固定缓冲上限。
- 因此 `MAX_UPLOAD_BYTES` 默认就是 `4194304`，**调大没有任何意义**——网关放行了，平台照样掐成 599。改小也行（比如 1 MiB），但那只是让网关提前拒绝，收益是省一次白传。
- 想传更大的文件只有换运行时（ESA 云函数 / 自建后端）或改架构，本网关不做分片：`?uploads` / `?partNumber` / `?uploadId` 一律 `501`。

实用口径：**配置、脚本、文档、图片、小压缩包可以；镜像、视频、数据库备份不行。**

## 能力边界

| 操作 | S3 API | 说明 |
| --- | --- | --- |
| 列桶 | `GET /` | **列 appRoot 下真实存在的目录**，`CreationDate` 取网盘目录的 `server_ctime`；没有桶时返回空列表 |
| 建桶 | `PUT /{bucket}` | 建目录，任意合法名字都能建，不需要预先声明；已存在也算成功 |
| 查桶 | `HEAD /{bucket}` | 一次 `meta` 看目录在不在 |
| 删桶 | `DELETE /{bucket}` | 只校验名字，**不删数据** |
| 列对象 | `GET /{bucket}?list-type=2`（兼容 v1） | `prefix` / `delimiter` / `max-keys` / `continuation-token` |
| 批量删除 | `POST /{bucket}?delete` | 一次最多 1000 个 key |
| 上传 | `PUT /{bucket}/{key}` | 不分片，整包进内存，一次单步上传，**请求体 ≤ 4 MiB** |
| 下载 | `GET /{bucket}/{key}` | 默认中转字节流（200/206，支持 Range），失败才退回 302 |
| 元信息 | `HEAD /{bucket}/{key}` | size + Last-Modified，**没有 ETag** |
| 删除 | `DELETE /{bucket}/{key}` | 幂等，不存在也 204 |

不支持（统一 `501 NotImplemented`）：分片上传（`?uploads` / `?partNumber` / `?uploadId`）、`CopyObject`、ACL、tagging、versioning、lifecycle、policy、select、restore。

使用约束：

- **单文件不超过 4 MiB**（原因见上一节）：`MAX_UPLOAD_BYTES` 默认 4194304，调大无效；客户端的分片阈值要设得比 4 MiB 高，否则大文件会先撞上 501。
- 只支持 **path-style**（`https://host/{bucket}/{key}`）。自定义 endpoint 下 aws cli / rclone 默认就是 path-style；`bucket.host/key` 不解析。
- **region 随便填**，服务端不校验（`S3_REGION` 只影响 `GetBucketLocation` 的返回）。
- **桶名规则**：`[A-Za-z0-9][A-Za-z0-9._-]{0,62}`，不合法回 `400 InvalidBucketName`。

### 每个操作打几次百度接口

ESA 单次执行上限 **4 个子请求**，所以这个数字是硬约束：

| 操作 | 子请求 | 说明 |
| --- | --- | --- |
| `GET /` | 1 | 列一次 appRoot 目录 |
| `HEAD /{bucket}` | 1 | 一次 `meta` 看目录在不在 |
| `PUT /{bucket}` | 1（最多 4） | 父目录在就一次 `mkdir`；根目录还没建时补建应用目录与根目录，失败 1 + 补建 3 = 4 |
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

默认名字保留 `abdds_kv` / `abdds-token` 没跟着项目改名：线上已经按这个建了空间、存了 token，改名等于要重新授权一次。要改就自己设 `KV_NAMESPACE`，并重新走授权。

### 2. 打包

```bash
npm install
npm test          # 101 passed
npm run build     # → dist/index.js，约 42 KB
```

### 3. 建边缘函数

「边缘函数」→ 新建，运行时选 JavaScript，把 `dist/index.js` 内容贴进去，配环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `S3_AK` | ✅ | 给客户端用的 AccessKeyId，自己编（如 `abdds`） |
| `S3_SK` | ✅ | 对应的 SecretAccessKey，≥32 位随机串 |
| `PAN_CLIENT_ID` | ✅ | 百度网盘应用的 API Key |
| `PAN_CLIENT_SECRET` | ✅ | 应用的 Secret Key |
| `PAN_APP_NAME` |  | 默认 `s3-bdds`；只有 `/apps/{PAN_APP_NAME}/*` 可写 |
| `PAN_APP_ROOT` |  | 默认 `/apps/{PAN_APP_NAME}/s3-bdds`；写 `demo` 就是 `/apps/{PAN_APP_NAME}/demo`；写绝对路径原样用，但必须落在 `/apps/{PAN_APP_NAME}` 内 |
| `KV_NAMESPACE` |  | 默认 `abdds_kv` |
| `PAN_REDIRECT_URI` |  | 默认 `oob`：百度授权页直接显示 code，人工复制，不需要公网回调 |
| `S3_REGION` |  | 默认 `esa`，只影响 `GetBucketLocation` |
| `MAX_UPLOAD_BYTES` |  | 默认 `4194304`（4 MiB，= ESA 请求体硬上限）；调大没有意义 |
| `DOWNLOAD_MODE` |  | `auto`（默认）/ `redirect` / `proxy` |
| `CORS_ORIGIN` |  | 默认 `*`；填具体来源（逗号分隔）只回显命中的 Origin；`off` 关闭 |
| `UPLOAD_HOST` |  | 写死上传域名，PUT 从 3 个子请求降到 1 个 |
| `KEEPALIVE_DAYS` |  | 默认 `7`：cron 打 `/-/status` 时，剩余寿命低于这个天数就顺手续期 |
| `SUBREQUEST_BUDGET` |  | 默认 4，跟平台限制对齐 |

> 老的 `BUCKETS` 已经不用了：桶名改为直接看 appRoot 下的目录。留着这个环境变量也没影响。

### 4. 配路由

绑一个路由（如 `gw.example.com/*`），开 HTTPS。`/-/auth` 走同一个域名。

### 5. 走一次授权（人工贴 code）

`redirect_uri=oob`，不用公网回调、不用在百度后台登记回调地址。浏览器打开：

```
https://gw.example.com/-/auth
```

1. 点「打开百度授权页」→ 登录 → 页面显示一段 `code`，复制；
2. 粘回输入框提交。

code 10 分钟有效、一次性；成功后 access_token / refresh_token 写进 KV。没有浏览器就 curl：

```bash
curl "https://gw.example.com/-/code?code=<CODE>"
curl "https://gw.example.com/-/status"
```

**KV 里一旦有 token，`/-/auth` 和 `/-/code` 就固定返回 403**，不给页面、不给提示——这就是这个网关唯一的所有权判定，所以不需要 admin token，别人也没法塞自己的 code 把授权换掉。百度说 code 过期/无效（`invalid_grant`）时，函数会顺手把 KV 里可能残留的 token 删掉，直接重试即可。

之后 token 在到期前 600 秒自动用 refresh_token 续期，不用再进浏览器。

### 长期没人用时的保活

`ensure()` 只在"到期前 10 分钟"刷新，纯靠真实 S3 请求是撞不进这个窗口的；边缘函数又不会自己跑定时器。所以让 `/-/status` 兼作心跳：它读完 KV 后，如果剩余寿命不足 `KEEPALIVE_DAYS`（默认 7 天）就顺手用 refresh_token 换新的，整个过程对外仍然是一个 GET。

在一台常开的机器上加 cron，每 4 小时打一次（这个口匿名可读，不需要任何凭据）：

```bash
17 */4 * * * curl -fsS -m 20 https://gw.example.com/-/status >/dev/null || echo "s3-bdds keepalive failed" | logger
```

返回体里 `refresh` 字段说明这次干了什么：

```json
{"authorized":true,"expires_in":2591987,
 "refresh":{"refreshed":true,"remaining_seconds":2591987,"below_seconds":604800}}
```

- `refreshed:false` + `remaining_seconds` 很大：正常，还没到阈值。
- `refreshed:true`：刚换了新 token，`remaining_seconds` 回到约 30 天。
- 刷新失败不会返回 5xx，而是 `authorized:false` 加 `refresh.error`，让 cron 的 `-f` 靠状态码判断"服务活着"，靠 JSON 判断"授权死了"。
- access_token 过期后再打同样能续上（`refresh_token` 名义 10 年、单次有效轮换），cron 停几十天也不会彻底锁死；但期间真实请求会 401，所以还是别停。

## 客户端配置

```bash
export AWS_ACCESS_KEY_ID=abdds
export AWS_SECRET_ACCESS_KEY=<S3_SK>
S3="aws --endpoint-url https://gw.example.com --region esa"

$S3 s3api list-buckets
$S3 s3 mb s3://backup
$S3 s3api put-object --bucket backup --key etc/nginx.conf --body ./nginx.conf
$S3 s3api head-object --bucket backup --key etc/nginx.conf
$S3 s3api list-objects-v2 --bucket backup --prefix etc/
$S3 s3 cp s3://backup/etc/nginx.conf ./restore.conf
```

aws cli 默认 8 MB 就转分片上传（本网关不支持），调到 8 MB（高于平台的 4 MiB 上限，等于永不切片；超过 4 MiB 的文件本来也传不上去）：

```bash
aws configure set default.s3.multipart_threshold 8MB
aws configure set default.s3.multipart_chunksize 8MB
```

rclone（默认 200 MB 才切片，正好不用改）：

```ini
[s3-bdds]
type = s3
provider = Other
access_key_id = abdds
secret_access_key = <S3_SK>
endpoint = https://gw.example.com
region = esa
```

```bash
rclone mkdir s3-bdds:backup
rclone copy ./conf s3-bdds:backup/etc -v
```

## 管理与安全

### 只有三个口

| 路径 | 方法 | 行为 |
| --- | --- | --- |
| `/-/auth` | GET | KV 里没有 token → 授权页；**有 token → 403**（纯文本，无页面） |
| `/-/code` | GET/POST | 同样先看 KV：有 token → 403；没有才用 code 换 token |
| `/-/status` | GET | 匿名可读：授权状态 + 本次是否续期。**不含桶名、appRoot、token** |
| 其他 `/-/*` | 任意 | 404（`/-/logout`、`/-/debug*` 已删除） |

`/-/status` 就是工程上的探针，够用了：`authorized` / `expires_at` / `expires_in` / `updated_at` / `refresh`。没有单独的调试页——网关已经跑通，多一个能读元信息、能取回文件内容的口，只增加暴露面。

### 换账号 / 重新授权

没有清授权的接口，也不该有：它只要能匿名调用，就等于把 DoS 做成一条链接。要换账号：

1. ESA 控制台 → KV 存储 → 打开 `KV_NAMESPACE` 对应的空间；
2. 删掉 `abdds-token` 这个 key；
3. 重新打开 `/-/auth`，走一遍授权。

同理，token 的 JSON 坏掉（控制台手改过、写了一半）时也是删 key 重来。

### 剩下的风险

1. **首次授权前**，任何知道 URL 的人都能打开 `/-/auth` 塞自己的 code，把网关绑到他的网盘。所以授权要在部署完立刻做完，别让这个窗口长期开着。
2. `S3_SK` 泄露 ≈ 全盘读写，当密码对待；`PAN_CLIENT_SECRET` 泄露 ≈ 能冒充应用换 token。
3. `/-/` 页面统一带 `no-store` + `no-referrer` + `X-Frame-Options: DENY`，避免 token 从 Referer 漏给百度、或页面被嵌进 iframe 里点。

## 实现取舍

### 子请求只有 4 个

这是所有设计的起点。父目录用 **isolate 级缓存**记住，同目录第二次写入不再 `mkdir`；新目录层级 ≥ 2 时第一次会返回 `503 SlowDown`，第二次成功（S3 SDK 默认重试 5xx，用户无感）；目录被人在网盘 App 里删掉时，`-9` 会让整段缓存失效 + 重建，不会卡死。

### 不分片，也不给 ETag

分片上传要 5 个以上子请求，直接不做。相应地单文件限制在 `MAX_UPLOAD_BYTES`（默认 4 MiB）：整包读进内存 + multipart 封装，已经贴着平台请求体上限与单实例内存的红线。4 MiB 的上传实测约 10 秒（三次子请求 + 纯 JS MD5）。

ETag 也不给。百度 `meta`/`list` 里的 `md5` 是**云端哈希**（形如 `4f106d8f6ub55919507bb7bcff5beb74`，不是 32 位 hex），本来不能当 ETag；要真实 MD5 就只能本地算，4 MiB 已经是几百万字节的纯 JS 哈希，白烧 CPU。所以：

- `PUT` / `HEAD` / `GET` / `LIST` 都不返回 ETag，`meta` 也不再要 `blocks=1`；
- 唯一还算 MD5 的地方是 `precreate` 的 `block_list`——百度**不接受空数组**（实测 `[]` 就是 `errno 2` 参数错误），只能如实给各 4 MB 片的 MD5；`content-md5` 已不传；
- 连这一处也想省：配 `UPLOAD_HOST`，`precreate` 整段跳过；
- 代价：rclone / aws cli 拿不到 ETag 做内容比对，只按 size / 时间判断。S3 客户端允许 ETag 缺省。

### 建桶就是建目录

`PUT /{bucket}` 对 `appRoot/{bucket}` 做一次 `mkdir`，父目录不存在时再补应用目录与根目录（最坏 4 个子请求）。已存在的目录百度回 `errno 102`，`mkdir` 直接吞掉，所以 `mb` / `rclone mkdir` 可以重复执行。`ListBuckets` 列的是 appRoot 下的真实目录，不再读任何配置——你在网盘 App 里手工建的目录也会出现在 `aws s3 ls` 里。

`CreationDate` 取该目录的 `server_ctime`（列表接口本来就带，不多打请求）；网盘没给这个字段时回 `1970-01-01T00:00:00.000Z` 表示未知——不拿"现在"顶替，否则客户端会以为桶刚建。

### 下载：先中转，挡不住才 302

下载地址实际只有一条：xpan 源接口 `file?method=download`（带 token，正常 302 到 `*.baidupcs.com` 的真实地址）。`dlink` 抓不到——对 App 目录下的文件，百度 `meta?dlink=1`（试过 `&web=1`、`&thumb=0` 三组组合）根本不返回 `dlink`，只给 `s3_handle`，而 `s3_handle` 指向 `bj.newbcs.bae.baidu.com` 内网域名，边缘侧连不通。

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
- **`meta` 对不存在的路径有时直接回 HTTP 404 且没有 JSON**，网关统一按"不存在"处理，不会冒 500；`list` 对不存在的目录回 HTTP 400，按 `NoSuchBucket` 处理。
- **边缘函数没有定时器**：token 续期只能由请求触发。长期无真实 S3 流量时靠外部 cron 打 `/-/status` 保活（阈值 `KEEPALIVE_DAYS`，默认 7 天）。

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
  backend.js       ← 唯一的后端接口：listBuckets/stat/read/write/remove/list
  pan.js           百度网盘 REST 客户端（带子请求预算）
  tokens.js        token 存取、提前刷新、并发轮换兜底、保活
  kv.js            EdgeKV 绑定
  config.js        环境变量 → 配置（含 appRoot 越界校验）
  errors.js        错误码 → HTTP 状态
  paths.js         key ↔ 网盘路径
  md5.js           纯 JS MD5（只给 precreate 的 block_list 用）
  util.js          编码、HMAC、随机串、sleep 等小工具
  bootstrap.js     /-/auth、/-/code、/-/status
test/              node:test，101 个用例
scripts/build.mjs  esbuild 打成单文件
scripts/live.mjs   对已部署网关跑真机冒烟
```

换后端只需要重写 `backend.js` 那六个方法，S3 协议层不用动。

## 测试

```bash
npm test
```

- SigV4 用官方 `@smithy/signature-v4` 当 oracle 反向校验：header、presigned、篡改、时钟偏移、任意 region；
- 端到端用假的百度网盘服务 + 假的 EdgeKV，覆盖 PUT/GET/HEAD/DELETE/List/DeleteObjects、503 未授权、子请求预算、目录被删、`%2F` 与空格 key、aws-chunked、预签名取内容；
- 建桶覆盖：任意合法名字、已存在（`errno 102`）、根目录缺失时补建、非法名字 400、未建桶 `404 NoSuchBucket`；
- 根目录覆盖：默认 `/apps/{PAN_APP_NAME}/s3-bdds`、相对名、绝对路径、越界 500；
- 管理口覆盖授权页、`/-/code` 的 GET 与表单提交、粘贴整段回调 URL、已授权即 403（无页面、无指引）、code 过期自动清 KV、已删除的口 404、跨域；
- 保活覆盖：剩余不足阈值自动续期、充足时不动 KV、过期后仍能续上、续期失败回 200 + 原因、`KEEPALIVE_DAYS` 生效。

真机冒烟（对已部署的网关）：

```bash
ENDPOINT=https://s3-bdds.imhcg.cn S3_AK=... S3_SK=... REGION=esa node scripts/live.mjs
```

18 项：ListBuckets（含所有桶名与 CreationDate）/ HeadBucket / Put / Head / Get（含内容比对）/ ListV2 / Delimiter / Delete / 删后 404 / 错误签名 403 / 任意 region / 分片 501 / Range 206 / 预签名 URL 直连 / 中文与空格 key / 建桶（含重复建）/ ListBuckets 含新建桶。默认每次请求间隔 400 ms，避免被 WAF 判成刷接口；要更快/更慢就设 `LIVE_DELAY_MS`。

冒烟会在 `PAN_APP_ROOT` 下留下 `probe-live-a` / `probe-live-b` 两个空目录：删桶只校验名字、不删目录（`filemanager delete` 对目录是递归删，不做）。要清就在网盘 App 里手删。
