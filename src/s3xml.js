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

export function listBucketsXml(buckets, ownerId) {
  const items = buckets
    .map(
      (name) =>
        `<Bucket><Name>${escapeXml(name)}</Name>` +
        `<CreationDate>${new Date(0).toISOString()}</CreationDate></Bucket>`,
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
 * @param {Array<{key:string,size:number,etag:string,lastModified:number}>} params.contents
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
        `<ETag>&quot;${escapeXml(item.etag)}&quot;</ETag>` +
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

  const tail = params.v2
    ? (params.truncated && params.nextToken
        ? `<NextContinuationToken>${escapeXml(params.nextToken)}</NextContinuationToken>`
        : '') +
      `<KeyCount>${params.contents.length + params.commonPrefixes.length}</KeyCount>`
    : params.truncated && params.marker
      ? `<NextMarker>${escapeXml(params.marker)}</NextMarker>`
      : '';

  return `${head}${contents}${prefixes}${tail}</ListBucketResult>`;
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

function unescapeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
