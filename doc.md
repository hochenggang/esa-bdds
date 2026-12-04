# 百度网盘开放平台 API 参考（授权码模式 / 基础网盘服务）

> 本文档由官方开放平台文档整理而成，覆盖范围按接入需求裁剪：
>
> **只包含授权码模式（Authorization Code）鉴权**
>
>  \+ 基础网盘服务（用户信息、容量、文件列表、文件元信息、文件管理、上传、下载）+ 错误码。
> 整理时间：2026-12-04。官方文档随时更新，接口上线前的权限、配额类信息以控制台为准。
> 官方文档入口：
>
> [https://pan.baidu.com/union/doc/](https://pan.baidu.com/union/doc/)



***

## 目录



* [1. 快速索引](#1-快速索引)

* [2. 鉴权：授权码模式](#2-鉴权授权码模式)

* [3. 通用约定](#3-通用约定)

* [4. 错误码](#4-错误码)

* [5. 获取用户信息](#5-获取用户信息)

* [6. 获取网盘容量信息](#6-获取网盘容量信息)

* [7. 获取文件列表（list）](#7-获取文件列表list)

* [8. 递归获取文件列表（listall）](#8-递归获取文件列表listall)

* [9. 查询文件信息（meta /filemetas）](#9-查询文件信息meta--filemetas)

* [10. 管理文件（filemanager）](#10-管理文件filemanager)

* [11. 创建文件夹（create + isdir=1）](#11-创建文件夹create--isdir1)

* [12. 上传](#12-上传)

* [13. 下载](#13-下载)

* [14. 端到端最小实现流程](#14-端到端最小实现流程)

* [15. 枚举与字段速查](#15-枚举与字段速查)

* [16. 附录：实现检查清单](#16-附录实现检查清单)



***

## 1. 快速索引

### 1.1 接口总表



| #   | 能力                   | HTTP | 地址                                               | method / opera                     | 权限要点                    |
| --- | -------------------- | ---- | ------------------------------------------------ | ---------------------------------- | ----------------------- |
| A1  | 发起授权（取 code）         | GET  | `https://openapi.baidu.com/oauth/2.0/authorize`  | —（`response_type=code`）            | 回调地址需在控制台配置             |
| A2  | code 换 access\_token | GET  | `https://openapi.baidu.com/oauth/2.0/token`      | —（`grant_type=authorization_code`） | code 一次有效、10 分钟过期       |
| A3  | 刷新 access\_token     | GET  | `https://openapi.baidu.com/oauth/2.0/token`      | —（`grant_type=refresh_token`）      | refresh\_token 单次有效     |
| A3' | 刷新（新版 JSON 入口）       | POST | `https://pan.baidu.com/xpan/oauth/refreshtoken`  | —                                  | 同上，FAQ 中给出的写法           |
| U1  | 获取用户信息               | GET  | `https://pan.baidu.com/rest/2.0/xpan/nas`        | `method=uinfo`                     | 任意授权用户                  |
| U2  | 获取网盘容量               | GET  | `https://pan.baidu.com/api/quota`                | —                                  | 任意授权用户                  |
| F1  | 获取文件列表               | GET  | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=list`                      | `/apps/{appname}` 及授权范围 |
| F2  | 递归获取文件列表             | GET  | `https://pan.baidu.com/rest/2.0/xpan/multimedia` | `method=listall`                   | 仅 `/apps/{appname}`     |
| F3  | 单文件元信息               | GET  | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=meta`                      | `path` 方式               |
| F4  | 路径批量元信息              | POST | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=filemetas`                 | `target` JSON 数组        |
| F5  | fsids 批量元信息          | GET  | `https://pan.baidu.com/rest/2.0/xpan/multimedia` | `method=filemetas`                 | `fsids`，≤100 个          |
| F6  | 复制 / 移动 / 重命名 / 删除   | POST | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=filemanager` + `opera`     | `/apps/{appname}`       |
| F7  | 创建文件夹                | POST | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=create` + `isdir=1`        | 与上传「创建文件」同端点            |
| P1  | 预上传                  | POST | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=precreate`                 | 需上传权限                   |
| P2  | 获取上传域名               | GET  | `https://d.pcs.baidu.com/rest/2.0/pcs/file`      | `method=locateupload`              | `appid=250528` 固定       |
| P3  | 分片上传                 | POST | `https://{UPLOAD_HOST}/rest/2.0/pcs/superfile2`  | `method=upload`、`type=tmpfile`     | multipart/form-data     |
| P4  | 创建文件（合并分片）           | POST | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=create`                    | 三阶段参数须一致                |
| P5  | 单步上传（小文件）            | POST | `https://{UPLOAD_HOST}/rest/2.0/pcs/file`        | `method=upload`                    | ≤2 GB                   |
| D1  | 下载（源接口）              | GET  | `https://pan.baidu.com/rest/2.0/xpan/file`       | `method=download`                  | 需 `app_id`、`user_id`    |
| D2  | 下载（dlink 直链）         | GET  | `{dlink}&access_token=...`                       | —                                  | UA 必须 `pan.baidu.com`   |

### 1.2 三条调用主干



```
授权链：/authorize → 回调拿 code → /token（code→access_token+refresh_token）→ 过期用 refresh_token 换新
读文件：list / listall（目录遍历）→ fs_id 或 path → meta / filemetas（含 dlink）
写文件：precreate → locateupload 取上传域名 → superfile2 逐片上传 → create 合并
```



***

## 2. 鉴权：授权码模式

来源：[https://pan.baidu.com/union/doc/ 使用入门 / 接入授权 / 授权码模式 /](https://pan.baidu.com/union/doc/使用入门/接入授权/授权码模式/)、[https://pan.baidu.com/union/doc/ 使用入门 / 接入授权 /faq/](https://pan.baidu.com/union/doc/使用入门/接入授权/faq/)

### 2.1 模式定位



* 授权码模式（Authorization Code）**适用于有服务端的应用**：AppKey/SecretKey 保存在服务端，不下发到客户端。

* 应用在拿到用户授权码 `code` 后，用 `code` 换取 `access_token`，之后所有网盘 API 都以 `access_token` 鉴权。

* `scope` 固定为 `basic,netdisk`，缺了 `netdisk` 会导致 `-6` 身份验证失败。

### 2.2 关键生命周期（务必先看）



| 对象              | 有效期                               | 是否可重复使用   | 失效 / 注意                                                |
| --------------- | --------------------------------- | --------- | ------------------------------------------------------ |
| `code`          | 10 分钟                             | **仅一次**   | 用过即废；重复使用会失败                                           |
| `access_token`  | 30 天（以 `expires_in` 为准，2592000 秒） | 可反复使用直到过期 | 过期用 refresh\_token 换新；换新后有效期仍是 30 天                    |
| `refresh_token` | 10 年                              | **单次有效**  | 每次刷新都会返回新的 refresh\_token，必须覆盖保存旧值                     |
| 授权关系            | —                                 | —         | 用户解除授权 / 重新授权 → 旧的 access\_token 与 refresh\_token 同时失效 |

刷新失败的处理原则（官方明确）：



* 刷新请求**只要返回失败，旧的&#x20;**`refresh_token`**&#x20;就已失效**，此时必须重新走授权流程，**不能拿旧 refresh\_token 循环重试**。

* `refresh_token` 用一次就换一个，下一次刷新必须使用**上一次刷新响应里的** `refresh_token`。

* 不需要 "定时不停刷新"，按需刷新即可。

### 2.3 授权时序



```
开发者客户端            开发者服务端               百度 OAuth 服务器
     │  1. 选择百度账号登录   │                          │
     │──────────────────────▶│                          │
     │                       │ 2. 请求授权码 code        │
     │                       │─────────────────────────▶│
     │ 3. 返回授权页面        │                          │
     │◀──────────────────────┼──────────────────────────│
     │ 4. 用户登录并同意授权   │                          │
     │───────────────────────┼─────────────────────────▶│
     │                       │ 5. 回调带回 code          │
     │                       │◀─────────────────────────│
     │                       │ 6. code 换 access_token  │
     │                       │─────────────────────────▶│
     │                       │ 7. 返回 access_token     │
     │                       │◀─────────────────────────│
```

### 2.4 第一步：发起授权，取 code



```
GET https://openapi.baidu.com/oauth/2.0/authorize
    ?response_type=code
    &client_id={AppKey}
    &redirect_uri={授权回调地址}
    &scope=basic,netdisk
    &state={随机串}            # 建议传，防 CSRF
    &device_id={AppID}         # 仅硬件应用必选
```



| 参数                    | 类型     | 必选 | 说明                                                 |
| --------------------- | ------ | -- | -------------------------------------------------- |
| `response_type`       | string | M  | 固定 `code`                                          |
| `client_id`           | string | M  | 应用的 **AppKey**（不是 AppID）                           |
| `redirect_uri`        | string | M  | 授权回调地址，必须与控制台「安全设置」里配的完全一致                         |
| `scope`               | string | M  | 固定 `basic,netdisk`                                 |
| `device_id`           | string | O  | AppID；**硬件应用接入时为必选**                               |
| `display`             | string | O  | 授权页展示样式                                            |
| `state`               | string | O  | 回调时原样带回，用于防 CSRF / 关联会话                            |
| `qrcode`              | int    | O  | 传 `1` 时以二维码方式登录                                    |
| `qrloginfrom`         | string | O  | 仅在 `qrcode=1` 时有效：`watch`/`tv`/`kindle`/`speakers` |
| `qrcodeW` / `qrcodeH` | int    | O  | 仅在 `qrcode=1` 时有效，二维码宽 / 高                         |
| `force_login`         | int    | O  | 传 `1` 强制输入账号密码，不读 Cookie 登录态                       |

用户同意后，百度会把页面跳转到：



```
{redirect_uri}/?code=CODE&state=STATE
```

服务端从回调 URL 里取 `code`（若 `redirect_uri` 填 `oob`，则 code 由人工 / 剪贴板传入，适合本地脚本调试）。

### 2.5 第二步：code 换 access\_token



```
GET https://openapi.baidu.com/oauth/2.0/token
    ?grant_type=authorization_code
    &code={CODE}
    &client_id={AppKey}
    &client_secret={SecretKey}
    &redirect_uri={与上一步完全一致的地址}
```



| 参数              | 类型     | 必选 | 说明                      |
| --------------- | ------ | -- | ----------------------- |
| `grant_type`    | string | M  | 固定 `authorization_code` |
| `code`          | string | M  | 上一步拿到的授权码，一次性、10 分钟过期   |
| `client_id`     | string | M  | AppKey                  |
| `client_secret` | string | M  | SecretKey               |
| `redirect_uri`  | string | M  | **必须与取 code 时传的一致**     |

响应：



```
{
  "expires_in": 2592000,
  "refresh_token": "122.2959fe0...DbEWAW",
  "access_token": "121.fd4b4277...LPOBOA",
  "session_secret": "",
  "session_key": "",
  "scope": "basic netdisk"
}
```



| 字段              | 类型     | 说明                           |
| --------------- | ------ | ---------------------------- |
| `access_token`  | string | 调用网盘 API 的凭证                 |
| `expires_in`    | int    | 有效期（秒），一般 2592000 = 30 天     |
| `refresh_token` | string | 用于刷新，有效期 10 年                |
| `scope`         | string | 用户实际授权范围（形如 `basic netdisk`） |

### 2.6 第三步：刷新 access\_token

官方文档给出两种写法，等价：

写法一（授权码模式页面）：



```
GET https://openapi.baidu.com/oauth/2.0/token
    ?grant_type=refresh_token
    &refresh_token={上一次返回的 refresh_token}
    &client_id={AppKey}
    &client_secret={SecretKey}
```

写法二（FAQ 页面，JSON body）：



```
POST https://pan.baidu.com/xpan/oauth/refreshtoken
Content-Type: application/json

{
  "client_id": "{AppKey}",
  "client_secret": "{SecretKey}",
  "refresh_token": "{上一次返回的 refresh_token}"
}
```

响应字段与换 token 时一致（`access_token`、`expires_in`、`refresh_token`、`scope`）。

### 2.7 token 失效场景与对应动作



| 场景                        | 表现                        | 动作                              |
| ------------------------- | ------------------------- | ------------------------------- |
| 超过 30 天                   | `20016` access\_token 已过期 | 用 refresh\_token 刷新             |
| 用户解除授权 / 重新授权             | `20017` access\_token 无效  | **重新走授权流程**，不要刷新                |
| scope 缺 netdisk /token 无效 | `-6` 身份验证失败               | 先确认 `scope=basic,netdisk`，再重新授权 |
| token 校验不通过               | `31045`                   | 检查是否过期、授权时是否勾选网盘权限              |
| 本地脏数据（旧配置 / 旧库里的 token）   | 长时间 `-6`/`20017`          | 清理持久化记录，重新授权                    |

### 2.8 无效 token 自查与修复清单（官方 FAQ 提炼）

自查



1. 用 `/rest/2.0/xpan/nas?method=uinfo` 验证单个 token，返回 `-6` 即失效。

2. 日志**按 token 维度**聚合失败次数：正常一个 token 失效只应产生 1\~2 次失败（触发刷新）后归零；单 token 失败数百上千次说明重试链路没熔断。

3. 看实例维度分布：某台机器只有鉴权失败、没有成功请求，通常是它加载了失效 token 且从未更新。

4. 看速率是否退避：恒定速率（如每分钟 200+ 次）持续数小时 = 死循环。

修复



1. 鉴权类 4xx 与可重试错误分开处理，**鉴权失败不进重试队列**。

2. 单 token 连续鉴权失败达阈值（建议 3 次）即熔断 / 降级，停止向平台发请求。

3. 刷新成功后新 `refresh_token` **先落盘再使用**。

4. 同一用户的刷新**串行化**，避免并发刷新互相作废。

5. 刷新失败或用户已解除授权 → 删除 token 记录并提示重新授权，不要继续重试。

6. 定时任务（相册同步、文件轮询）在 token 失效时**换新 token 再请求**，不要逐文件继续打。

7. 监控 token 刷新成功率与鉴权失败量。

### 2.9 授权相关坑点（FAQ 摘要）



| 问题                           | 结论                                                            |
| ---------------------------- | ------------------------------------------------------------- |
| `redirect_uri_mismatch`      | ① 回调地址配置后 **1 小时**才生效；② 核对控制台「应用详情 → 安全设置」里的 OAuth 回调地址是否完全一致 |
| 回调地址能用本地 / 内网地址吗             | **不能**，必须是可公网访问的地址                                            |
| 只想拿授权二维码图片，不跳百度页面            | 不支持，出于账号安全只能在百度页面完成登录授权                                       |
| 想用账号密码直接调接口                  | 不支持，同上                                                        |
| 有没有 "注销 / 退出登录" 接口           | 没有。用户在网盘端「设置 → 帐号管理 → 授权管理 → 解除授权」自行解除                        |
| 能否把 access\_token 分发给多个客户端下载 | 不推荐，属于 token 泄漏，他人可用该 token 操作网盘内容                            |
| 拿 token 后传到的是谁的网盘            | 是**授权用户**的网盘，不是开发者的网盘                                         |
| 怎么区分是哪个用户授权的                 | 请求 `uinfo`，用返回的 `uk` 唯一标识用户                                   |



***

## 3. 通用约定

### 3.1 请求头

几乎所有网盘接口都要求：



```
User-Agent: pan.baidu.com
```

不设置（或用自定义 UA）会在下载 / 上传环节触发 `31326 命中防盗链`。钉死这一条能省掉大量玄学问题。

### 3.2 统一错误结构

失败时 Response Body 为：



```
{
  "errno": -6,
  "errmsg": "Invalid Bduss",
  "request_id": "8889392513333350895"
}
```



| 字段           | 类型         | 说明              |
| ------------ | ---------- | --------------- |
| `errno`      | int/string | 业务错误码，`0` = 成功  |
| `errmsg`     | string     | 错误描述            |
| `request_id` | string     | 请求 ID，排查问题时报给平台 |

注意：



* 同一数字错误码可能在多个业务中出现，含义不完全统一，要结合接口上下文判断。

* 偶发错误优先重试；鉴权类错误不要重试。

* 部分接口会返回 `errno` 之外的外层包装（如列表 / 下载的 `data.error_code`、`show_msg`、`newno`），要按接口各自的响应表解析。

### 3.3 目录与路径规则



* 第三方应用在用户网盘里**只能拥有一个目录**：`/apps/{申请接入时填写的产品名称}`。

* 用户侧看到的是：`/我的应用数据/{appname}`（软件应用）、`/我的硬件数据/{appname}`（硬件应用）。文档里出现 `/apps` 一律指前者。

* 路径一律是**以&#x20;**`/`**&#x20;开头的绝对路径**；含中文或特殊字符时**必须 URL 编码**（`%2F%E6%B5%8B...`）。

* 越界访问 `path` 会返回 `20020 路径不在允许的访问范围内` / `-7 无权访问` / `20011`（下载场景）。

### 3.4 分页

两套分页语义，别混用：



| 接口                            | 分页参数                                 | 翻页规则                                                                             |
| ----------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| `file?method=list`            | `start` + `limit`（另有 `page` + `num`） | `start` 从 0 递增；`limit` 默认 1000，建议 ≤1000                                          |
| `multimedia?method=listall`   | `start` + `limit`（默认 1000，上限 10000）  | 返回 `has_more=1` 时，**用响应里的&#x20;**`cursor`**&#x20;作为下一次&#x20;**`start`，不要自己按固定步长加 |
| `multimedia?method=filemetas` | `fsids`                              | 一次最多 100 个 fs\_id                                                                |

### 3.5 频控



* 平台只对**异常行为**限流，正常使用不受影响。

* 已知明确数值：`listall` 建议不超过 **8\~10 次 / 分钟**，超了返回 `31034`。

* 其他接口命中频控同样是 `31034`，退避后重试。



***

## 4. 错误码

来源：[https://pan.baidu.com/union/doc/ 平台简介 / 错误码 /](https://pan.baidu.com/union/doc/平台简介/错误码/)

### 4.1 常见错误码（高频，先看这张）



| errno                           | 含义                   | 处理                                 |
| ------------------------------- | -------------------- | ---------------------------------- |
| `0`                             | 成功                   | —                                  |
| `-1`                            | 权益已过期                | 检查付费权益                             |
| `-3` / `-9` / `31066` / `31190` | 文件不存在                | 检查路径 / 参数是否一致                      |
| `-6`                            | 身份验证失败               | token 有效性、授权是否成功、scope 是否含 netdisk |
| `-7`                            | 文件或目录名错误或无权访问        | 检查路径与授权范围                          |
| `-8` / `31061`                  | 文件或目录已存在             | 用 `rtype` / `ondup` 控制冲突策略         |
| `-10`                           | 云端容量已满               | 清理空间                               |
| `2` / `31023`                   | 参数错误                 | 必选参数、参数位置（query vs body）、取值        |
| `10`                            | 创建文件失败 / 转存文件已存在     | 核对分片是否传全、三阶段参数是否一致                 |
| `111`                           | 有其他异步任务正在执行          | 稍后重试                               |
| `20011`                         | 应用审核中，仅限前 10 个授权用户测试 | 完成上线审核                             |
| `20012`                         | 访问超限，触发限流            | 检查是否过审、调用频率                        |
| `20013`                         | 权限不足，应用无该接口权限        | 上线审核时申请接口权限                        |
| `20015`                         | 应用已失效                | 检查应用是否被删除                          |
| `20016`                         | access\_token 已过期    | 刷新                                 |
| `20017`                         | access\_token 无效     | 重新授权                               |
| `20020`                         | 路径不在允许访问范围           | 检查 path 是否在 `/apps/{appname}`      |
| `20022`                         | 路径参数格式不正确            | 按示例传参                              |
| `20023`                         | 缺少必需的路径参数            | 补 path                             |
| `31024`                         | 没有访问 / 上传权限          | 检查授权方式、申请上传权限                      |
| `31034`                         | 命中接口频控               | 退避重试                               |
| `31045`                         | access\_token 验证未通过  | 检查过期、是否勾选网盘权限                      |
| `31062` / `31064`               | 文件名无效 / 上传路径错误       | 特殊字符、`/apps/{appname}` 绝对路径        |
| `31190`                         | 文件不存在（分片场景）          | 查 block\_list、分片是否传全、size 是否一致     |
| `31299`                         | 第一个分片小于 4 MB         | 非末片须达到分片大小                         |
| `31326`                         | 命中防盗链                | 确认 `User-Agent: pan.baidu.com`     |
| `31355`                         | 参数异常（uploadid 相关）    | 与 precreate 返回的 uploadid 对齐        |
| `31360`                         | 下载链接过期               | 重新取 dlink                          |
| `31362`                         | 签名错误                 | dlink 必须完整保留，不可截断                  |
| `31363`                         | 分片缺失                 | 分片是否传全、内容 / 大小是否正确                 |
| `31364`                         | 超出分片大小限制             | 按身份限制调整分片大小                        |
| `31365`                         | 文件总大小超限              | 见 [12.1 大小限制](#121-上传能力与限制)        |
| `42213`                         | 共享目录鉴权失败             | 共享目录权限、path 是否正确                   |
| `42214`                         | 文件基础信息查询失败           | fs\_id 是否存在、是否有权限                  |
| `42905`                         | 查询用户名失败              | 可重试                                |

### 4.2 公共错误码全表



| errno | 描述                             | 排查方向                                   |
| ----- | ------------------------------ | -------------------------------------- |
| -1    | 权益已过期                          | 权益已过期                                  |
| -3    | 文件不存在                          | 文件不存在                                  |
| -6    | 身份验证失败                         | token 有效性 / 授权是否成功 /scope/ 参考鉴权 FAQ    |
| -7    | 文件或目录名错误或无权访问                  | 名称有误                                   |
| -8    | 文件或目录已存在                       | —                                      |
| -9    | 文件或目录不存在                       | —                                      |
| 0     | 请求成功                           | —                                      |
| 2     | 参数错误                           | 必选参数、参数位置、参数值                          |
| 6     | 不允许接入用户数据                      | 建议 10 分钟后再让用户授权重试                      |
| 10    | 转存文件已经存在                       | —                                      |
| 11    | 用户不存在（uid 不存在）                 | —                                      |
| 12    | 批量转存出错                         | 源与目的是否同一 uid                           |
| 111   | 有其他异步任务正在执行                    | 稍后重试                                   |
| 133   | 播放广告                           | 稍后重试                                   |
| 255   | 转存数量太多                         | 减少数量                                   |
| 2131  | 该分享不存在                         | 检查 tag 是否为空文件夹                         |
| 20011 | 应用审核中，仅限前 10 个完成 OAuth 授权的用户测试 | 完成上线审核                                 |
| 20012 | 访问超限，调用次数已达上限，触发限流             | 是否过审、调用频率                              |
| 20013 | 权限不足，当前应用无接口权限                 | 过审、申请接口权限                              |
| 20015 | 该应用已失效，暂不支持访问                  | 检查应用是否删除                               |
| 20016 | access\_token 已过期              | 刷新或重新获取                                |
| 20017 | access\_token 无效               | 重新授权                                   |
| 20020 | 路径不在允许的访问范围内                   | 检查 path 是否在授权路径内                       |
| 20021 | 无法获取应用名称                       | 检查应用 id                                |
| 20022 | 路径参数格式不正确                      | 按示例传参                                  |
| 20023 | 缺少必需的路径参数                      | 补 path                                 |
| 31023 | 参数错误                           | 必选参数、位置、取值                             |
| 31024 | 没有访问权限                         | 检查授权应用方式                               |
| 31034 | 命中接口频控                         | 控制频率                                   |
| 31045 | access\_token 验证未通过            | 是否过期、是否勾选网盘权限                          |
| 31061 | 文件已存在                          | —                                      |
| 31062 | 文件名无效                          | 检查特殊字符                                 |
| 31064 | 上传路径错误                         | 绝对路径 `/apps/{产品名称}`                    |
| 31066 | 文件名不存在                         | 文件是否存在、路径是否传错                          |
| 31190 | 文件不存在                          | block\_list？分片是否传完？size 与实际 / 预上传是否一致？ |
| 31299 | 第一个分片的大小小于 4MB                 | 应等于 4MB                                |
| 31301 | 非音视频文件                         | 文件类型                                   |
| 31304 | 视频格式不支持播放                      | —                                      |
| 31326 | 命中防盗链                          | 请求是否合理、UA 是否正常                         |
| 31338 | 当前视频码率太高暂不支持流畅播放               | 建议下载后播放                                |
| 31339 | 非法媒体文件                         | 检查视频内容                                 |
| 31341 | 视频正在转码                         | 可重新请求                                  |
| 31346 | 视频转码失败                         | 文件是否为正常视频                              |
| 31347 | 当前视频太长，暂不支持在线播放                | 建议下载后播放                                |
| 31355 | 参数异常                           | uploadid 是否与 precreate 一致              |
| 31360 | url 过期                         | 重新获取                                   |
| 31362 | 签名错误                           | 链接地址是否完整                               |
| 31363 | 分片缺失                           | 分片是否全部上传、内容 / 大小是否正确                   |
| 31364 | 超出分片大小限制                       | 以 4MB 为参考上限，按身份调整                      |
| 31365 | 文件总大小超限                        | 普通 4GB / 会员 10GB / 超会 20GB             |
| 31649 | 字幕不存在                          | —                                      |
| 42202 | 文件个数超过相册容量上限                   | —                                      |
| 42203 | 相册不存在                          | —                                      |
| 42210 | 部分文件添加失败                       | —                                      |
| 42211 | 获取图片分辨率失败                      | —                                      |
| 42212 | 共享目录文件上传者信息查询失败                | —                                      |
| 42213 | 共享目录鉴权失败                       | 无共享目录权限                                |
| 42214 | 获取文件详情失败                       | —                                      |
| 42905 | 查询用户名失败                        | 可重试                                    |
| 50002 | 播单 id 不存在                      | 获取正确的播单 id                             |

### 4.3 硬件接入错误码（软件应用可忽略）



| errno         | 描述                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 45047         | 该应用不是硬件应用（应用类型是否选了硬件）                                                                                                                                                    |
| 45048         | 当前状态不支持修改硬件信息（是否已生成 device\_type 或审核中）                                                                                                                                   |
| 45049 / 45050 | 请先完整填写硬件产品信息（后再提交上线审核）                                                                                                                                                   |
| 45051         | 该应用已生成 device\_type                                                                                                                                                      |
| 45053         | 该字段标识已存在                                                                                                                                                                 |
| 45054         | 字段标识为系统保留字（`connect_secret`,`device_id`,`device_sn`,`device_storage`,`device_name`,`uid`,`device_type`,`dms_type`,`device_version`,`device_addr`,`appid`,`access_token`） |
| 45055         | 专属字段最多添加 10 个                                                                                                                                                            |
| 45057         | 该产品系列名称已被使用                                                                                                                                                              |
| 45059         | 请先生成设备标识后再提交上线审核                                                                                                                                                         |
| 45060         | 请先在基础信息里选择硬件分类                                                                                                                                                           |

### 4.4 授权 & 登录相关错误码

官方指向百度 OAuth 附录：[https://openauth.baidu.com/doc/appendix.html#\_4-openapi 错误码列表](https://openauth.baidu.com/doc/appendix.html#_4-openapi错误码列表)，本页未内联展开。实践中以 `-6`、`20016`、`20017`、`31045` 为主。



***

## 5. 获取用户信息

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 获取用户信息 / 获取用户信息 /](https://pan.baidu.com/union/doc/基础网盘服务/获取用户信息/获取用户信息/)

用途：拿账号名、头像、会员类型、`uk`（唯一用户标识，做用户区分就靠它）。



| 项目          | 内容                                        |
| ----------- | ----------------------------------------- |
| HTTP Method | `GET`                                     |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/nas` |
| 固定参数        | `method=uinfo`                            |

请求参数



| 参数             | 类型     | 必填 | 说明                           |
| -------------- | ------ | -- | ---------------------------- |
| `method`       | string | 是  | 固定 `uinfo`                   |
| `access_token` | string | 是  | 鉴权                           |
| `vip_version`  | string | 否  | 传 `v2` 时返回用户**实际身份**（会员口径校正） |

响应参数



| 字段             | 类型     | 说明                                                                  |
| -------------- | ------ | ------------------------------------------------------------------- |
| `errno`        | int    | `0` 成功                                                              |
| `errmsg`       | string | 描述                                                                  |
| `request_id`   | string | 请求 ID                                                               |
| `baidu_name`   | string | 百度账号                                                                |
| `netdisk_name` | string | 网盘账号                                                                |
| `avatar_url`   | string | 头像地址                                                                |
| `vip_type`     | int    | 旧口径：0 普通 / 1 普通会员 / 2 超级会员；`vip_version=v2` 时：0 普通 / 1 VIP / 2 SVIP |
| `uk`           | int    | 用户 ID                                                               |

示例



```
r = requests.get(
    "https://pan.baidu.com/rest/2.0/xpan/nas",
    params={"method": "uinfo", "access_token": TOKEN, "vip_version": "v2"},
    headers={"User-Agent": "pan.baidu.com"},
    timeout=30,
).json()
# {"avatar_url": "...", "baidu_name": "...", "netdisk_name": "...",
#  "errno": 0, "errmsg": "succ", "request_id": "...", "uk": 208281036, "vip_type": 2}
```

注意



1. 换头像后**头像地址不变**，图片数秒内同步；未更新先查本地 / 浏览器缓存。

2. 专属错误码：`42905` 查询用户名失败，可重试。



***

## 6. 获取网盘容量信息

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 获取网盘容量信息 /](https://pan.baidu.com/union/doc/基础网盘服务/获取网盘容量信息/)



| 项目          | 内容                                |
| ----------- | --------------------------------- |
| HTTP Method | `GET`                             |
| URL         | `https://pan.baidu.com/api/quota` |

请求参数



| 参数             | 类型     | 必填 | 说明                  |
| -------------- | ------ | -- | ------------------- |
| `access_token` | string | 是  | 鉴权                  |
| `checkfree`    | int    | 否  | `1` 检查免费容量信息，默认 `0` |
| `checkexpire`  | int    | 否  | `1` 检查过期信息，默认 `0`   |

响应参数



| 字段           | 类型     | 说明          |
| ------------ | ------ | ----------- |
| `errno`      | int    | `0` 成功      |
| `request_id` | uint64 | 请求 ID       |
| `total`      | int    | 总空间（字节）     |
| `used`       | int    | 已用（字节）      |
| `free`       | int    | 免费容量（字节）    |
| `expire`     | bool   | 7 天内是否有容量到期 |

示例



```
{ "errno": 0, "total": 2205465706496, "free": 1518811817586,
  "request_id": 4890482559098510375, "expire": false, "used": 686653888910 }
```

注意：`total`/`used`/`free` 是字节，展示时要自己换算；`free` 只在 `checkfree=1` 时有意义。



***

## 7. 获取文件列表（list）

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 获取文件信息 / 获取文件列表 /](https://pan.baidu.com/union/doc/基础网盘服务/获取文件信息/获取文件列表/)

用途：列出指定目录下的文件与子目录，支持排序、分页、只取文件夹、Web 展示字段。



| 项目          | 内容                                         |
| ----------- | ------------------------------------------ |
| HTTP Method | `GET`                                      |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数        | `method=list`                              |

请求参数



| 参数             | 类型     | 必填 | 说明                                                         |
| -------------- | ------ | -- | ---------------------------------------------------------- |
| `method`       | string | 是  | 固定 `list`                                                  |
| `access_token` | string | 是  | 鉴权                                                         |
| `dir`          | string | 否  | 目录绝对路径，默认 `/`；**含中文需 URL 编码**                              |
| `num`          | int    | 否  | 每页条数（与 `page` 配合）                                          |
| `page`         | int    | 否  | 页码                                                         |
| `order`        | string | 否  | 排序字段：`name`（默认）/ `time`（修改时间）/ `size`（大小）；按字符串比较，剧集排序需自行处理 |
| `desc`         | int    | 否  | `1` 降序；排序对象是**当前目录全部文件**，不是当前分页                            |
| `start`        | int    | 否  | 起始位置，从 0 开始                                                |
| `limit`        | int    | 否  | 查询数目，默认 1000，建议 ≤1000                                      |
| `web`          | int    | 否  | `1` 时返回 `dir_empty` 与缩略图 `thumbs`                          |
| `folder`       | int    | 否  | `1` 只返回文件夹，且条目**只有&#x20;**`path`**&#x20;字段**               |
| `showempty`    | int    | 否  | `1` 返回 `dir_empty`                                         |
| `channel`      | string | 否  | 渠道标识                                                       |
| `clienttype`   | string | 否  | 客户端类型                                                      |
| `app_id`       | string | 否  | 应用 ID                                                      |

响应参数（关键字段）



| 字段                                                                           | 类型         | 说明                                             |
| ---------------------------------------------------------------------------- | ---------- | ---------------------------------------------- |
| `errno`                                                                      | int        | `0` 成功                                         |
| `request_id`                                                                 | uint64     | 请求 ID                                          |
| `guid` / `guid_info`                                                         | int/string | 一般 0 / 空                                       |
| `list[]`                                                                     | array      | 文件或目录列表                                        |
| `list[].fs_id`                                                               | uint64     | 文件唯一 ID                                        |
| `list[].path`                                                                | string     | 绝对路径                                           |
| `list[].server_filename`                                                     | string     | 文件名                                            |
| `list[].size`                                                                | uint       | 字节（目录为 0）                                      |
| `list[].isdir`                                                               | uint       | `0` 文件，`1` 目录                                  |
| `list[].category`                                                            | uint       | 1 视频 / 2 音频 / 3 图片 / 4 文档 / 5 应用 / 6 其他 / 7 种子 |
| `list[].md5`                                                                 | string     | **云端哈希，不是文件真实 MD5**，仅文件条目有                     |
| `list[].server_mtime` / `server_ctime`                                       | uint       | 服务端修改 / 创建时间（Unix 秒）                           |
| `list[].local_mtime` / `local_ctime`                                         | uint       | 客户端记录的修改 / 创建时间                                |
| `list[].dir_empty`                                                           | int        | `web=1` 且为目录：`0` 有子项，`1` 无                     |
| `list[].thumbs`                                                              | object     | `web=1` 且为图片时返回 3 个尺寸 URL（**有时效性**）            |
| `list[].privacy` / `unlist` / `share` / `empty` / `oper_id` / `server_atime` | —          | 辅助状态字段                                         |

接口错误码



| errno | 含义        | 处理                     |
| ----- | --------- | ---------------------- |
| `0`   | 成功        | 按 `start + limit` 继续分页 |
| `-7`  | 文件或目录无权访问 | 检查授权、目录范围、`dir`        |
| `-9`  | 文件或目录不存在  | 检查绝对路径与 URL 编码         |

示例



```
r = requests.get(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "list", "dir": "/apps/<APP_NAME>", "order": "time",
            "start": 0, "limit": 100, "web": 1, "folder": 0,
            "desc": 1, "access_token": TOKEN},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
for item in r.get("list", []):
    print(item["isdir"], item["path"], item.get("size"))
```

注意



1. `folder=1` 时只能拿到 `path`，别指望 `fs_id`/`size`。

2. 缩略图地址有有效期，且只有 `web=1` 才返回。

3. `start` 从 0 开始，和 `limit` 一起控制分页。



***

## 8. 递归获取文件列表（listall）

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 获取文件信息 / 递归获取文件列表 /](https://pan.baidu.com/union/doc/基础网盘服务/获取文件信息/递归获取文件列表/)

用途：一次拿到某目录下**深层**的所有文件（`recursion=1`），适合做全量扫描 / 同步。



| 项目          | 内容                                               |
| ----------- | ------------------------------------------------ |
| HTTP Method | `GET`                                            |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/multimedia` |
| 固定参数        | `method=listall`                                 |

请求参数



| 参数             | 类型     | 必填 | 说明                                                                     |
| -------------- | ------ | -- | ---------------------------------------------------------------------- |
| `method`       | string | 是  | 固定 `listall`                                                           |
| `access_token` | string | 是  | 鉴权                                                                     |
| `path`         | string | 是  | 目录绝对路径，**仅支持&#x20;**`/apps/{appname}`**&#x20;下**；中文需 URL 编码            |
| `recursion`    | int    | 否  | `1` 递归，默认 `0`                                                          |
| `order`        | string | 否  | `name`（默认）/ `time` / `size`（目录无大小）                                     |
| `desc`         | int    | 否  | `1` 降序，默认 `0`                                                          |
| `start`        | int    | 否  | 起点；`has_more=1`**&#x20;时用响应&#x20;**`cursor`**&#x20;作为下次&#x20;**`start` |
| `limit`        | int    | 否  | 默认 1000，上限 10000，建议 ≤1000                                              |
| `ctime`        | int    | 否  | 只返回创建时间大于该时间戳的文件（增量同步用）                                                |
| `mtime`        | int    | 否  | 只返回修改时间大于该时间戳的文件                                                       |
| `web`          | int    | 否  | `1` 返回缩略图地址                                                            |
| `device_id`    | string | 否  | 设备 ID，硬件设备必传                                                           |

响应参数



| 字段           | 类型     | 说明                                                                                                                                                                     |
| ------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errno`      | int    | `0` 成功                                                                                                                                                                 |
| `errmsg`     | string | 成功通常 `succ`                                                                                                                                                            |
| `request_id` | string | 请求 ID                                                                                                                                                                  |
| `has_more`   | int    | `1` 还有下一页                                                                                                                                                              |
| `cursor`     | int    | 下一页起点（`has_more=1` 时）                                                                                                                                                  |
| `list[]`     | array  | 文件列表，字段同 [7. list](#7-获取文件列表list)（`fs_id`/`path`/`server_filename`/`size`/`md5`/`category`/`isdir`/`server_ctime`/`server_mtime`/`local_ctime`/`local_mtime`/`thumbs`） |

接口错误码



| errno   | 含义       | 处理                         |
| ------- | -------- | -------------------------- |
| `42213` | 没有共享目录权限 | 检查授权与 path 范围              |
| `31034` | 命中频控     | **建议 ≤8\~10 次 / 分钟**，退避后重试 |
| `31066` | 文件不存在    | 检查 path 与 URL 编码           |

示例（正确翻页）



```
start, out = 0, []
while True:
    r = requests.get(
        "https://pan.baidu.com/rest/2.0/xpan/multimedia",
        params={"method": "listall", "access_token": TOKEN,
                "path": "/apps/<APP_NAME>", "recursion": 1,
                "start": start, "limit": 1000, "web": 0},
        headers={"User-Agent": "pan.baidu.com"}, timeout=60,
    ).json()
    out += r.get("list", [])
    if not r.get("has_more"):
        break
    start = r["cursor"]      # 不要用 start + limit
```

注意



1. 只支持 `/apps/{appname}`，越界即失败。

2. `cursor` 是唯一正确的翻页依据。

3. 这个接口最容易触发频控，做定时同步时务必拉开间隔 + 用 `mtime`/`ctime` 做增量。



***

## 9. 查询文件信息（meta /filemetas）

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 获取文件信息 / 查询文件信息 /](https://pan.baidu.com/union/doc/基础网盘服务/获取文件信息/查询文件信息/)

用途：查文件名、创建 / 修改时间、大小、类型、缩略图、媒体信息，**以及下载地址&#x20;**`dlink`。

三个入口，按场景选：



| 入口                   | Method | URL                                    | 入参                   | 响应容器     | 适用                      |
| -------------------- | ------ | -------------------------------------- | -------------------- | -------- | ----------------------- |
| 单文件 `meta`           | GET    | `.../xpan/file?method=meta`            | `path`               | `list[]` | 已知路径查单个文件               |
| 路径批量 `filemetas`     | POST   | `.../xpan/file?method=filemetas`       | `target`（路径 JSON 数组） | `info[]` | 一批路径批量查                 |
| fsids 批量 `filemetas` | GET    | `.../xpan/multimedia?method=filemetas` | `fsids`（≤100）        | `list[]` | 已有 fs\_id，**最常用**（页面主推） |

**结论：**`path`**&#x20;就能直接换&#x20;**`dlink`**，不必先拿&#x20;**`fs_id`**。**



```
GET https://pan.baidu.com/rest/2.0/xpan/file?method=meta
    &access_token=...
    &path=/apps/{appname}/a.txt     # URL 编码
    &dlink=1
→ { "errno": 0, "list": [ { "fs_id": ..., "path": "...", "size": ..., "dlink": "https://d.pcs.baidu.com/file/..." } ] }
```

两条路径型入口都支持 `dlink=1`：



* `file?method=meta`（GET，单个 `path`）—— 最省事，一次一个文件。

* `file?method=filemetas`（POST，`target` 路径数组）—— 批量，返回 `info[]`。

`fs_id` 仍然是 "稳定身份"：它会跨重命名 / 移动保持不变，而 `path` 会变。所以缓存、增量同步、批量查元信息用 `fs_id` 更可靠；一次性按路径下载则完全不需要它。

补充限制：`/rest/2.0/xpan/file?method=meta` 与 `method=filemetas`（`target` 方式）**只能访问&#x20;**`/apps/{appname}`**&#x20;下的文件**；共享目录等场景要用 `multimedia?method=filemetas` + `fsids`（配合 `path=/uk-fsid`）。

### 9.1 单文件 meta



| 参数             | 类型     | 必填 | 说明               |
| -------------- | ------ | -- | ---------------- |
| `method`       | string | 是  | 固定 `meta`        |
| `access_token` | string | 是  | 鉴权               |
| `path`         | string | 是  | 文件绝对路径，需 URL 编码  |
| `dlink`        | int    | 否  | `1` 返回下载地址       |
| `thumb`        | int    | 否  | `1` 返回缩略图地址      |
| `extra`        | int    | 否  | `1` 返回图片拍摄时间、宽高等 |
| `needmedia`    | int    | 否  | `1` 返回视频时长等媒体信息  |
| `web`          | int    | 否  | `1` 返回 Web 展示字段  |

### 9.2 路径批量 filemetas



| 参数             | 类型     | 必填 | 说明                                        |
| -------------- | ------ | -- | ----------------------------------------- |
| `method`       | string | 是  | 固定 `filemetas`                            |
| `access_token` | string | 是  | 鉴权                                        |
| `target`       | array  | 是  | 路径 JSON 数组，需 URL 编码，如 `["/apps/x/a.txt"]` |
| `dlink`        | int    | 否  | `1` 返回直链                                  |
| `blocks`       | int    | 否  | `1` 返回分片 MD5 列表 `block_list`              |
| `media`        | int    | 否  | `1` 返回视频时长等                               |
| `web`          | int    | 否  | 返回额外 Web 字段                               |

### 9.3 fsids 批量 filemetas（推荐）



| 参数             | 类型     | 必填 | 说明                                                               |
| -------------- | ------ | -- | ---------------------------------------------------------------- |
| `method`       | string | 是  | 固定 `filemetas`                                                   |
| `access_token` | string | 是  | 鉴权                                                               |
| `fsids`        | array  | 是  | fs\_id 数组（uint64），**最多 100 个**                                   |
| `dlink`        | int    | 否  | `1` 返回下载直链（通常 8 小时有效）                                            |
| `thumb`        | int    | 否  | `1` 返回缩略图                                                        |
| `extra`        | int    | 否  | `1` 返回图片拍摄时间、原图分辨率                                               |
| `needmedia`    | int    | 否  | `1` 返回视频时长 `duration`（秒，向上取整）                                    |
| `detail`       | int    | 否  | `1` 返回 `media_info`（长宽、帧率等）                                      |
| `path`         | string | 否  | 查共享目录（`/uk-fsid`）或专属空间（`/_pcs_.appdata/xpan/`）时使用；传了它就不会返回普通目录文件 |
| `device_id`    | string | 否  | 硬件设备必传                                                           |
| `from_apaas`   | int    | 否  | `1` 为 `dlink` 附加极速流量权益（付费权益，未购买无效）                               |

### 9.4 响应字段（合并三入口）



| 字段                                                                             | 类型            | 说明                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errno`                                                                        | int           | `0` 成功；批量时先看顶层 errno，再看 `list[i].errno` / `info[i].errno`                                                                                                      |
| `errmsg`                                                                       | string        | 描述                                                                                                                                                             |
| `request_id`                                                                   | string/uint64 | 请求 ID                                                                                                                                                          |
| `list[]` / `info[]`                                                            | array         | 文件列表                                                                                                                                                           |
| `names`                                                                        | object        | 查共享目录时的上传者信息                                                                                                                                                   |
| `*.errno`                                                                      | int           | 单个文件的结果码                                                                                                                                                       |
| `*.fs_id`                                                                      | uint64        | 文件唯一 ID，**永不变化**                                                                                                                                               |
| `*.path`                                                                       | string        | 绝对路径                                                                                                                                                           |
| `*.parent_path`                                                                | string        | 所在目录                                                                                                                                                           |
| `*.filename` / `server_filename`                                               | string        | 文件名                                                                                                                                                            |
| `*.size`                                                                       | int           | 字节                                                                                                                                                             |
| `*.md5`                                                                        | string        | 文件**内容** MD5（可用于秒传 / 校验；与 list 的云端哈希不同）                                                                                                                        |
| `*.category`                                                                   | int           | 1 视频 / 2 音频 / 3 图片 / 4 文档 / 5 应用 / 6 其他 / 7 种子                                                                                                                 |
| `*.real_category`                                                              | string        | 更细格式：`pptx`/`xlsx`/`docx`/`zip` 等                                                                                                                              |
| `*.isdir`                                                                      | int           | `1` 目录，`0` 文件                                                                                                                                                  |
| `*.server_ctime` / `server_mtime`                                              | int           | 服务端创建 / 修改时间                                                                                                                                                   |
| `*.local_ctime` / `local_mtime`                                                | int           | 客户端记录时间                                                                                                                                                        |
| `*.block_list`                                                                 | array         | 分片 MD5 列表（按 4MB 分片；`blocks=1`）                                                                                                                                 |
| `*.dlink`                                                                      | string        | 下载直链，`dlink=1` 才有；约 8 小时有效；用时拼 `access_token` + UA                                                                                                             |
| `*.thumbs`                                                                     | object        | `icon`/`url1`/`url2`/`url3`，`thumb=1` 且支持缩略图时                                                                                                                  |
| `*.isdelete`                                                                   | int           | `0` 正常，其他表示已进回收站                                                                                                                                               |
| `*.share` / `privacy` / `oper_id` / `owner_id` / `user_id`                     | —             | 状态与归属                                                                                                                                                          |
| `*.docpreview` / `lodocpreview` / `picdocpreview`                              | string        | 文档在线预览 / 低清 PDF 预览 / 图片化预览                                                                                                                                     |
| `*.height` / `width` / `date_taken` / `orientation`                            | —             | 图片信息（`extra=1`）                                                                                                                                                |
| `*.duration`                                                                   | int           | 视频时长（秒）：单文件用 `needmedia=1`，路径批量用 `media=1`                                                                                                                     |
| `*.media_info`                                                                 | object        | 视频详情（`channels`/`duration`/`duration_ms`/`frame_rate`/`height`/`width`/`resolution`/`rotate`/`sample_rate`/`file_size`/`use_segment`/`meta_info`/`extra_info`） |
| `*.s3_handle` / `file_key` / `from_type` / `videotag` / `wpfile` / `black_tag` | —             | 内部字段，可忽略                                                                                                                                                       |

接口错误码



| errno   | 含义            | 处理                |
| ------- | ------------- | ----------------- |
| `42211` | 图片详细信息查询失败    | 去掉或稍后重试 `extra=1` |
| `42212` | 共享目录上传者信息查询失败 | 确认权限后重试           |
| `42213` | 共享目录鉴权失败      | 重新授权、校正 `path`    |
| `42214` | 文件基础信息查询失败    | fs\_id 是否存在、是否有权限 |

示例



```
# 按 fs_id 批量查，带下载直链
r = requests.get(
    "https://pan.baidu.com/rest/2.0/xpan/multimedia",
    params={"method": "filemetas", "access_token": TOKEN,
            "fsids": json.dumps([123456789012345]), "dlink": 1},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
dlink = r["list"][0]["dlink"]

# 按路径批量查
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "filemetas", "access_token": TOKEN},
    data={"target": json.dumps(["/apps/<APP_NAME>/a.txt"]),
          "dlink": 1, "blocks": 0, "media": 0},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
```

注意



1. `dlink=1` 才返回直链，直链约 8 小时过期，过期返回 `31360`。

2. `list` 接口的 `md5` 是**云端哈希**，`meta/filemetas` 的 `md5` 是**内容 MD5**，两者不是一回事。

3. `fsids` 最多 100 个，批量结果要逐个看 `errno`。



***

## 10. 管理文件（filemanager）

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 管理文件 /](https://pan.baidu.com/union/doc/基础网盘服务/管理文件/)

用途：**复制、移动、重命名、删除**。创建文件夹不在这里（见第 11 节）。



| 项目           | 内容                                         |
| ------------ | ------------------------------------------ |
| HTTP Method  | `POST`                                     |
| URL          | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数         | `method=filemanager`                       |
| Content-Type | `application/x-www-form-urlencoded`        |

请求参数



| 参数             | 类型         | 必填 | 说明                                                                        |
| -------------- | ---------- | -- | ------------------------------------------------------------------------- |
| `method`       | string     | 是  | 固定 `filemanager`                                                          |
| `access_token` | string     | 是  | 鉴权                                                                        |
| `opera`        | string     | 是  | `copy` / `move` / `rename` / `delete`                                     |
| `async`        | int        | 是  | `0` 同步、`1` 自适应、`2` 异步                                                     |
| `filelist`     | JSON array | 是  | 结构随 `opera` 变化（见下）                                                        |
| `ondup`        | string     | 否  | 重名策略：`fail`（默认）/ `newcopy` / `overwrite` / `skip`；`delete`**&#x20;不用该参数** |

`filelist` 结构（只提交当前 `opera` 对应的数组）：



```
{
  "copy":   [{"path": "/apps/x/a.txt", "dest": "/apps/x/target", "newname": "a-copy.txt"}],
  "move":   [{"path": "/apps/x/a.txt", "dest": "/apps/x/target", "newname": "a-moved.txt"}],
  "rename": [{"path": "/apps/x/a.txt", "newname": "b.txt"}],
  "delete": ["/apps/x/a.txt"]
}
```

响应参数



| 字段           | 类型     | 说明                             |
| ------------ | ------ | ------------------------------ |
| `errno`      | int    | 顶层结果码                          |
| `request_id` | uint64 | 请求 ID                          |
| `info[]`     | array  | 每项含 `errno`（单文件结果）、`path`（原路径） |
| `taskid`     | uint64 | 异步任务 ID（异步时返回）                 |

接口错误码



| errno | 含义          |
| ----- | ----------- |
| `-9`  | 文件不存在       |
| `-7`  | 文件名非法       |
| `111` | 有其他异步任务正在执行 |

示例



```
body = {
    "async": 1,
    "ondup": "overwrite",
    "filelist": json.dumps([{"path": "/apps/x/a.txt", "newname": "b.txt"}],
                           ensure_ascii=False),
}
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "filemanager", "opera": "rename", "access_token": TOKEN},
    data=body, headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
```

注意



1. **判定是否异步，看响应里有没有&#x20;**`taskid`，不要只看请求里的 `async`。

2. `async=0` 强制同步、`2` 强制异步、`1` 由服务端按数量自适应。

3. `ondup` 有全局与单文件两种粒度，单文件优先。

4. `filelist` 必须是合法 JSON（英文半角双引号），中文路径用 `ensure_ascii=False` 更直观。

5. `delete` 走的是 "移到回收站" 语义，没有 `ondup`。



***

## 11. 创建文件夹（create + isdir=1）

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 创建文件夹 /](https://pan.baidu.com/union/doc/基础网盘服务/创建文件夹/)

与上传的「创建文件」**同一端点**，靠 `isdir` 区分；创建目录**不需要**预上传和分片上传。



| 项目           | 内容                                         |
| ------------ | ------------------------------------------ |
| HTTP Method  | `POST`                                     |
| URL          | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数         | `method=create`                            |
| Content-Type | `application/x-www-form-urlencoded`        |



| 参数                            | 类型     | 必填 | 说明                                                  |
| ----------------------------- | ------ | -- | --------------------------------------------------- |
| `method`                      | string | 是  | 固定 `create`                                         |
| `access_token`                | string | 是  | 鉴权                                                  |
| `path`                        | string | 是  | 待创建目录的绝对路径，需 URL 编码                                 |
| `isdir`                       | int    | 是  | **固定&#x20;**`1`                                     |
| `rtype`                       | int    | 否  | `0` 冲突失败（默认），`1` 冲突自动重命名                            |
| `local_ctime` / `local_mtime` | int    | 否  | 客户端时间戳（秒），默认当前时间                                    |
| `mode`                        | int    | 否  | 创建来源：1 手动 / 2 批量上传 / 3 文件自动备份 / 4 相册自动备份 / 5 视频自动备份 |

响应



| 字段                | 类型     | 说明                |
| ----------------- | ------ | ----------------- |
| `errno`           | int    | `0` 成功            |
| `status`          | int    | 创建状态（有则返回），`0` 成功 |
| `request_id`      | string | 请求 ID             |
| `fs_id`           | uint64 | 目录唯一 ID           |
| `category`        | int    | 目录通常返回 `6`        |
| `path`            | string | 目录绝对路径            |
| `ctime` / `mtime` | uint64 | 创建 / 修改时间         |
| `isdir`           | int    | 固定 `1`            |

错误码：`-7` 路径 / 权限错误、`-8` 已存在（可配 `rtype=1` 自动改名）、`-10` 容量已满。



```
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "create", "access_token": TOKEN},
    data={"path": "/apps/<APP_NAME>/mydir", "isdir": 1, "rtype": 0},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
```

注意：`isdir=1` 时**不要**传 `size`、`block_list`、`uploadid`。



***

## 12. 上传

来源：能力说明 / 预上传 / 分片上传 / 创建文件 / 单步上传 / 获取上传域名

### 12.1 上传能力与限制

三阶段流程（严格串行，后一步依赖前一步结果）：



```
本地文件 ──预上传(precreate)──▶ 云端返回 uploadid
        ──获取上传域名(locateupload)──▶ 拿到上传 host
        ──分片上传(superfile2, partseq=0..n)──▶ 每片返回 md5
        ──创建文件(create)──▶ 合并分片，返回 fs_id
```



| 限制项   | 内容                                                                                |
| ----- | --------------------------------------------------------------------------------- |
| 目录    | 每个应用只有一个目录：`/apps/{appname}`（用户侧显示 `/我的应用数据/{appname}`；硬件应用为 `/我的硬件数据/{appname}`） |
| 单文件大小 | 普通用户 **4 GB** / 会员 **10 GB** / 超级会员 **20 GB**                                     |
| 分片数量  | **≤1024 片**                                                                       |
| 分片大小  | 普通用户固定 **4 MB**；会员上限 16 MB；超级会员上限 32 MB                                           |
| 类型    | 普通用户在网盘 App 端无法上传视频、Live Photo                                                    |
| 频次    | 仅限制异常行为                                                                           |

> 分片规则要点：
>
> **非最后一个分片必须满足分片大小**
>
> （否则 
>
> `31299`
>
> /
>
> `31364`
>
> ）；小文件（≤4MB）不需要切片，整体 MD5 作为唯一分片。

### 12.2 预上传（precreate）



| 项目          | 内容                                         |
| ----------- | ------------------------------------------ |
| HTTP Method | `POST`                                     |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数        | `method=precreate`                         |



| 参数                            | 类型     | 必填 | 说明                                          |
| ----------------------------- | ------ | -- | ------------------------------------------- |
| `method`                      | string | 是  | 固定 `precreate`                              |
| `access_token`                | string | 是  | 鉴权                                          |
| `path`                        | string | 是  | 上传后的绝对路径，需 URL 编码                           |
| `size`                        | int    | 是  | 文件大小（字节）；上传目录时固定 `0`                        |
| `isdir`                       | int    | 是  | `0` 文件，`1` 目录                               |
| `block_list`                  | string | 是  | 各分片 MD5 的 **JSON 字符串数组**，32 位小写             |
| `autoinit`                    | int    | 是  | 固定 `1`                                      |
| `rtype`                       | int    | 否  | `1` 冲突重命名、`2` 冲突且 block\_list 不同才重命名、`3` 覆盖 |
| `uploadid`                    | string | 否  | 续用已有上传任务                                    |
| `content-md5`                 | string | 否  | 整文件 MD5（32 位小写）                             |
| `slice-md5`                   | string | 否  | 前 256 KB 的 MD5（32 位小写）                      |
| `local_ctime` / `local_mtime` | string | 否  | 客户端时间戳                                      |

响应



| 字段            | 类型     | 说明                      |
| ------------- | ------ | ----------------------- |
| `errno`       | int    | `0` 成功                  |
| `request_id`  | uint64 | 请求 ID                   |
| `path`        | string | 文件绝对路径                  |
| `uploadid`    | string | 上传任务 ID（后续两阶段都用它）       |
| `return_type` | int    | 内部状态字段                  |
| `block_list`  | array  | **本次需要上传的分片序号**（从 0 开始） |

两个重要语义：



* `block_list` 为 `[]` 等价于 `[0]`（即只需传第 0 片）。

* 云端已存在同名文件时，`rtype` 决定是生成 `test(1).txt`、覆盖还是失败。

示例



```
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "precreate", "access_token": TOKEN},
    data={"path": "/apps/<APP_NAME>/a.pptx", "size": 8388608, "isdir": 0,
          "autoinit": 1, "rtype": 3,
          "block_list": json.dumps([md5_0, md5_1])},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
uploadid = r["uploadid"]
need_parts = r["block_list"] or [0]
```

### 12.3 获取上传域名（locateupload）



| 项目          | 内容                                          |
| ----------- | ------------------------------------------- |
| HTTP Method | `GET`                                       |
| URL         | `https://d.pcs.baidu.com/rest/2.0/pcs/file` |
| 固定参数        | `method=locateupload`、`appid=250528`        |



| 参数               | 类型     | 必填 | 说明                   |
| ---------------- | ------ | -- | -------------------- |
| `method`         | string | 是  | 固定 `locateupload`    |
| `appid`          | int    | 是  | **固定&#x20;**`250528` |
| `access_token`   | string | 是  | 鉴权                   |
| `path`           | string | 是  | 与预上传一致的路径            |
| `uploadid`       | string | 是  | 预上传返回的 uploadid      |
| `upload_version` | string | 是  | 固定 `2.0`             |

响应



| 字段               | 类型     | 说明                      |
| ---------------- | ------ | ----------------------- |
| `error_code`     | int    | `0` 成功（注意：这里不是 `errno`） |
| `error_msg`      | string | 描述                      |
| `host`           | string | 推荐上传主机                  |
| `servers[]`      | array  | 可用上传地址（`server` 字段）     |
| `bak_servers[]`  | array  | 备用地址                    |
| `quic_servers[]` | array  | QUIC 地址                 |
| `expire`         | int    | 结果有效期（示例为 60 秒）         |
| `client_ip`      | string | 服务端识别的客户端 IP            |
| `server_time`    | int    | 服务端时间                   |
| `sl`             | int    | 状态字段                    |



```
{ "error_code": 0, "expire": 60, "host": "c.pcs.baidu.com",
  "servers": [{"server": "https://c3.pcs.baidu.com"}],
  "bak_servers": [{"server": "https://c.pcs.baidu.com"}],
  "quic_servers": [{"server": "https://panup.pcs.baidu.com"}],
  "client_ip": "...", "request_id": "...", "server_time": 1715074756, "sl": 0 }
```

注意



1. **不要写死上传域名**，也不要长期缓存（`expire` 只有 60 秒量级）。

2. 从 `servers` 里选 **HTTPS** 地址，保留协议 + 主机名，路径部分是 `/rest/2.0/pcs/...`。

3. 每个上传任务（uploadid）都要单独取。

### 12.4 分片上传（superfile2）



| 项目           | 内容                                              |
| ------------ | ----------------------------------------------- |
| HTTP Method  | `POST`                                          |
| URL          | `https://{UPLOAD_HOST}/rest/2.0/pcs/superfile2` |
| 固定参数         | `method=upload`、`type=tmpfile`                  |
| Content-Type | `multipart/form-data`                           |



| 参数             | 类型      | 必填 | 说明                                |
| -------------- | ------- | -- | --------------------------------- |
| `method`       | string  | 是  | 固定 `upload`                       |
| `access_token` | string  | 是  | 鉴权                                |
| `type`         | string  | 是  | 固定 `tmpfile`                      |
| `path`         | string  | 是  | 与预上传一致的绝对路径                       |
| `uploadid`     | string  | 是  | 上传任务 ID                           |
| `partseq`      | int     | 是  | 分片序号，从 `0` 开始，取自预上传的 `block_list` |
| `file`         | byte\[] | 是  | 当前分片二进制内容                         |

响应



| 字段           | 类型     | 说明                                      |
| ------------ | ------ | --------------------------------------- |
| `md5`        | string | 该分片的云端 MD5，**应与预上传 block\_list 中对应值一致** |
| `request_id` | uint64 | 请求 ID                                   |
| `errno`      | int    | 失败时返回                                   |

接口错误码



| errno   | 含义                         |
| ------- | -------------------------- |
| `31024` | 没有申请上传权限                   |
| `31299` | 第一个分片小于 4 MB               |
| `31364` | 超出分片大小限制                   |
| `31363` | 分片缺失（没传全 / 内容不对 /size 不一致） |



```
with open(part_path, "rb") as f:
    r = requests.post(
        f"https://{upload_host}/rest/2.0/pcs/superfile2",
        params={"method": "upload", "access_token": TOKEN, "type": "tmpfile",
                "path": "/apps/<APP_NAME>/a.pptx", "uploadid": uploadid,
                "partseq": 0},
        files={"file": (part_path.name, f)}, timeout=120,
    ).json()
```

注意：只上传预上传响应 `block_list` 里点名的分片；`path`/`uploadid`/`partseq` 必须严格对齐。

### 12.5 创建文件（create，合并分片）



| 项目          | 内容                                         |
| ----------- | ------------------------------------------ |
| HTTP Method | `POST`                                     |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数        | `method=create`                            |



| 参数                            | 类型         | 必填 | 说明                                                        |
| ----------------------------- | ---------- | -- | --------------------------------------------------------- |
| `method`                      | string     | 是  | 固定 `create`                                               |
| `access_token`                | string     | 是  | 鉴权                                                        |
| `path`                        | string     | 是  | 与预上传一致                                                    |
| `size`                        | uint64     | 是  | 与实际文件、预上传 `size` 一致                                       |
| `isdir`                       | int        | 是  | `0` 文件（目录场景见第 11 节）                                       |
| `block_list`                  | JSON array | 是  | **分片上传返回的 md5**，按序号排列                                     |
| `uploadid`                    | string     | 是  | 预上传返回的 uploadid                                           |
| `rtype`                       | int        | 否  | 与预上传保持一致                                                  |
| `local_ctime` / `local_mtime` | int        | 否  | 客户端时间戳                                                    |
| `zip_quality` + `zip_sign`    | int/string | 否  | 图片压缩质量（50/70/100）与原始图片真实 MD5，**必须成对出现**                   |
| `is_revision`                 | int        | 否  | `1` 启用多版本，启用后忽略 `rtype`                                   |
| `mode`                        | int        | 否  | 1 手动 / 2 批量 / 3 文件备份 / 4 相册备份 / 5 视频备份                    |
| `exif_info`                   | string     | 否  | 图片 EXIF JSON，必含 `orientation`/`width`/`height`/`recovery` |

响应



| 字段                | 类型     | 说明              |
| ----------------- | ------ | --------------- |
| `errno`           | int    | `0` 成功          |
| `fs_id`           | uint64 | 文件唯一 ID         |
| `md5`             | string | 文件云端 MD5（目录不返回） |
| `server_filename` | string | 服务端文件名          |
| `category`        | int    | 文件类型            |
| `path`            | string | 绝对路径            |
| `size`            | uint64 | 字节              |
| `ctime` / `mtime` | uint64 | 时间戳             |
| `isdir`           | int    | `0`             |
| `request_id`      | string | 请求 ID           |

接口错误码：`-7` 路径 / 权限、`-8` 已存在、`-10` 容量满、`10` 创建失败（分片没传全 / 参数不一致）、`31190` 文件不存在、`31355` uploadid 异常、`31365` 超大小限制。



```
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "create", "access_token": TOKEN},
    data={"path": "/apps/<APP_NAME>/a.pptx", "size": 8388608, "isdir": 0,
          "rtype": 3, "uploadid": uploadid,
          "block_list": json.dumps([md5_0, md5_1])},
    headers={"User-Agent": "pan.baidu.com"}, timeout=60,
).json()
```

注意：`block_list` 必须用**分片上传返回的 md5**（不是本地算的），顺序严格对应序号。

### 12.6 单步上传（小文件）

> 适用于小文件，"一次请求完成上传 + 创建"。官方说明：
>
> **通用上传场景建议优先用分片流程**
>
> ，此接口存在能力限制。



| 项目           | 内容                                        |
| ------------ | ----------------------------------------- |
| HTTP Method  | `POST`                                    |
| URL          | `https://{UPLOAD_HOST}/rest/2.0/pcs/file` |
| 固定参数         | `method=upload`                           |
| Content-Type | `multipart/form-data`                     |
| 大小上限         | **2 GB**                                  |



| 参数             | 类型      | 必填 | 说明                                  |
| -------------- | ------- | -- | ----------------------------------- |
| `method`       | string  | 是  | 固定 `upload`                         |
| `access_token` | string  | 是  | 鉴权                                  |
| `path`         | string  | 是  | 绝对路径，需 URL 编码                       |
| `ondup`        | string  | 否  | `fail`（默认）/ `overwrite` / `newcopy` |
| `file`         | byte\[] | 是  | 文件二进制                               |

响应：`errno`、`path`、`size`、`ctime`、`mtime`、`md5`、`fs_id`、`request_id`。

错误码：`31024` 无上传权限、`31061` 文件已存在、`31064` 上传路径错误。



```
with open(local_path, "rb") as f:
    r = requests.post(
        f"https://{upload_host}/rest/2.0/pcs/file",
        params={"method": "upload", "access_token": TOKEN,
                "path": "/apps/<APP_NAME>/a.jpg", "ondup": "fail"},
        files={"file": ("a.jpg", f)},
        headers={"User-Agent": "pan.baidu.com"}, timeout=120,
    ).json()
```

注意：单步上传**仍然要先调&#x20;**`locateupload`**&#x20;取域名**（该接口要求 uploadid，实践上可先用 precreate 建任务再 locateupload；若走纯单步，仍须使用接口返回的上传域名，不要写死）。

### 12.7 上传链路参数一致性表

三阶段必须逐字一致的字段（不一致就是 `31190`/`31355`/`31363`/`10`）：



| 字段                   | precreate | superfile2 | create  |
| -------------------- | --------- | ---------- | ------- |
| `path`               | ✅         | ✅          | ✅       |
| `size`               | ✅         | 分片切片依据     | ✅       |
| `uploadid`           | 产出        | ✅          | ✅       |
| `block_list`（本地算）    | ✅         | —          | —       |
| `block_list`（云端 md5） | —         | 产出         | ✅       |
| `rtype`              | ✅         | —          | ✅（保持一致） |
| `isdir`              | ✅         | —          | ✅       |



***

## 13. 下载

来源：[https://pan.baidu.com/union/doc/ 基础网盘服务 / 下载 /](https://pan.baidu.com/union/doc/基础网盘服务/下载/)

三阶段（串行，后者依赖前者）：



```
1) list / listall             → 拿到 fs_id（或 path）
2) filemetas?dlink=1          → 拿到 dlink
3) GET dlink&access_token=... → 拿到文件二进制
        Header: User-Agent: pan.baidu.com
```

### 13.1 源接口（method=download）



| 项目          | 内容                                         |
| ----------- | ------------------------------------------ |
| HTTP Method | `GET`                                      |
| URL         | `https://pan.baidu.com/rest/2.0/xpan/file` |
| 固定参数        | `method=download`、`check_blue=1`、`esl=1`   |



| 参数                                                                                                                                            | 类型     | 必填 | 说明                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -- | --------------------------------------------------------------------------------- |
| `method`                                                                                                                                      | string | 是  | 固定 `download`                                                                     |
| `access_token`                                                                                                                                | string | 是  | 鉴权                                                                                |
| `app_id`                                                                                                                                      | string | 是  | 调用方应用 ID                                                                          |
| `user_id`                                                                                                                                     | uint64 | 是  | 用户 UID（即 `uinfo` 的 `uk`）                                                          |
| `path`                                                                                                                                        | string | 是  | 文件完整绝对路径，需 URL 编码                                                                 |
| `check_blue`                                                                                                                                  | int    | 是  | 固定 `1`，路径合规校验                                                                     |
| `esl`                                                                                                                                         | int    | 是  | 固定 `1`                                                                            |
| `channel` / `clienttyp` / `version` / `logid` / `devuid` / `cuid` / `rand` / `bid` / `time` / `rt` / `device_type` / `version_app` / `region` | —      | 否  | 渠道 / 追踪 / 机房路由等辅助参数；`rt` 默认 `pr`（访问自己的文件）；`region` 可把请求路由到 meta 所在机房（如 `jp`、`dm`） |

响应：成功时是文件二进制；失败或包装时是 JSON（`errno`/`newno`/`request_id`/`server_time`/`show_msg`/`data.error_code`）。

> 日常 "拿 dlink 自己下载" 的做法更常见：用 
>
> `filemetas?dlink=1`
>
>  取直链，不必走这个源接口。

### 13.2 dlink 下载



```
GET {dlink}&access_token={ACCESS_TOKEN}
Host: 以 dlink 返回的实际域名为准
Header: User-Agent: pan.baidu.com
Header: Range: bytes=0-499   （可选，断点续传）
```

规则（踩坑高发区）：



1. `dlink` 必须**完整保留**签名查询串，截断 / 改写会 `31362 签名错误`。

2. 必须拼接 `&access_token=...`。

3. 必须带 `User-Agent: pan.baidu.com`，否则 `31326 命中防盗链`。

4. `dlink` 有效期约 **8 小时**，过期返回 `31360`，需重新查询获取。

5. 可能返回 **HTTP 302**，客户端要允许跟随跳转并保留鉴权参数。

6. **不允许浏览器直接下载 >50 MB 的文件**，大文件需用原生程序 / App 下载。

Range 语义



| 写法              | 含义           |
| --------------- | ------------ |
| `bytes=0-499`   | 前 500 字节     |
| `bytes=500-999` | 第二个 500 字节   |
| `bytes=-500`    | 最后 500 字节    |
| `bytes=500-`    | 从第 500 字节到末尾 |

下载相关错误码



| errno   | 含义                  | 处理                      |
| ------- | ------------------- | ----------------------- |
| `20011` | 路径不在允许访问范围          | 确认在 `/apps/{APP_NAME}/` |
| `31045` | access\_token 校验未通过 | 刷新 token                |
| `31362` | 签名错误                | dlink 是否完整              |
| `31326` | 命中防盗链               | UA 是否 `pan.baidu.com`   |
| `31360` | 链接过期                | 重新取 dlink（可重试）          |



```
with requests.get(dlink, params={"access_token": TOKEN},
                  headers={"User-Agent": "pan.baidu.com"},
                  stream=True, timeout=60) as resp:
    resp.raise_for_status()
    with open(local_path, "wb") as out:
        for chunk in resp.iter_content(chunk_size=1024 * 1024):
            if chunk:
                out.write(chunk)
```

注意：官方 Go SDK 的下载示例**只支持小文件**，大文件需自行实现分片 / 断点续传。

### 13.3 用 path 直接下载（推荐给 SDK 做主入口）

不需要 `fs_id`，两步即可：



```
import json, requests
from urllib.parse import quote

# 1) path → dlink
meta = requests.get(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "meta", "access_token": TOKEN,
            "path": "/apps/<APP_NAME>/a.txt", "dlink": 1},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
if meta.get("errno") != 0:
    raise RuntimeError(meta)
dlink = meta["list"][0]["dlink"]

# 2) dlink → 文件
with requests.get(dlink, params={"access_token": TOKEN},
                  headers={"User-Agent": "pan.baidu.com"},
                  stream=True, timeout=60) as resp:
    resp.raise_for_status()
    with open("a.txt", "wb") as out:
        for chunk in resp.iter_content(1024 * 1024):
            if chunk:
                out.write(chunk)
```

批量按路径取链接（一次多个文件，返回 `info[]`）：



```
r = requests.post(
    "https://pan.baidu.com/rest/2.0/xpan/file",
    params={"method": "filemetas", "access_token": TOKEN},
    data={"target": json.dumps(["/apps/<APP_NAME>/a.txt",
                                "/apps/<APP_NAME>/b.txt"]),
          "dlink": 1, "blocks": 0, "media": 0},
    headers={"User-Agent": "pan.baidu.com"}, timeout=30,
).json()
for item in r.get("info", []):
    if item.get("errno") == 0:
        print(item["path"], item.get("dlink"))
```

什么时候还是得用 `fs_id`：



| 场景               | 用 path                         | 用 fs\_id                                   |
| ---------------- | ------------------------------ | ------------------------------------------ |
| 已知路径、按名下载        | ✅ 两步搞定                         | 多余（要先 list 再查）                             |
| 批量查 100 个文件元信息   | 可以（`target`）                   | 更省长度（`fsids`）                              |
| 文件被重命名 / 移动后仍要定位 | ❌ path 已失效                     | ✅ fs\_id 不变                                |
| 缓存 / 增量同步的本地索引键  | 不稳                             | ✅                                          |
| 共享目录、专属空间        | ❌ `meta` 只支持 `/apps/{appname}` | ✅ `multimedia?filemetas` + `path=/uk-fsid` |

所以设计上建议：`download(path)`**&#x20;作为默认入口，内部走&#x20;**`meta?dlink=1`**；**`fs_id`**&#x20;只保留给批量与稳定身份场景**，而不是把 fs\_id 当成下载的必经步骤。



***

## 14. 端到端最小实现流程

### 14.1 授权 + 首次落库



```
# 1) 生成授权链接，交给用户浏览器打开
auth_url = (
    "https://openapi.baidu.com/oauth/2.0/authorize"
    "?response_type=code"
    f"&client_id={APP_KEY}"
    f"&redirect_uri={quote(REDIRECT_URI, safe='')}"
    "&scope=basic,netdisk"
    f"&state={state}"
)

# 2) 回调里取 code，换 token
token = requests.get(
    "https://openapi.baidu.com/oauth/2.0/token",
    params={"grant_type": "authorization_code", "code": code,
            "client_id": APP_KEY, "client_secret": SECRET_KEY,
            "redirect_uri": REDIRECT_URI},
    timeout=10,
).json()
# 立即持久化 access_token / refresh_token / expires_in / 获取时间
```

### 14.2 刷新（单次有效，务必原子保存）



```
new = requests.get(
    "https://openapi.baidu.com/oauth/2.0/token",
    params={"grant_type": "refresh_token", "refresh_token": old_refresh,
            "client_id": APP_KEY, "client_secret": SECRET_KEY},
    timeout=10,
).json()
if new.get("access_token"):
    save_atomic(new)     # 先落盘再使用
else:
    drop_token_and_require_reauth()   # 刷新失败 = refresh_token 已废
```

### 14.3 上传（按大小分流）



```
size = os.path.getsize(local)
parts = md5_slices(local, BLOCK)                      # 4MB 或按身份上限
pre = precreate(path, size, parts)                    # → uploadid, block_list
host = locateupload(path, pre["uploadid"])            # → https://c3.pcs.baidu.com
for seq in (pre["block_list"] or [0]):
    md5s.append(superfile2(host, path, pre["uploadid"], seq, slice_bytes(seq)))
result = create_file(path, size, pre["uploadid"], md5s)
```

### 14.4 中途失败的恢复



| 场景                          | 处理                                                   |
| --------------------------- | ---------------------------------------------------- |
| 分片上传中断                      | 用同一个 `uploadid` + `path` 重传缺失的 `partseq`，然后 `create` |
| `create` 报 `31363`/`31190`  | 说明分片缺失或 size 不一致，重传并核对 `size`                        |
| `uploadid` 过期 / 异常（`31355`） | 重新 `precreate`，重头传                                   |
| 下载中断（有 Range 支持）            | 用已下载字节数续传 `bytes={downloaded}-`                      |



***

## 15. 枚举与字段速查



| 枚举                           | 取值                                                        |
| ---------------------------- | --------------------------------------------------------- |
| `category` 文件类型              | `1` 视频、`2` 音频、`3` 图片、`4` 文档、`5` 应用、`6` 其他（目录也常为 6）、`7` 种子 |
| `isdir`                      | `0` 文件、`1` 目录                                             |
| `vip_type`（默认口径）             | `0` 普通用户、`1` 普通会员、`2` 超级会员                                |
| `vip_type`（`vip_version=v2`） | `0` 普通用户、`1` VIP、`2` SVIP                                 |
| `order` 排序字段                 | `name`、`time`、`size`                                      |
| `desc`                       | `0` 升序、`1` 降序                                             |
| `rtype`（precreate/create）    | `1` 冲突重命名、`2` 冲突且 block\_list 不同才重命名、`3` 覆盖               |
| `rtype`（创建文件夹）               | `0` 冲突失败、`1` 冲突重命名                                        |
| `ondup`（filemanager）         | `fail`、`newcopy`、`overwrite`、`skip`                       |
| `ondup`（单步上传）                | `fail`、`overwrite`、`newcopy`                              |
| `async`（filemanager）         | `0` 同步、`1` 自适应、`2` 异步                                     |
| `opera`（filemanager）         | `copy`、`move`、`rename`、`delete`                           |
| `mode`（创建来源）                 | `1` 手动、`2` 批量上传、`3` 文件自动备份、`4` 相册自动备份、`5` 视频自动备份          |
| `scope`                      | 固定 `basic,netdisk`                                        |
| `appid`（locateupload）        | 固定 `250528`                                               |
| `upload_version`             | 固定 `2.0`                                                  |

关键常量



| 常量                   | 值                      |
| -------------------- | ---------------------- |
| access\_token 有效期    | 2592000 秒（30 天）        |
| refresh\_token 有效期   | 10 年，**单次有效**          |
| code 有效期             | 10 分钟，**单次有效**         |
| 分片大小（普通 / 会员 / 超会）   | 4 MB / ≤16 MB / ≤32 MB |
| 单文件上限（普通 / 会员 / 超会）  | 4 GB / 10 GB / 20 GB   |
| 分片数量上限               | 1024                   |
| 单步上传上限               | 2 GB                   |
| dlink 有效期            | 约 8 小时                 |
| `fsids` 批量上限         | 100 个                  |
| `locateupload` 结果有效期 | 示例 60 秒                |
| `listall` 建议频率       | ≤8\~10 次 / 分钟          |
| 浏览器直下上限              | 50 MB                  |



***

## 16. 附录：实现检查清单

> 这一节不是官方内容，是把官方文档里 "容易踩、且会直接导致 SDK 行为错误" 的点抽成清单，供后续改造 
>
> `abdds`
>
>  时逐条核对。

### 16.1 鉴权层



* [ ] `authorize` 的 `client_id` 用 **AppKey**（不是 AppID/AppID 只用于 `device_id`）。

* [ ] `redirect_uri` 三处（控制台配置、authorize、token）**完全一致**，且为公网地址。

* [ ] 回调里校验 `state`。

* [ ] `refresh_token` **单次有效**：刷新成功后必须立刻覆盖保存新的 refresh\_token，失败即视为需要重新授权。

* [ ] 刷新请求**串行化**（同用户并发刷新会互相作废）。

* [ ] 鉴权类错误（`-6`/`20016`/`20017`/`31045`）不进重试队列，`20016` 才允许刷新，`20017` 直接要求重新授权。

* [ ] token 记录里存 `expires_at`（`now + expires_in`），做提前刷新。

### 16.2 传输层



* [ ] 全局 `User-Agent: pan.baidu.com`（上传 / 下载尤其必须）。

* [ ] 不要用类似客户端的自定义 UA 替换它（会 `31326`）。

* [ ] 业务码判定统一读 `errno`；`locateupload` 例外，它读 `error_code`。

* [ ] 下载 URL 追加 `access_token` 时要保留 dlink 原有签名参数。

### 16.3 文件层



* [ ] 路径统一走 `/apps/{appname}` 前缀，中文做 URL 编码。

* [ ] `list` 的 `md5` ≠ 文件内容 MD5，不能用它做秒传 / 校验。

* [ ] `listall` 翻页必须用 `cursor`。

* [ ] `fsids` 批量 ≤100，且逐项检查 `errno`。

* [ ] `folder=1` 时只有 `path`，不能读其他字段。

### 16.4 上传层



* [ ] `block_list` 是 **JSON 字符串**（不是数组对象直接塞 form），元素 32 位小写 MD5。

* [ ] 非末片必须达到分片大小（普通用户固定 4 MB），否则 `31299`/`31364`。

* [ ] `precreate` 返回 `block_list=[]` 要按 `[0]` 处理。

* [ ] 上传域名必须走 `locateupload` 动态取（`d.pcs.baidu.com`），**不能固定&#x20;**`pan.baidu.com`，也不能长期缓存（`expire≈60s`）。

* [ ] `create` 的 `block_list` 用**分片上传返回的 md5**。

* [ ] `path`/`size`/`isdir`/`rtype`/`uploadid` 三阶段严格一致。

* [ ] 分片数 ≤1024；文件大小按用户身份校验，提前报错而不是等 `31365`。

* [ ] 断点续传：复用同一 `uploadid` 重传缺失 `partseq`。

### 16.5 下载层



* [ ] `dlink` 用前拼 `access_token`、带正确 UA、允许 302。

* [ ] `dlink` 过期（`31360`）要能重新查询并自动续传。

* [ ] 支持 `Range` 续传；服务端返回 200（不支持 Range）时要从头开始而不是写坏文件。

* [ ] 大文件不要交给浏览器直下。

### 16.6 文档未覆盖、需自测确认的点



* `locateupload` 在 "纯单步上传（不做 precreate）" 场景下的 `uploadid` 取值方式，官方未给出无 uploadid 的示例。

* `refresh` 两个入口（`openapi.baidu.com/oauth/2.0/token` 与 `pan.baidu.com/xpan/oauth/refreshtoken`）在错误码口径上是否完全一致。

* 各接口的实际频控阈值（文档只给了 `listall` 的 8\~10 次 / 分钟）。