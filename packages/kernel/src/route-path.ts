/**
 * The one normaliser of a page route before it is stored (feedback `route`, telemetry `path_norm`, session `landing_path_norm`): the query
 * string and the fragment are dropped (they carry magic-link and capability tokens), a parent-pay capability path `/p/<token>` becomes
 * `/p/[REDACTED]`, and every segment that is an identifier (UUID, a run of digits, a long token) becomes a placeholder. 256 characters at most.
 *
 * Percent-escapes are decoded (twice at most, so `%2540` is read as `@`) BEFORE the segments are read, because the detector that runs on the result
 * reads text, not escapes. A path that still holds an escape after two passes, or holds an invalid one, is not understood: `null`, never stored.
 * A path that holds a control character (C0, DEL, C1), raw or produced by decoding (`%00`, `%2500`), or a lone surrogate, is `null` too: the
 * database cannot hold a NUL, and no route has a control character in it.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const MAX_ROUTE_CHARS = 256;

function normaliseSegment(segment: string): string {
  if (UUID.test(segment)) return ':id';
  if (/^\d{3,}$/u.test(segment)) return ':n';
  if (/^eyJ/u.test(segment) || (segment.length >= 24 && /^[A-Za-z0-9_-]+$/u.test(segment))) return ':token';
  return segment;
}

/** C0, DEL and C1 controls and lone surrogates: nothing a route or the store can hold. */
const UNSTORABLE = /[\p{Cc}\p{Cs}]/u;

const ESCAPE = /%[0-9a-f]{2}/iu;
const MAX_DECODE_PASSES = 2;

/** `null` when the path is not valid percent-encoding or is encoded more than twice over. */
function decodeEscapes(path: string): string | null {
  let out = path;
  try {
    for (let pass = 0; pass < MAX_DECODE_PASSES && out.includes('%'); pass += 1)
      out = decodeURIComponent(out);
  } catch {
    return null;
  }
  return out.includes('%') && ESCAPE.test(out) ? null : out;
}

export function normalizeRoutePath(input: string): string | null {
  if (UNSTORABLE.test(input)) return null;
  let path = input.trim();
  // an absolute URL keeps its path only
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu, '');
  path = path.split(/[?#]/u)[0] ?? '';
  const decoded = decodeEscapes(path);
  if (decoded === null || UNSTORABLE.test(decoded)) return null;
  // an encoded `?` or `#` is a delimiter once decoded: what follows is dropped like any query
  path = decoded.split(/[?#]/u)[0] ?? '';
  if (!path.startsWith('/')) path = `/${path}`;
  const segments = path.split('/').slice(1);
  const out: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? '';
    if (out.length > 0 && out[out.length - 1] === 'p') {
      out.push('[REDACTED]');
      break;
    }
    out.push(normaliseSegment(segment));
  }
  return `/${out.join('/')}`.slice(0, MAX_ROUTE_CHARS);
}
