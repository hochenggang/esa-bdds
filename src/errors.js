/**
 * S3 协议错误，直接映射为 <Error> XML 响应。
 */
export class S3Error extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = 'S3Error';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const errors = {
  accessDenied: (message = 'Access Denied.') =>
    new S3Error('AccessDenied', message, 403),

  signatureMismatch: () =>
    new S3Error(
      'SignatureDoesNotMatch',
      'The request signature we calculated does not match the signature you provided.',
      403,
    ),

  invalidAccessKey: () =>
    new S3Error('InvalidAccessKeyId', 'The access key id you provided does not exist.', 403),

  requestTimeSkewed: () =>
    new S3Error('RequestTimeTooSkewed', 'The difference between the request time and the server time is too large.', 403),

  requestExpired: () =>
    new S3Error('RequestExpired', 'Request has expired.', 403),

  missingAuth: () =>
    new S3Error('AccessDenied', 'Anonymous access is not allowed.', 403),

  authorizationHeaderMalformed: (message = 'The authorization header is malformed.') =>
    new S3Error('AuthorizationHeaderMalformed', message, 400),

  noSuchBucket: (bucket) =>
    new S3Error('NoSuchBucket', 'The specified bucket does not exist.', 404, { BucketName: bucket }),

  noSuchKey: (key) =>
    new S3Error('NoSuchKey', 'The specified key does not exist.', 404, { Key: key }),

  invalidArgument: (message, name, value) =>
    new S3Error('InvalidArgument', message, 400, { ArgumentName: name, ArgumentValue: value }),

  invalidBucketName: (bucket) =>
    new S3Error('InvalidBucketName', 'The specified bucket is not valid.', 400, { BucketName: bucket }),

  invalidDigest: () =>
    new S3Error('InvalidDigest', 'The Content-MD5 you specified is not valid.', 400),

  badDigest: () =>
    new S3Error('BadDigest', 'The Content-MD5 you specified did not match what we received.', 400),

  xAmzContentSha256Mismatch: () =>
    new S3Error(
      'XAmzContentSHA256Mismatch',
      'The provided x-amz-content-sha256 header does not match what was computed.',
      400,
    ),

  entityTooLarge: (max) =>
    new S3Error('EntityTooLarge', `Your proposed upload exceeds the maximum allowed size (${max} bytes).`, 400),

  notImplemented: (what = 'A header or query you provided implies functionality that is not implemented.') =>
    new S3Error('NotImplemented', what, 501),

  methodNotAllowed: (method, resource) =>
    new S3Error('MethodNotAllowed', `The specified method is not allowed against this resource.`, 405, {
      Method: method,
      ResourceType: resource,
    }),

  malformedXML: (message = 'The XML you provided was not well-formed.') =>
    new S3Error('MalformedXML', message, 400),

  /** 未完成授权，或 KV 中没有可用 token。503 会被 S3 客户端自动重试。 */
  needsAuth: (hint = '/-/auth') =>
    new S3Error(
      'ServiceUnavailable',
      `Baidu Pan is not authorized yet. Open ${hint} in a browser to finish the OAuth flow.`,
      503,
      { RetryAfter: 30 },
    ),

  /** 边缘函数每次执行最多 4 个子请求，用尽时让客户端重试（已完成的步骤会保留）。 */
  slowDown: (message = 'Too many upstream calls in one request. Retry this request; completed steps are kept.') =>
    new S3Error('SlowDown', message, 503),

  internal: (message = 'We encountered an internal error. Please try again.') =>
    new S3Error('InternalError', message, 500),
};

/** 把任意异常收敛成 S3Error，避免把栈信息泄露给客户端。 */
export function toS3Error(error) {
  if (error instanceof S3Error) return error;
  return errors.internal();
}
