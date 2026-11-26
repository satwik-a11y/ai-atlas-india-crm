'use strict';

/**
 * src/db/r2.js
 * Zero-dependency S3-compatible Cloudflare R2 Client & Mock Storage Adapter.
 *
 * Configured strictly via environment variables:
 * - R2_ACCOUNT_ID
 * - R2_BUCKET_NAME
 * - R2_ACCESS_KEY_ID
 * - R2_SECRET_ACCESS_KEY
 * - R2_ENDPOINT (defaults to https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com)
 * - R2_SNAPSHOT_PREFIX (defaults to 'snapshots/')
 *
 * Remediated in Phase 6.2.2:
 * - ListObjectsV2 GET protocol with list-type=2 and continuation-token pagination.
 * - Strict SigV4 canonical query string sorting and RFC 3986 encoding.
 * - Robust dependency-free XML parser for S3 ListBucketResult and Error payloads.
 * - HTTPS endpoint enforcement.
 * - 15-second request timeouts via AbortSignal.timeout.
 * - Bounded exponential backoff retries for transient errors (429, 5xx, network).
 * - Secret-safe error logging (redacts Authorization and credentials).
 */

const crypto = require('crypto');

/**
 * Strict RFC 3986 URI encoder for SigV4.
 * Node's encodeURIComponent does not encode !'()*
 */
function rfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/**
 * Dependency-free parser for S3 ListObjectsV2 XML response.
 * @param {string} xml
 * @returns {{ isTruncated: boolean, nextContinuationToken: string|null, contents: Array<{ key: string, size: number, updatedAt: string, etag: string }> }}
 */
function parseS3ListXml(xml) {
  if (!xml || typeof xml !== 'string') {
    return { isTruncated: false, nextContinuationToken: null, contents: [] };
  }

  // Parse IsTruncated
  const truncatedMatch = xml.match(/<IsTruncated>(true|false)<\/IsTruncated>/i);
  const isTruncated = truncatedMatch ? truncatedMatch[1].toLowerCase() === 'true' : false;

  // Parse NextContinuationToken
  const nextTokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/i);
  const nextContinuationToken = nextTokenMatch ? nextTokenMatch[1].trim() : null;

  // Parse Contents blocks
  const contents = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/gi;
  let match;

  while ((match = contentsRegex.exec(xml)) !== null) {
    const block = match[1];
    const keyMatch = block.match(/<Key>([^<]+)<\/Key>/i);
    const sizeMatch = block.match(/<Size>(\d+)<\/Size>/i);
    const lastModMatch = block.match(/<LastModified>([^<]+)<\/LastModified>/i);
    const etagMatch = block.match(/<ETag>([^<]+)<\/ETag>/i);

    if (keyMatch) {
      contents.push({
        key: keyMatch[1].trim(),
        size: sizeMatch ? parseInt(sizeMatch[1], 10) : 0,
        updatedAt: lastModMatch ? lastModMatch[1].trim() : new Date().toISOString(),
        etag: etagMatch ? etagMatch[1].replace(/&quot;|"/g, '').trim() : ''
      });
    }
  }

  return { isTruncated, nextContinuationToken, contents };
}

/**
 * Dependency-free parser for S3 Error XML response.
 * @param {string} xml
 * @returns {{ code: string, message: string }}
 */
function parseS3ErrorXml(xml) {
  if (!xml || typeof xml !== 'string') {
    return { code: 'UnknownError', message: 'Unknown error occurred' };
  }

  const codeMatch = xml.match(/<Code>([^<]+)<\/Code>/i);
  const messageMatch = xml.match(/<Message>([^<]+)<\/Message>/i);

  return {
    code: codeMatch ? codeMatch[1].trim() : 'UnknownError',
    message: messageMatch ? messageMatch[1].trim() : xml.replace(/<[^>]+>/g, ' ').trim().slice(0, 300)
  };
}

/**
 * Sanitize error message to prevent credential leakage in logs.
 * @param {string} msg
 * @returns {string}
 */
function sanitizeErrorMessage(msg) {
  if (!msg || typeof msg !== 'string') return '';
  return msg
    .replace(/AWS4-HMAC-SHA256\s+Credential=[^,\s]+/gi, 'AWS4-HMAC-SHA256 Credential=[REDACTED]')
    .replace(/Signature=[0-9a-fA-F]+/gi, 'Signature=[REDACTED]')
    .replace(/SignedHeaders=[^,\s]+/gi, 'SignedHeaders=[REDACTED]')
    .replace(/([?&]X-Amz-Signature=)[^&]+/gi, '$1[REDACTED]')
    .replace(/([?&]X-Amz-Credential=)[^&]+/gi, '$1[REDACTED]');
}

class R2Client {
  constructor(options = {}) {
    this.accountId = options.accountId || process.env.R2_ACCOUNT_ID;
    this.bucketName = options.bucketName || process.env.R2_BUCKET_NAME;
    this.accessKeyId = options.accessKeyId || process.env.R2_ACCESS_KEY_ID;
    this.secretAccessKey = options.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY;
    this.endpoint = options.endpoint || process.env.R2_ENDPOINT || (this.accountId ? `https://${this.accountId}.r2.cloudflarestorage.com` : null);
    this.prefix = options.prefix || process.env.R2_SNAPSHOT_PREFIX || 'snapshots/';
    if (!this.prefix.endsWith('/')) this.prefix += '/';

    // Mock storage backend (used in tests or when explicitly set)
    this._mockStore = options.mockStore || null;

    // Validate HTTPS if real endpoint is specified
    if (!this._mockStore && this.endpoint && !this.endpoint.startsWith('https://')) {
      throw new Error(`R2 endpoint must use HTTPS protocol: ${this.endpoint}`);
    }
  }

  isConfigured() {
    if (this._mockStore) return true;
    return !!(this.accountId && this.bucketName && this.accessKeyId && this.secretAccessKey);
  }

  setMockStore(storeMap) {
    this._mockStore = storeMap;
  }

  /**
   * Upload an object buffer.
   * @param {string} key
   * @param {Buffer|string} data
   * @param {object} [metadata]
   * @returns {Promise<{ key: string, etag: string, size: number }>}
   */
  async putObject(key, data, metadata = {}) {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    if (this._mockStore) {
      this._mockStore.set(key, {
        buffer,
        metadata,
        checksum,
        size: buffer.length,
        updatedAt: new Date().toISOString()
      });
      return { key, etag: checksum, size: buffer.length };
    }

    if (!this.isConfigured()) {
      throw new Error('Cloudflare R2 is not configured. Missing required R2 environment variables.');
    }

    return await this._sendS3Request('PUT', key, null, buffer, {
      'Content-Type': metadata.contentType || 'application/octet-stream',
      'x-amz-meta-sha256': checksum
    });
  }

  /**
   * Retrieve an object buffer.
   * @param {string} key
   * @returns {Promise<{ buffer: Buffer, metadata: object, size: number }>}
   */
  async getObject(key) {
    if (this._mockStore) {
      if (!this._mockStore.has(key)) {
        const err = new Error(`Object not found in R2: ${key}`);
        err.code = 'NoSuchKey';
        throw err;
      }
      const item = this._mockStore.get(key);
      return { buffer: item.buffer, metadata: item.metadata, size: item.size };
    }

    if (!this.isConfigured()) {
      throw new Error('Cloudflare R2 is not configured.');
    }

    return await this._sendS3Request('GET', key);
  }

  /**
   * Check object metadata.
   * @param {string} key
   * @returns {Promise<{ exists: boolean, size?: number, checksum?: string }>}
   */
  async headObject(key) {
    if (this._mockStore) {
      if (!this._mockStore.has(key)) return { exists: false };
      const item = this._mockStore.get(key);
      return { exists: true, size: item.size, checksum: item.checksum };
    }

    if (!this.isConfigured()) return { exists: false };

    try {
      const res = await this._sendS3Request('HEAD', key);
      return { exists: true, size: res.size, checksum: res.checksum };
    } catch (e) {
      return { exists: false };
    }
  }

  /**
   * List object keys matching a prefix using S3 ListObjectsV2.
   * Supports either prefix string or options object: { prefix, continuationToken, maxKeys, fetchAll }.
   * @param {string|object} [optionsOrPrefix]
   * @returns {Promise<Array<{ key: string, size: number, updatedAt: string }>>}
   */
  async listObjects(optionsOrPrefix = '') {
    let prefix = '';
    let continuationToken = null;
    let maxKeys = 1000;
    let fetchAll = true;

    if (typeof optionsOrPrefix === 'string') {
      prefix = optionsOrPrefix;
    } else if (optionsOrPrefix && typeof optionsOrPrefix === 'object') {
      prefix = optionsOrPrefix.prefix || '';
      continuationToken = optionsOrPrefix.continuationToken || null;
      if (optionsOrPrefix.maxKeys) maxKeys = optionsOrPrefix.maxKeys;
      if (typeof optionsOrPrefix.fetchAll === 'boolean') fetchAll = optionsOrPrefix.fetchAll;
    }

    const fullPrefix = prefix ? (prefix.startsWith(this.prefix) ? prefix : this.prefix + prefix) : this.prefix;

    if (this._mockStore) {
      const allResults = [];
      for (const [k, v] of this._mockStore.entries()) {
        if (k.startsWith(fullPrefix)) {
          allResults.push({ key: k, size: v.size, updatedAt: v.updatedAt });
        }
      }
      allResults.sort((a, b) => b.key.localeCompare(a.key));

      if (!fetchAll) {
        let startIndex = 0;
        if (continuationToken) {
          const idx = allResults.findIndex(r => r.key === continuationToken);
          if (idx >= 0) startIndex = idx + 1;
        }
        const page = allResults.slice(startIndex, startIndex + maxKeys);
        page.isTruncated = (startIndex + maxKeys) < allResults.length;
        page.nextContinuationToken = page.isTruncated ? page[page.length - 1].key : null;
        return page;
      }
      return allResults;
    }

    if (!this.isConfigured()) return [];

    // Real R2 S3 ListObjectsV2 execution with continuation token pagination
    const collected = [];
    let curToken = continuationToken;
    let iterations = 0;
    const MAX_PAGES = 50; // Guard against unbounded loops (50,000 objects max)

    do {
      iterations++;
      const queryParams = {
        'list-type': '2',
        'prefix': fullPrefix,
        'max-keys': String(maxKeys)
      };
      if (curToken) {
        queryParams['continuation-token'] = curToken;
      }

      // Empty string key targets bucket root for ListObjectsV2
      const res = await this._sendS3Request('GET', '', queryParams);
      const xmlText = res.buffer ? res.buffer.toString('utf8') : '';
      const parsed = parseS3ListXml(xmlText);

      collected.push(...parsed.contents);

      if (!fetchAll) {
        collected.isTruncated = parsed.isTruncated;
        collected.nextContinuationToken = parsed.nextContinuationToken;
        return collected;
      }

      curToken = parsed.isTruncated ? parsed.nextContinuationToken : null;
    } while (curToken && iterations < MAX_PAGES);

    return collected.sort((a, b) => b.key.localeCompare(a.key));
  }

  /**
   * Delete an object.
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async deleteObject(key) {
    if (this._mockStore) {
      return this._mockStore.delete(key);
    }
    if (!this.isConfigured()) return false;
    await this._sendS3Request('DELETE', key);
    return true;
  }

  /**
   * Internal AWS SigV4 signed REST request for S3/R2 endpoints.
   * Includes 15-second AbortSignal timeout, bounded exponential backoff retries,
   * proper SigV4 query string canonicalization, and credential-safe logging.
   *
   * @param {string} method - HTTP method (GET, PUT, HEAD, DELETE)
   * @param {string} key - Object key or empty string for bucket operations
   * @param {object|null} queryParams - Key/value query parameters
   * @param {Buffer|null} body - Request payload buffer
   * @param {object} extraHeaders - Custom headers
   * @returns {Promise<object>}
   */
  async _sendS3Request(method, key, queryParams = null, body = null, extraHeaders = {}) {
    if (this.endpoint && !this.endpoint.startsWith('https://')) {
      throw new Error(`R2 endpoint must use HTTPS protocol: ${this.endpoint}`);
    }

    const host = new URL(this.endpoint).host;
    const cleanKey = key ? (key.startsWith('/') ? key.slice(1) : key) : '';

    // SigV4 Canonical URI: /<bucketName>/<encodedKey> (or /<bucketName> when key is empty)
    const canonicalUri = cleanKey
      ? `/${this.bucketName}/${cleanKey.split('/').map(rfc3986).join('/')}`
      : `/${this.bucketName}`;

    // SigV4 Canonical Query String: RFC 3986 encoded, sorted by key
    let canonicalQueryString = '';
    let queryString = '';
    if (queryParams && typeof queryParams === 'object') {
      const keys = Object.keys(queryParams).sort();
      canonicalQueryString = keys
        .map(k => `${rfc3986(k)}=${rfc3986(queryParams[k])}`)
        .join('&');
      if (canonicalQueryString) {
        queryString = `?${canonicalQueryString}`;
      }
    }

    const fullUrl = `${this.endpoint.replace(/\/$/, '')}${canonicalUri}${queryString}`;

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.substring(0, 8);

    const payloadHash = body
      ? crypto.createHash('sha256').update(body).digest('hex')
      : crypto.createHash('sha256').update('').digest('hex');

    const headers = {
      'Host': host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      ...extraHeaders
    };

    // SigV4 Canonical Headers
    const signedHeaders = Object.keys(headers).map(k => k.toLowerCase()).sort().join(';');
    const canonicalHeaders = Object.keys(headers)
      .map(k => `${k.toLowerCase()}:${String(headers[k]).trim()}\n`)
      .sort()
      .join('');

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join('\n');

    const algorithm = 'AWS4-HMAC-SHA256';
    const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = [
      algorithm,
      amzDate,
      credentialScope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex')
    ].join('\n');

    // Key derivation
    const kDate = crypto.createHmac('sha256', `AWS4${this.secretAccessKey}`).update(dateStamp).digest();
    const kRegion = crypto.createHmac('sha256', kDate).update('auto').digest();
    const kService = crypto.createHmac('sha256', kRegion).update('s3').digest();
    const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers['Authorization'] = `${algorithm} Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    // Bounded retry loop (max 3 attempts for transient 429/5xx or network drops)
    const MAX_ATTEMPTS = 3;
    let lastError = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt - 1), 4000);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }

      try {
        const res = await fetch(fullUrl, {
          method,
          headers,
          body: body || undefined,
          signal: AbortSignal.timeout(15000)
        });

        if (!res.ok) {
          const errText = await res.text();
          const parsedErr = parseS3ErrorXml(errText);
          const sanitizedErr = sanitizeErrorMessage(parsedErr.message || errText);
          const err = new Error(`R2 HTTP ${res.status} [${parsedErr.code}]: ${sanitizedErr}`);
          err.status = res.status;
          err.code = parsedErr.code;

          // Retry strictly on 429 and 5xx server errors
          const isRetryable = res.status === 429 || (res.status >= 500 && res.status <= 504);
          if (isRetryable && attempt < MAX_ATTEMPTS - 1) {
            lastError = err;
            continue;
          }
          throw err;
        }

        if (method === 'HEAD') {
          const sizeHeader = res.headers.get('content-length');
          const metaSha = res.headers.get('x-amz-meta-sha256');
          return {
            exists: true,
            size: sizeHeader ? parseInt(sizeHeader, 10) : 0,
            checksum: metaSha || null
          };
        }

        if (method === 'GET') {
          const arrayBuf = await res.arrayBuffer();
          return { buffer: Buffer.from(arrayBuf), size: arrayBuf.byteLength };
        }

        return { key: cleanKey, size: body ? body.length : 0 };
      } catch (networkOrTimeoutErr) {
        const sanitizedMsg = sanitizeErrorMessage(networkOrTimeoutErr.message);
        const wrappedErr = new Error(`R2 Request Error: ${sanitizedMsg}`);
        wrappedErr.status = networkOrTimeoutErr.status;
        wrappedErr.code = networkOrTimeoutErr.code || networkOrTimeoutErr.name;

        // If it was an explicit HTTP client error (4xx not 429), don't retry
        if (networkOrTimeoutErr.status && networkOrTimeoutErr.status >= 400 && networkOrTimeoutErr.status < 500 && networkOrTimeoutErr.status !== 429) {
          throw wrappedErr;
        }

        lastError = wrappedErr;
        if (attempt === MAX_ATTEMPTS - 1) {
          throw lastError;
        }
      }
    }

    throw lastError || new Error('R2 Request failed after retries.');
  }
}

/**
 * Factory for creating an isolated Mock R2 client for tests.
 * @returns {R2Client}
 */
function createMockR2Client() {
  const store = new Map();
  const client = new R2Client({
    accountId: 'mock-account-id',
    bucketName: 'mock-bucket',
    accessKeyId: 'mock-access-key',
    secretAccessKey: 'mock-secret-key',
    endpoint: 'https://mock-account-id.r2.cloudflarestorage.com',
    prefix: 'snapshots/',
    mockStore: store
  });
  return client;
}

// Default singleton client
let _defaultClient = null;
function getR2Client() {
  if (!_defaultClient) {
    _defaultClient = new R2Client();
  }
  return _defaultClient;
}

module.exports = {
  R2Client,
  createMockR2Client,
  getR2Client,
  parseS3ListXml,
  parseS3ErrorXml,
  sanitizeErrorMessage,
  rfc3986
};
