# abdds-s3

跑在**阿里云 ESA 边缘函数**上的最小 S3 兼容网关，后端是**百度网盘**，用来备份少量重要配置文件。

它只做一件事：让 `aws s3 cp` / `rclone copy` 这类工具，把一个 S3 端点背后的对象，落到百度网盘 `/apps/{应用名}/{桶}/{key}`。



```
S3 客户端 ──SigV4──▶ ESA 边缘函数 ──OAuth──▶ 百度网盘开放平台
                       │
                       └─ EdgeKV：access_token / refresh_token
```

## 能力边界（先看这段）

支持：



| 操作           | S3 API                              | 备注                                                         |
| ------------ | ----------------------------------- | ---------------------------------------------------------- |
| 列桶           | `GET /`                             | 桶来自 `BUCKETS` 环境变量，是虚拟概念                                   |
| 建桶 / 查桶 / 删桶 | `PUT/HEAD/DELETE /{bucket}`         | 建桶 = 在网盘里建目录；删桶不删数据                                        |
| 列对象          | `GET /{bucket}?list-type=2`（也兼容 v1） | `prefix` / `delimiter` / `max-keys` / `continuation-token` |
| 批量删除         | `POST /{bucket}?delete`             | 一次最多 1000 个 key                                            |
| 上传           | `PUT /{bucket}/{key}`               | **单步上传**，整包进内存                                             |
| 下载           | `GET /{bucket}/{key}`               | **302** 到带 token 的 dlink；可选代理模式                            |
| 元信息          | `HEAD /{bucket}/{key}`              | 返回 size / ETag (MD5) / Last-Modified                       |
| 删除           | `DELETE /{bucket}/{key}`            | 幂等，不存在也返回 204                                              |

明确不支持（统一返回 `501 NotImplemented`）：分片上传（`?uploads` / `?partNumber` / `?uploadId`）、`CopyObject`、ACL、tagging、versioning、lifecycle、CORS、policy、select、restore。

因此：**单个文件不超过&#x20;**`MAX_UPLOAD_BYTES`**（默认 16 MB，16777216 字节）**，也别让 aws cli 触发分片（见下方 "客户端配置"）。

另外只支持 **path-style**（`https://host/{bucket}/{key}`）。自定义 endpoint 下 aws cli /rclone 默认就是 path-style，不用额外设置；虚拟主机风格（`bucket.host/key`）不解析。

## 目录结构



```
src/
  index.js        ESA 入口（fetch(request, context, env)）
  app.js          组装运行时，分派 /-/ 引导路由与 S3 协议路由
  s3.js           S3 协议层：路由、鉴权、XML 响应
  sigv4.js        SigV4 校验（header + presigned）
  aws-chunked.js  aws-chunked 请求体解码
  s3xml.js        S3 XML 序列化/解析
  backend.js      ← 唯一的"后端文件接口"：stat/read/write/remove/list
  pan.js          百度网盘 REST 客户端（带子请求预算）
  tokens.js       token 存取、提前刷新、并发轮换兜底
  kv.js           EdgeKV 绑定
  md5.js          纯 JS MD5（WebCrypto 没有 MD5）
  errors.js       错误码 → HTTP 状态
  bootstrap.js    /-/auth、/-/code、/-/status、/-/debug、/-/logout
test/             node:test，62 个用例
scripts/build.mjs esbuild 打成单文件
```

换后端只需要重写 `backend.js` 暴露的那五个方法，S3 协议层不用动。

## 部署

### 1. 建 KV 命名空间

ESA 控制台 →「边缘计算和 AI」→「KV 存储」→ 创建命名空间，名字与 `KV_NAMESPACE` 一致（默认 `abdds_kv`）。

单命名空间 1 GB、value ≤ 1.8 MB，够存 token。

### 2. 打包



```
npm install
npm test          # 62 passed
npm run build     # dist/index.js，约 36 KB
```

### 3. 建边缘函数

ESA 控制台 →「边缘函数」→ 新建，运行时选 JavaScript，把 `dist/index.js` 内容贴进去，然后配置环境变量：



| 变量                  | 必填 | 说明                                                            |
| ------------------- | -- | ------------------------------------------------------------- |
| `S3_AK`             | ✅  | 给客户端用的 AccessKeyId（自己编，例如 `abdds`）                            |
| `S3_SK`             | ✅  | 对应的 SecretAccessKey（≥ 32 位随机串）                                |
| `PAN_CLIENT_ID`     | ✅  | 百度网盘应用的 API Key                                               |
| `PAN_CLIENT_SECRET` | ✅  | 应用的 Secret Key                                                |
| `PAN_REDIRECT_URI`  |    | 默认 `oob`：百度授权页直接显示 code，人工复制回来，不需要公网回调 |
| `S3_REGION`         |    | 默认 `esa`，要和客户端 `--region` 一致                                  |
| `PAN_APP_NAME`      |    | 默认 `abdds`，即 `/apps/abdds`                                    |
| `PAN_APP_ROOT`      |    | 覆盖根目录，默认 `/apps/{PAN_APP_NAME}`                               |
| `BUCKETS`           |    | 逗号分隔，默认等于 `PAN_APP_NAME`                                      |
| `KV_NAMESPACE`      |    | 默认 `abdds_kv`                                                 |
| `ADMIN_TOKEN`       | 建议 | 保护 `/-/auth`、`/-/status`、`/-/logout`                          |
| `MAX_UPLOAD_BYTES`  |    | 默认 16777216（16 MB）                                                    |
| `DOWNLOAD_MODE`     |    | `redirect`（默认）/ `proxy`                                       |
| `UPLOAD_HOST`       |    | 固定上传域名，跳过 `locateupload`；仅调试用                                 |
| `SUBREQUEST_BUDGET` |    | 默认 4，跟平台限制对齐                                                  |

### 4. 配路由

给函数绑一个路由（例如 `gw.example.com/*`），开启 HTTPS。`/-/auth` 也走同一个域名。

### 5. 走一次 OAuth（人工复制 code）

用 `redirect_uri=oob`，**不需要公网回调地址**，也不用在百度后台登记回调。

浏览器打开：

```
https://gw.example.com/-/auth?token=<ADMIN_TOKEN>
```

页面上两步：

1. 点「打开百度授权页」→ 登录百度账号 → 页面直接显示一段 `code`，点复制；
2. 回到刚才的页面，把 code 粘进输入框 → 提交。

提交后 access_token / refresh_token 写进 KV，页面显示到期时间。code 10 分钟有效、一次性。

没有浏览器也可以直接 curl：

```bash
curl "https://gw.example.com/-/code?token=<ADMIN_TOKEN>&code=<CODE>"
curl "https://gw.example.com/-/status?token=<ADMIN_TOKEN>"
```

token 到期前 600 秒会自动用 refresh_token 续期，不需要再进浏览器。

**已授权状态下 `/-/auth` 和 `/-/code` 都返回 403**：续期是函数自己做的，没有再走一遍授权的理由；留着这个口子只会让人以为要重新授权，也让别人有机会塞自己的 code 把授权换走。真要换账号或 refresh_token 报废时，先清 KV：

```bash
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" https://gw.example.com/-/logout
# 或者直接到 ESA 控制台删 KV 里 token 这个 key
```

清完 `/-/auth` 自然恢复成正常的授权页。临时想跳过这道拦截，带 `?force=1`——但**它只在配了 `ADMIN_TOKEN` 时才算数**，否则等于人人可绕过。

那个 403 页面上**只有文字说明，没有任何按钮或链接**：一个被顺手打开的页面就能把授权清掉，等于把 DoS 做成了可分享的 URL。清理动作只认显式 `POST /-/logout` 或控制台删 KV。

`ADMIN_TOKEN` 除了 `?token=`，也接受请求头，避免 token 进访问日志和 Referer：

```bash
curl -H "Authorization: Bearer <ADMIN_TOKEN>" https://gw.example.com/-/status
curl -H "X-Admin-Token: <ADMIN_TOKEN>" https://gw.example.com/-/debug
```

### 6. 出问题先看自检页

自检页默认**关闭**。排查问题时把环境变量 `DEBUG_MODE=1` 打开（认 `1/true/on/yes`），重启函数后访问：

```
https://gw.example.com/-/debug?token=<ADMIN_TOKEN>
```

`DEBUG_MODE` 关着时，`/-/debug`、`/-/debug/pan`、`/-/debug/meta`、`/-/debug/download`、`/-/debug/raw` 一律返回 404——不给探测者任何"这里有开关"的暗示。授权页 `/-/auth` 不受影响，永远可用。

两个开关是"与"关系：`DEBUG_MODE=1` 只是把路由放出来，还得配了 `ADMIN_TOKEN` 并带对凭据才给数据；只开 `DEBUG_MODE` 不配 `ADMIN_TOKEN` 一律 403。排完请把 `DEBUG_MODE` 关回去：这几个口能读对象元信息，`/-/debug/download` 甚至能把文件内容直接取回来。

它按顺序探 `kv.put` → `kv.get` → `kv.delete` → `token.read`，每步单独给结果；失败时把 EdgeKV 抛出的原始 message 和 `cause` 链一并打出来，并回显当前生效的 `KV_NAMESPACE`、`appRoot`、`redirectUri`、以及**构建版本 `build`**（确认线上跑的是哪一版，别拿旧包排查新问题）。

后端对不上账时，还有四个只读探针（同样要求 `ADMIN_TOKEN` 已配置且凭据正确）：

```
/-/debug/pan?key=probe/a.txt
/-/debug/meta?path=/apps/<app>/<bucket>/probe/a.txt&dlink=1&web=1
/-/debug/download?key=probe/a.txt&via=xpan&follow=2
/-/debug/raw?url=https://d.pcs.baidu.com/file/xxx&ua=client&range=bytes=0-9
```

| 探针 | 干什么 | 可用参数 |
| --- | --- | --- |
| `/-/debug/pan` | `meta(bucketDir)` / `meta(key)` / `meta(key,dlink=1)` / `list` 各一次，给原始 errno | `bucket`、`key` |
| `/-/debug/meta` | 只打一次 `method=meta`，**除 `path` 外的 query 全部原样透传给百度**，回 `fields` / `hasDlink` / 完整对象 | `path` + 任意百度参数 |
| `/-/debug/download` | 逐跳跟下载地址，返回每一跳的状态、主机、耗时、开头内容 | `via=dlink\|xpan\|all`、`ua=pan\|client`、`range`、`follow=0-2`、`sample=8-96`、`timeout` |
| `/-/debug/raw` | 单独打一个百度系 URL（含 302 后的真实文件地址），试 UA / Range；只允许 `*.baidu.com`、`*.baidupcs.com`、`*.bcebos.com` | `url` + 同上 |

三者的 `follow` 都会**手动**跟 302（不丢 UA），最多两跳——边缘函数单次只有 4 个子请求，`meta` 占 1 个，探测别贪。

`meta` 对不存在的路径有时**直接回 HTTP 404 且没有 JSON**，网关把它当"不存在"（404），不再冒 500。

线上所有走 KV 的请求同时 500，99% 是这两件事：

* 控制台没建同名存储空间，或名字和 `KV_NAMESPACE` 不一致（默认 `abdds_kv`，**大小写敏感**）；
* 函数与空间不在同一个阿里云账号下。

EdgeKV 的业务错误会被平台包成 `caught an error during running EdgeKV.put`，真正原因只在 `cause` 里——所以网关统一用 `describeError()` 把 cause 链拼出来再返回，不吞消息。

## 客户端配置

先用预签名或 s3api 验一下通不通：



```
export AWS_ACCESS_KEY_ID=abdds
export AWS_SECRET_ACCESS_KEY=<S3_SK>
S3="aws --endpoint-url https://gw.example.com --region esa"

$S3 s3api list-buckets
$S3 s3api put-object --bucket backup --key etc/nginx.conf --body ./nginx.conf
$S3 s3api head-object --bucket backup --key etc/nginx.conf
$S3 s3api list-objects-v2 --bucket backup --prefix etc/
$S3 s3 cp s3://backup/etc/nginx.conf ./restore.conf
```

aws cli 超过 8 MB 会自动转分片上传（本网关不支持），把它调高：



```
aws configure set default.s3.multipart_threshold 16MB
aws configure set default.s3.multipart_chunksize 16MB
```

或直接在 `~/.aws/config` 里写 `s3 = { "multipart_threshold": "16MB" }`。

rclone（默认 200 MB 才切片，正好）：



```
[abdds]
type = s3
provider = Other
access_key_id = abdds
secret_access_key = <S3_SK>
endpoint = https://gw.example.com
region = esa
```



```
rclone mkdir abdds:backup
rclone copy ./conf abdds:backup/etc -v
```

## 暴露面：每个口子的实际权限

| 路径 | 方法 | 没配 `ADMIN_TOKEN` 时 | 配了之后 |
| --- | --- | --- | --- |
| `/-/auth` | GET | 可用（首次授权必须能打开）；**已授权则 403** | 要凭据 |
| `/-/code` | GET/POST | 可用；**已授权则 403** | 要凭据；`?force=1` 才能覆盖 |
| `/-/status` | GET | 只回 `authorized`/`expires_at`，不吐桶名、appRoot | 要凭据，回完整配置 |
| `/-/logout` | POST | **403**（拒绝匿名清授权） | 要凭据 |
| `/-/debug*` | GET | **403**，而且还要 `DEBUG_MODE=1` 才不是 404 | 要凭据 + `DEBUG_MODE=1` |

几条明确的边界：

1. **危险口不接受"没配就等于开放"**：`/-/logout`、`/-/debug*`、`?force=1` 都要求 `ADMIN_TOKEN` 真的配了且凭据正确，没配直接 403，不会因为"忘了配"而变成匿名接口。
2. **只读口最小化**：`/-/status` 在没凭据时只回答"授没授权、什么时候到期"。
3. **清理授权不能靠打开一个页面**：`/-/auth` 的 403 页只有文字说明，没有任何表单/链接去调 `/-/logout`；清理只认显式 `POST`。
4. **`/-/` 页面统一带 `no-store` + `no-referrer` + `X-Frame-Options: DENY`**，避免 token 从 Referer 漏给百度、或页面被嵌进别人的 iframe 里点。
5. 剩下的真实风险就是 `ADMIN_TOKEN` 和 `S3_SK` 本身：`ADMIN_TOKEN` 泄露 ≈ 能换授权能清授权，`S3_SK` 泄露 ≈ 全盘读写。都当密码对待，别进 git、别截图。

还有一条没法在代码里堵：**首次授权前**（KV 里没有 token）任何知道 URL 的人都能塞自己的 code 把这台网关绑到他的网盘。所以先配好 `ADMIN_TOKEN` 再上线。

## 设计上的几个硬约束

**每次执行最多 4 个子请求。** 一个 PUT 要用掉 3 个（precreate → locateupload → 单步 upload），所以：



* 父目录用 isolate 级缓存记住，同目录第二次写入仍是 3 个；

* 新目录层级 ≥ 2 时，第一次会返回 `503 SlowDown`，第二次成功（S3 SDK 默认会重试 5xx，用户无感）；

* 目录被人在网盘 App 里删掉时，`-9` 会触发缓存整体失效 + 重建，不会卡死。

**不用分片。** 单步上传接口上限 2 GB，但本项目整包读进内存、还要算一次 MD5，默认放行 16 MB（`16777216`）。再往大调没有意义：边缘函数的 CPU 与内存先撑不住——纯 JS MD5 对 16 MB 也要几十毫秒 CPU，加上整包 buffer 与 `aws-chunked` 重组，基本贴着 100 ms / 单实例内存的红线。真要传大文件，换分片或换后端，别指望调这个值。

**下载默认 auto：先流式中转，不行退回 302。** 下载地址只有两条：`dlink`（要拼 `&access_token=`）和 xpan 源接口 `file?method=download`（带 token 请求，正常会 302 到真正的文件地址）。

* `auto`（默认）：函数带 `User-Agent: pan.baidu.com` 去取流，**手动**跟 302（`fetch` 自动跟随会把 UA 带丢，dlink 就 `31326` 命中防盗链），最多两跳；拿到就把字节流传给客户端，支持 Range。失败（非 200/206、网络错误）才退回 302，让客户端自己拉。
* `redirect`：直接 302，省一个子请求，但客户端 UA 得像 `pan.baidu.com`。
* `proxy`：只中转，失败直接报错，不退回。

`s3_handle` 已从候选里删掉：它指向 `bj.newbcs.bae.baidu.com`（bcs 内网域名），边缘侧连不通，实测把 `/-/debug/download` 直接拖成网关 504。

**预签名兼容两种内容哈希。** 预签名 URL 没有显式 `X-Amz-Content-Sha256` 时，不同客户端签的东西不一样：多数 S3 SDK 签 `UNSIGNED-PAYLOAD`，而 `@smithy/signature-v4` 的 `presign()` 签的是**空 body 的真实 sha256**（`e3b0c442…`）。校验时两种都试，第一种不匹配才补算第二次，所以两种客户端的预签名 URL 都能用。

**KV 是最终一致的。** 刚 `put` 进去的 key，立刻 `get` 会直接报 `namespace is not exists`（不是空间没建，是写入还在扩散）。实测扩散从几十秒到几分钟不等，`/-/debug` 隔一会儿重跑就会自己变绿。对应处理：

* 读失败重试 3 次（0 / 80 / 250 ms），过了就正常返回；
* 真过不去给 `503 ServiceUnavailable` + `Retry-After`，S3 客户端会自动重试，不会误报成 500 或"未授权"。

refresh\_token 单次有效，并发刷新时输的一方会读到 `invalid_grant`；代码会回读 KV，如果发现 access\_token 已被轮换就复用，避免误判成 "需要重新授权"。极端情况下（KV 延迟 > 700 ms）仍可能要求重新授权，属于已知取舍。

**ETag 优先用真实 MD5。** 百度 `meta`/`list` 的 `md5` 字段是**云端哈希**（doc.md 明确标注，实测也不是 32 位 hex，例如 `4f106d8f6ub55919507bb7bcff5beb74`），但 `block_list[0]` 是真实 MD5。所以：

* `PUT` 用本地算的 MD5；
* `HEAD` / `GET` 用 `block_list[0]`（`meta` 带 `blocks=1`），拿不到才退回云端哈希；
* `LIST` 因为 `listall` 不带 `blocks`，可能仍是云端哈希。

rclone 之类会先判断 ETag 是否像 MD5 再比对，所以备份校验能正常走。

**aws-chunked 只重组不验块签名。** `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` 的每块签名没有逐块校验，依赖 TLS 与请求头签名。这是为了压住 CPU 与代码量。

**对象列表顺序跟随网盘返回（按名字）。** S3 规范要求字典序，网盘 `list` 的 `order=name` 足够接近；分页 token 用原始游标，翻页不会漏项。

## 测试



```
npm test
```



* SigV4 用官方 `@smithy/signature-v4` 当 oracle 反向校验（header、presigned、篡改、时钟偏移、region 不匹配）；

* 端到端用假的百度网盘服务 + 假的 EdgeKV，覆盖 PUT/GET/HEAD/DELETE/List/DeleteObjects、503 未授权、子请求预算、目录被删、`%2F` 与空格 key、aws-chunked；
* 引导流程覆盖 `/-/auth` 页面、`/-/code` 的 GET/表单提交、粘贴整段回调 URL 的容错、ADMIN_TOKEN 鉴权、logout。

所有用例都是代码级模拟，另外有一套对已部署网关跑的真机冒烟：

```
ENDPOINT=https://s3-bdds.imhcg.cn S3_AK=... S3_SK=... REGION=esa node scripts/live.mjs
```

覆盖 ListBuckets / HeadBucket / PUT / HEAD / GET（含内容比对）/ 列表与 delimiter / 删除与删后 404 / 错误签名 / 错误 region / 分片 501 / **Range 206** / **预签名 URL 直连** / **中文与空格 key 往返**。`KEEP=1` 可保留测试对象，方便接着用 `/-/debug/*` 复查。

## 为什么下载不走 `meta?dlink=1`

想省子请求，最理想的是"路径 → dlink 一次搞定"，然后 302 甩给客户端。线上实测三种组合都拿不到 dlink：

```
&dlink=1 / &dlink=1&web=1 / &dlink=1&web=1&thumb=0   → hasDlink 全是 false（对象 41 个字段）
```

返回里有 `md5` / `block_list` / `s3_handle`，**唯独没有 `dlink`**——百度对这个 App 目录下的文件不给直链。所以下载地址只能退到 `file?method=download`（带 token，正常 302 到真正的文件地址，实测 302 落到 `*.baidupcs.com`，内容可取，UA 无关，Range 可用）。

想自己验证某个参数组合能不能拿到 dlink，用通用探针（query 原样透传给百度）：

```
/-/debug/meta?path=/apps/baidu_oss/baidu_oss/probe/a.txt&dlink=1&web=1
```

返回里 `hasDlink` 为 `true` 就说明这条路通，`read()` 会自动优先用它（代码里 `dlink` 永远排在 `xpan` 前面）。
