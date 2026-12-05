/** S3 的 XML 序列化。手写而不是引入库：响应结构固定，且边缘环境没有 DOMParser。 */

const NS = 'http://s3.amazonaws.com/doc/2006-03-01/';

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

export function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

export function xmlResponse(body, status = 200, headers = {}) {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    status,
    headers: { 'content-type': 'application/xml; charset=utf-8', ...headers },
  });
}

export function errorXml(error, requestId) {
  const details = Object.entries(error.details ?? {})
    .map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`)
    .join('');
  return (
    `<Error><Code>${escapeXml(error.code)}</Code>` +
    `<Message>${escapeXml(error.message)}</Message>` +
    details +
    `<RequestId>${escapeXml(requestId)}</RequestId></Error>`
  );
}

/**
 * 桶列表。`createdAt` 是网盘目录的 server_ctime（Unix 秒），拿不到时回 1970 表示未知，
 * 不要用"现在"顶替——那会让客户端以为桶是刚建的。
 *
 * @param {Array<{name:string, createdAt:number|null}>} buckets
 */
export function listBucketsXml(buckets, ownerId) {
  const items = buckets
    .map(
      (bucket) =>
        `<Bucket><Name>${escapeXml(bucket.name)}</Name>` +
        `<CreationDate>${isoSeconds(bucket.createdAt)}</CreationDate></Bucket>`,
    )
    .join('');
  return (
    `<ListAllMyBucketsResult xmlns="${NS}">` +
    `<Owner><ID>${escapeXml(ownerId)}</ID><DisplayName>${escapeXml(ownerId)}</DisplayName></Owner>` +
    `<Buckets>${items}</Buckets></ListAllMyBucketsResult>`
  );
}

export function locationXml(region) {
  return `<LocationConstraint xmlns="${NS}">${escapeXml(region)}</LocationConstraint>`;
}

/**
 * @param {object} params
 * @param {string} params.name 桶名
 * @param {string} params.prefix
 * @param {string} params.delimiter
 * @param {number} params.maxKeys
 * @param {boolean} params.truncated
 * @param {string|undefined} params.nextToken 仅 v2
 * @param {string|undefined} params.marker 仅 v1 的 NextMarker
 * @param {Array<{key:string,size:number,lastModified:number}>} params.contents
 * @param {string[]} params.commonPrefixes
 * @param {boolean} params.v2
 */
export function listObjectsXml(params) {
  const contents = params.contents
    .map(
      (item) =>
        '<Contents>' +
        `<Key>${escapeXml(item.key)}</Key>` +
        `<LastModified>${new Date(item.lastModified).toISOString()}</LastModified>` +
        // 不算 MD5，所以没有 ETag 可给；缺这个元素 S3 客户端是允许的
        `<Size>${item.size}</Size>` +
        '<StorageClass>STANDARD</StorageClass></Contents>',
    )
    .join('');

  const prefixes = params.commonPrefixes
    .map((prefix) => `<CommonPrefixes><Prefix>${escapeXml(prefix)}</Prefix></CommonPrefixes>`)
    .join('');

  const head =
    `<ListBucketResult xmlns="${NS}">` +
    `<Name>${escapeXml(params.name)}</Name>` +
    `<Prefix>${escapeXml(params.prefix)}</Prefix>` +
    (params.v2 ? '' : `<Marker>${escapeXml(params.marker ?? '')}</Marker>`) +
    `<MaxKeys>${params.maxKeys}</MaxKeys>` +
    (params.delimiter ? `<Delimiter>${escapeXml(params.delimiter)}</Delimiter>` : '') +
    `<IsTruncated>${params.truncated ? 'true' : 'false'}</IsTruncated>`;

  return `${head}${contents}${prefixes}${listTail(params)}</ListBucketResult>`;
}

/** v2 用 NextContinuationToken + KeyCount；v1 用 NextMarker。 */
function listTail({ v2, truncated, nextToken, marker, contents, commonPrefixes }) {
  if (v2) {
    const next =
      truncated && nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : '';
    return `${next}<KeyCount>${contents.length + commonPrefixes.length}</KeyCount>`;
  }
  return truncated && marker ? `<NextMarker>${escapeXml(marker)}</NextMarker>` : '';
}

export function deleteResultXml(results) {
  const deleted = results
    .filter((item) => item.ok)
    .map((item) => `<Deleted><Key>${escapeXml(item.key)}</Key></Deleted>`)
    .join('');
  const failed = results
    .filter((item) => !item.ok)
    .map(
      (item) =>
        '<Error>' +
        `<Key>${escapeXml(item.key)}</Key>` +
        `<Code>${escapeXml(item.code)}</Code>` +
        `<Message>${escapeXml(item.message)}</Message></Error>`,
    )
    .join('');
  return `<DeleteResult xmlns="${NS}">${deleted}${failed}</DeleteResult>`;
}

/** 解析 `<Key>..</Key>` / `<Object><Key>..</Key></Object>`，够用即可。 */
export function parseDeleteKeys(xml) {
  const keys = [];
  const pattern = /<Key>([\s\S]*?)<\/Key>/g;
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    keys.push(unescapeXml(match[1]));
  }
  return keys;
}

/** Unix 秒 → S3 的 ISO8601；null 表示网盘没给时间，回 1970 表示未知。 */
function isoSeconds(seconds) {
  const value = Number(seconds);
  return new Date(value > 0 ? value * 1000 : 0).toISOString();
}

function unescapeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
