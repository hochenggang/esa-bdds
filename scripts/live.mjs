/**
 * 线上冒烟测试：对已部署的网关跑一轮真实 S3 请求。
 *
 *   ENDPOINT=https://s3-bdds.imhcg.cn \
 *   S3_AK=... S3_SK=... [REGION=esa] node scripts/live.mjs
 */

import { createHash, createHmac } from 'node:crypto';
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';

class NodeSha256 {
  constructor(secret) {
    this.secret = secret ? Buffer.from(secret) : null;
    this.hash = this.secret ? null : createHash('sha256');
    this.chunks = [];
  }

  update(data) {
    if (this.secret) this.chunks.push(Buffer.from(data));
    else this.hash.update(Buffer.from(data));
  }

  async digest() {
    if (this.secret) {
      return new Uint8Array(createHmac('sha256', this.secret).update(Buffer.concat(this.chunks)).digest());
    }
    return new Uint8Array(this.hash.digest());
  }
}

const ENDPOINT = (process.env.ENDPOINT ?? '').replace(/\/+$/, '');
const AK = process.env.S3_AK;
const SK = process.env.S3_SK;
const REGION = process.env.REGION ?? 'esa';
const DELAY_MS = Number(process.env.LIVE_DELAY_MS ?? 400);

if (!ENDPOINT || !AK || !SK) {
  console.error('需要 ENDPOINT / S3_AK / S3_SK');
  process.exit(2);
}

const url = new URL(ENDPOINT);
const signer = new SignatureV4({
  service: 's3',
  region: REGION,
  credentials: { accessKeyId: AK, secretAccessKey: SK },
  sha256: NodeSha256,
  uriEscapePath: false,
});

let failures = 0;

function ok(label, detail = '') {
  console.log(`  ok   ${label}${detail ? `  — ${detail}` : ''}`);
}

function bad(label, detail) {
  failures += 1;
  console.log(`  FAIL ${label}\n       ${detail}`);
}

async function signedRequest({ method, path, query = {}, body, signRegion = REGION, tamper = false, headers: extra = {} }) {
  const payload = body ?? new Uint8Array(0);
  const httpRequest = new HttpRequest({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    method,
    path,
    query,
    headers: {
      host: url.host,
      'x-amz-content-sha256': createHash('sha256').update(payload).digest('hex'),
      ...extra,
    },
    body: payload.length ? payload : undefined,
  });

  const localSigner =
    signRegion === REGION
      ? signer
      : new SignatureV4({
          service: 's3',
          region: signRegion,
          credentials: { accessKeyId: AK, secretAccessKey: SK },
          sha256: NodeSha256,
          uriEscapePath: false,
        });

  const signed = await localSigner.sign(httpRequest);
  const headers = { ...signed.headers };
  if (tamper) headers.authorization = `${headers.authorization.slice(0, -4)}beef`;

  const target = new URL(`${url.origin}${path}`);
  for (const [key, value] of Object.entries(query)) target.searchParams.set(key, String(value));

  // 线上挂了 WAF，短时间几十个请求会被判成刷接口（429 / 直接 block）；默认拉开 400ms
  if (DELAY_MS) await new Promise((resolve) => setTimeout(resolve, DELAY_MS));

  return fetch(target, { method, headers, body: payload.length ? payload : undefined, redirect: 'manual' });
}

function pick(patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(this.body);
    if (match) return match[1];
  }
  return '';
}

async function text(response) {
  const body = await response.text();
  text.body = body;
  return body;
}

console.log(`\n== ${ENDPOINT} (region=${REGION}) ==\n`);

// 1. ListBuckets
let response = await signedRequest({ method: 'GET', path: '/' });
let body = await response.text();
const requestId = response.headers.get('x-amz-request-id') ?? '-';

if (response.status !== 200) {
  bad('ListBuckets', `HTTP ${response.status} ${body.slice(0, 300)}`);
  if (response.status === 503) {
    console.log('\n网关还没授权百度网盘，先去 /-/auth 走一次 code 授权。');
  }
  process.exit(1);
}
const listed = [...body.matchAll(/<Name>(.*?)<\/Name>/g)].map((m) => m[1]);
ok('ListBuckets', `req=${requestId} ${listed.length} 个：${listed.join(', ') || '（空）'}`);

// 桶的 CreationDate 来自网盘目录的 server_ctime；1970 说明网盘没给时间
const createdAt = /<CreationDate>(.*?)<\/CreationDate>/.exec(body)?.[1] ?? '';
console.log(
  createdAt.startsWith('1970')
    ? '  CreationDate 是 1970：网盘没回 server_ctime，按"未知"处理。'
    : `  CreationDate = ${createdAt}`,
);

const bucket = /<Name>(.*?)<\/Name>/.exec(body)?.[1];
if (!bucket) {
  bad('ListBuckets', '没解析到桶名');
  process.exit(1);
}

// 2. HeadBucket
response = await signedRequest({ method: 'HEAD', path: `/${bucket}` });
if (response.status === 200) ok('HeadBucket', bucket);
else bad('HeadBucket', `HTTP ${response.status}`);

// 3. PutObject
// 不做 MD5，所以没有 ETag 可校验；只要求 200 且 HEAD 回的大小一致。
const key = `probe/hello-${Date.now()}.txt`;
const payload = new TextEncoder().encode('hello from s3-bdds\n');

response = await signedRequest({ method: 'PUT', path: `/${bucket}/${key}`, body: payload });
body = await response.text();
if (response.status === 200) ok('PutObject', key);
else bad('PutObject', `HTTP ${response.status} ${body.slice(0, 300)}`);

// 4. HeadObject
response = await signedRequest({ method: 'HEAD', path: `/${bucket}/${key}` });
if (response.status === 200) {
  const size = Number(response.headers.get('content-length'));
  size === payload.length
    ? ok('HeadObject', `size=${size}`)
    : bad('HeadObject', `size=${size}，期望 ${payload.length}`);
} else {
  bad('HeadObject', `HTTP ${response.status}`);
}

// 5. GetObject：auto 模式下正常是 200 流式中转，被拦才是 302
response = await signedRequest({ method: 'GET', path: `/${bucket}/${key}` });
const location = response.headers.get('location') ?? '';
if (response.status === 200) {
  const downloaded = await response.text();
  downloaded === 'hello from s3-bdds\n'
    ? ok('GetObject', `200 中转，内容 ${downloaded.length} 字节，校验一致`)
    : bad('GetObject', `200 但内容不符：${JSON.stringify(downloaded.slice(0, 80))}`);
} else if (response.status === 302 && location) {
  ok('GetObject', `302 → ${new URL(location).host}`);
} else {
  const detail = await response.text();
  bad('GetObject', `HTTP ${response.status} body=${detail.slice(0, 300)}`);
}

// 6. 跟随 302 真下载一次（换 UA 验证防盗链）
if (location) {
  const download = await fetch(location, { headers: { 'user-agent': 'pan.baidu.com' } });
  const downloaded = await download.text();
  if (download.status === 200 && downloaded === 'hello from s3-bdds\n') {
    ok('Download', `跟随 302 取回 ${downloaded.length} 字节`);
  } else {
    bad('Download', `HTTP ${download.status} body=${downloaded.slice(0, 160)}`);
  }
}

// 7. ListObjectsV2
response = await signedRequest({
  method: 'GET',
  path: `/${bucket}`,
  query: { 'list-type': '2', prefix: 'probe/' },
});
body = await response.text();
if (response.status === 200 && body.includes(key)) {
  const count = body.match(/<KeyCount>(\d+)<\/KeyCount>/)?.[1] ?? '?';
  const keys = [...body.matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1]);
  ok('ListObjectsV2', `${count} 个 key：${keys.join(', ')}`);
} else {
  bad('ListObjectsV2', `HTTP ${response.status} ${body.slice(0, 300)}`);
}

// 8. ListObjectsV2 + delimiter（CommonPrefixes）
response = await signedRequest({
  method: 'GET',
  path: `/${bucket}`,
  query: { 'list-type': '2', delimiter: '/' },
});
body = await response.text();
body.includes('<Prefix>probe/</Prefix>')
  ? ok('Delimiter', 'probe/ 折叠为 CommonPrefix')
  : bad('Delimiter', body.slice(0, 300));

// 9. DeleteObject（KEEP=1 时保留对象，方便手工 GET 复查）
if (process.env.KEEP) {
  console.log(`  ..   保留对象：${key}（KEEP=1，跳过删除）`);
} else {
  response = await signedRequest({ method: 'DELETE', path: `/${bucket}/${key}` });
  if (response.status === 204) ok('DeleteObject', key);
  else bad('DeleteObject', `HTTP ${response.status}`);

  // 10. 确认已删
  response = await signedRequest({ method: 'HEAD', path: `/${bucket}/${key}` });
  response.status === 404
    ? ok('HeadObject 已删', '404')
    : bad('HeadObject 已删', `HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
}

// 11. 错误签名
response = await signedRequest({ method: 'GET', path: '/', tamper: true });
body = await response.text();
response.status === 403 ? ok('错误签名被拒', '403') : bad('错误签名被拒', `HTTP ${response.status}`);

// 12. region 不校验：用 us-east-1 签名也该正常 200
response = await signedRequest({ method: 'GET', path: '/', signRegion: 'us-east-1' });
body = await response.text();
response.status === 200
  ? ok('任意 region 可用', 'us-east-1 签名的请求也被接受')
  : bad('任意 region 可用', `HTTP ${response.status} ${body.slice(0, 300)}`);

// 13. 分片上传应 501
response = await signedRequest({ method: 'POST', path: `/${bucket}/big.bin`, query: { uploads: '' } });
body = await response.text();
response.status === 501 ? ok('分片上传被拒', '501 NotImplemented') : bad('分片上传被拒', `HTTP ${response.status}`);

// 14. Range 下载走中转应保持 206
const ranged = await signedRequest({
  method: 'PUT',
  path: `/${bucket}/probe/range.txt`,
  body: new TextEncoder().encode('0123456789'),
});
if (ranged.status === 200) {
  const part = await signedRequest({
    method: 'GET',
    path: `/${bucket}/probe/range.txt`,
    headers: { range: 'bytes=2-5' },
  });
  const slice = await part.text();
  part.status === 206 && slice === '2345'
    ? ok('Range 下载', `206 ${slice}`)
    : bad('Range 下载', `HTTP ${part.status} body=${slice.slice(0, 60)}`);
  await signedRequest({ method: 'DELETE', path: `/${bucket}/probe/range.txt` });
} else {
  bad('Range 下载', `前置 PUT 失败 HTTP ${ranged.status}`);
}

// 15. 预签名 URL：浏览器直接 GET，不带任何鉴权头（真实客户端都会把 host 签进去）
// 用独立对象，别用上面已经删掉的那个。
const presignKey = 'probe/presign.txt';
await signedRequest({ method: 'PUT', path: `/${bucket}/${presignKey}`, body: new TextEncoder().encode('presigned ok\n') });
const presigned = await signer.presign(
  new HttpRequest({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    method: 'GET',
    path: `/${bucket}/${presignKey}`,
    headers: { host: url.host },
  }),
  { expiresIn: 300 },
);
const presignedUrl = `${url.origin}/${bucket}/${presignKey}?${new URLSearchParams(presigned.query)}`;
{
  const direct = await fetch(presignedUrl);
  const got = await direct.text();
  direct.status === 200 && got === 'presigned ok\n'
    ? ok('预签名 URL', '200 且内容一致')
    : bad('预签名 URL', `HTTP ${direct.status} body=${got.slice(0, 200)}`);
  await signedRequest({ method: 'DELETE', path: `/${bucket}/${presignKey}` });
}

// 16. 中文 / 空格 key 往返
{
  const name = 'probe/配置 备份.txt';
  const encoded = name.split('/').map(encodeURIComponent).join('/');
  const put = await signedRequest({
    method: 'PUT',
    path: `/${bucket}/${encoded}`,
    body: new TextEncoder().encode('中文内容\n'),
  });
  const get = await signedRequest({ method: 'GET', path: `/${bucket}/${encoded}` });
  const got = await get.text();
  put.status === 200 && get.status === 200 && got === '中文内容\n'
    ? ok('中文 key 往返', name)
    : bad('中文 key 往返', `PUT=${put.status} GET=${get.status} body=${got.slice(0, 60)}`);
  await signedRequest({ method: 'DELETE', path: `/${bucket}/${encoded}` });
}

// 17. 建桶 / 列桶 / 删桶：桶 = appRoot 下的真实目录，新建的必须出现在 ListBuckets 里
{
  // 固定名字：删桶不删目录，用时间戳会每次留一堆空目录
  const names = ['probe-live-a', 'probe-live-b'];

  for (const name of names) {
    const first = await signedRequest({ method: 'PUT', path: `/${name}` });
    const again = await signedRequest({ method: 'PUT', path: `/${name}` });
    first.status === 200 && again.status === 200
      ? ok('建桶', `${name}，重复建也成功`)
      : bad('建桶', `${name} 首次=${first.status} 重复=${again.status} ${(await first.text()).slice(0, 200)}`);
  }

  const xml = await (await signedRequest({ method: 'GET', path: '/' })).text();
  const missing = names.filter((name) => !xml.includes(`<Name>${name}</Name>`));
  missing.length === 0
    ? ok('ListBuckets 含新建桶', names.join('、'))
    : bad('ListBuckets 含新建桶', `缺 ${missing.join('、')}；${xml.slice(0, 300)}`);

  for (const name of names) await signedRequest({ method: 'DELETE', path: `/${name}` });
}

console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}\n`);
process.exit(failures === 0 ? 0 : 1);
