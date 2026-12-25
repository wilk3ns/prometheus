import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';
import { isIP, type LookupFunction } from 'node:net';
import type { Kind } from './magic.js';
import type { UploadLink } from './put-headers.js';

/**
 * The sandbox's only network: presigned GET / PUT URLs to the object store. A static lookup allowlist (the container's
 * resolver is `127.0.0.1`, i.e. nothing): only the configured blob hosts resolve, any other name is refused BEFORE a socket
 * exists, so a hostile document cannot make the sandbox call out. The URL itself (a bearer secret) is never logged or kept.
 */
export class BlobFailure extends Error {
  override readonly name = 'BlobFailure';
}

export class TooLarge extends Error {
  override readonly name = 'TooLarge';
}

/**
 * The URL's target must be an allowlisted `host:port` and a NAME: a literal IP never reaches the resolver hook (Node skips the
 * lookup for an IP, so an allowlist of names alone would not stop a URL to an address), and a port other than the object
 * store's is refused.
 */
export function assertAllowedTarget(url: URL, allowed: readonly string[]): void {
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) throw new BlobFailure('IP-literal hosts are refused');
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port;
  if (!allowed.includes(`${url.hostname}:${port}`))
    throw new BlobFailure('target is not an allowed host:port');
}

function guardedLookup(allowed: readonly string[]): LookupFunction {
  const hosts = allowed.map((a) => a.slice(0, a.lastIndexOf(':')));
  return (hostname, options, callback) => {
    if (!hosts.includes(hostname)) {
      callback(Object.assign(new Error(`host not allowed: ${hostname}`), { code: 'ENOTFOUND' }), '', 4);
      return;
    }
    dnsLookup(hostname, options, callback);
  };
}

function requestFor(url: URL) {
  return url.protocol === 'https:' ? httpsRequest : httpRequest;
}

/** Streams `url` to `dest`, refusing more than `maxBytes`; returns the byte count and the SHA-256 of what was written. */
export function download(
  url: string,
  dest: string,
  maxBytes: number,
  allowedHosts: readonly string[],
  timeoutMs = 30_000,
): Promise<{ bytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    try {
      assertAllowedTarget(parsed, allowedHosts);
    } catch (e) {
      reject(e instanceof Error ? e : new BlobFailure('target refused'));
      return;
    }
    const req = requestFor(parsed)(
      parsed,
      { method: 'GET', lookup: guardedLookup(allowedHosts), timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new BlobFailure(`object store answered ${res.statusCode}`));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared > maxBytes) {
          res.destroy();
          reject(new TooLarge('declared length above the cap'));
          return;
        }
        const hash = createHash('sha256');
        const out = createWriteStream(dest, { mode: 0o600 });
        let bytes = 0;
        // destroying the file while a chunk is still being written fails that write (ERR_STREAM_DESTROYED): with no listener that is an unhandled 'error' that
        // kills the process, whatever the download already decided. The download's own verdict is the one that counts (a second reject is a no-op).
        out.on('error', (e) => reject(new BlobFailure(e.message)));
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            res.destroy();
            out.destroy();
            reject(new TooLarge('stream above the cap'));
            return;
          }
          hash.update(chunk);
          out.write(chunk);
        });
        res.on('end', () => out.end(() => resolve({ bytes, sha256: hash.digest('hex') })));
        res.on('error', (e) => reject(new BlobFailure(e.message)));
      },
    );
    req.on('timeout', () => req.destroy(new BlobFailure('download timed out')));
    req.on('error', (e) =>
      reject(e instanceof BlobFailure || e instanceof TooLarge ? e : new BlobFailure(e.message)),
    );
    req.end();
  });
}

/** A link that labels its object may only receive what it says: the label must be the type the sandbox produced. Call it before any request of the job's results leaves. */
export function assertProducedType(link: UploadLink, produced: Kind): void {
  const label = link.headers['content-type'];
  if (label !== undefined && label !== produced)
    throw new BlobFailure(`the link is for ${label}, the result is ${produced}`);
}

/** PUTs `body` to a presigned link with exactly the headers of the link and the length of the body. The sandbox adds no header of its own: what a store needs is the link's to say (ADR-S-T8-17). */
export function upload(
  link: UploadLink,
  body: Uint8Array,
  allowedHosts: readonly string[],
  timeoutMs = 30_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(link.url);
    try {
      assertAllowedTarget(parsed, allowedHosts);
    } catch (e) {
      reject(e instanceof Error ? e : new BlobFailure('target refused'));
      return;
    }
    const headers = { ...link.headers, 'content-length': body.length };
    const req = requestFor(parsed)(
      parsed,
      { method: 'PUT', lookup: guardedLookup(allowedHosts), timeout: timeoutMs, headers },
      (res) => {
        res.resume();
        if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new BlobFailure(`object store answered ${res.statusCode}`));
      },
    );
    req.on('timeout', () => req.destroy(new BlobFailure('upload timed out')));
    req.on('error', (e) => reject(new BlobFailure(e.message)));
    req.end(Buffer.from(body));
  });
}
