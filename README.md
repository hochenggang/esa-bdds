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

因此：**单个文件要小于&#x20;**`MAX_UPLOAD_BYTES`**（默认 8 MB）**，也别让 aws cli 触发分片（见下方 "客户端配置"）。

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
  bootstrap.js    /-/auth、/-/code、/-/status、/-/logout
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
| `MAX_UPLOAD_BYTES`  |    | 默认 8388608                                                    |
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
aws configure set default.s3.multipart_threshold 8MB
aws configure set default.s3.multipart_chunksize 8MB
```

或直接在 `~/.aws/config` 里写 `s3 = { "multipart_threshold": "8MB" }`。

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

## 设计上的几个硬约束

**每次执行最多 4 个子请求。** 一个 PUT 要用掉 3 个（precreate → locateupload → 单步 upload），所以：



* 父目录用 isolate 级缓存记住，同目录第二次写入仍是 3 个；

* 新目录层级 ≥ 2 时，第一次会返回 `503 SlowDown`，第二次成功（S3 SDK 默认会重试 5xx，用户无感）；

* 目录被人在网盘 App 里删掉时，`-9` 会触发缓存整体失效 + 重建，不会卡死。

**不用分片。** 单步上传接口上限 2 GB，但本项目整包读进内存，默认只放行 8 MB；要更大就调 `MAX_UPLOAD_BYTES`，同时注意边缘函数 CPU 100 ms 预算和网关 10 s 等待。

**下载是 302。** 百度 dlink 要求 `User-Agent: pan.baidu.com`，很多 S3 客户端会带自己的 UA，可能被 `31326` 拦。真遇到就把 `DOWNLOAD_MODE` 改成 `proxy`，由边缘函数带正确 UA 取流再回传（多 1 个子请求，支持 Range）。

**KV 是最终一致的。** refresh\_token 单次有效，并发刷新时输的一方会读到 `invalid_grant`；代码会回读 KV，如果发现 access\_token 已被轮换就复用，避免误判成 "需要重新授权"。极端情况下（KV 延迟 > 700 ms）仍可能要求重新授权，属于已知取舍。

**aws-chunked 只重组不验块签名。** `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` 的每块签名没有逐块校验，依赖 TLS 与请求头签名。这是为了压住 CPU 与代码量。

**对象列表顺序跟随网盘返回（按名字）。** S3 规范要求字典序，网盘 `list` 的 `order=name` 足够接近；分页 token 用原始游标，翻页不会漏项。

## 测试



```
npm test
```



* SigV4 用官方 `@smithy/signature-v4` 当 oracle 反向校验（header、presigned、篡改、时钟偏移、region 不匹配）；

* 端到端用假的百度网盘服务 + 假的 EdgeKV，覆盖 PUT/GET/HEAD/DELETE/List/DeleteObjects、503 未授权、子请求预算、目录被删、`%2F` 与空格 key、aws-chunked；
* 引导流程覆盖 `/-/auth` 页面、`/-/code` 的 GET/表单提交、粘贴整段回调 URL 的容错、ADMIN_TOKEN 鉴权、logout。

所有用例都是代码级模拟，**没有用真实账号跑过**。真机验证请在部署后执行上面的 `aws s3api` 命令。