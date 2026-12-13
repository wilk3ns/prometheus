/**
 * WYSIWYS step-up hashing in the browser (ENG-T7 1.1, ADR-S-T7-14): `web-ops` computes `sha256(canonical_json(displayedPayload))` from the
 * very object its modal renders and binds the WebAuthn challenge to it. The server's definition is `payloadSha256` in packages/kernel
 * (`canonical-json.ts` + `step-up.ts`); this module is its byte-for-byte browser twin (SubtleCrypto instead of node:crypto), proven equal by
 * the shared vectors in test/wysiwys.test.ts and the property test tests/e2e-web/fitness/wysiwys-parity.test.ts.
 *
 * Canonical form, exactly as the server: object keys sorted by UTF-16 code unit, no whitespace, strings and numbers as `JSON.stringify`
 * writes them, a `Date` as its ISO string; `undefined`, functions, symbols, bigints, non-finite numbers and non-plain objects are refused
 * (never silently dropped), and nesting deeper than 64 is refused.
 */

export class CanonicalJsonError extends Error {
  override readonly name = 'CanonicalJsonError';
}

export const CANONICAL_JSON_MAX_DEPTH = 64;

export function canonicalJson(value: unknown): string {
  return serialize(value, '$', 0);
}

function serialize(value: unknown, path: string, depth: number): string {
  if (depth > CANONICAL_JSON_MAX_DEPTH)
    throw new CanonicalJsonError(
      `nesting deeper than ${String(CANONICAL_JSON_MAX_DEPTH)} at ${path.slice(0, 40)}`,
    );
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`non-finite number at ${path}`);
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value))
        return `[${value.map((item: unknown, i) => serialize(item, `${path}[${String(i)}]`, depth + 1)).join(',')}]`;
      if (value instanceof Date) return JSON.stringify(value.toISOString());
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null)
        throw new CanonicalJsonError(`unsupported object type at ${path}`);
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serialize(v, `${path}.${k}`, depth + 1)}`).join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`unsupported ${typeof value} at ${path}`);
  }
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** Lower-case hex SHA-256 of the UTF-8 bytes of `text` (SubtleCrypto: needs a secure context, which every Prometheus origin is). */
export async function sha256Hex(
  text: string,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<string> {
  const digest = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let out = '';
  for (const byte of digest) out += HEX[byte];
  return out;
}

/** The hash a step-up challenge is bound to: `sha256(canonical_json(payload))`, as the server's `payloadSha256`. */
export function payloadSha256(payload: unknown, subtle?: SubtleCrypto): Promise<string> {
  return sha256Hex(canonicalJson(payload), subtle);
}

/** A `Date` is mutable even when frozen (`setTime`), so a displayed payload carries ISO strings from the server instead: `never` here. */
export type DeepReadonly<T> = T extends (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends Date
    ? never
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/**
 * Freezes the displayed payload in place, all the way down, so the object the modal renders and the object it hashes cannot drift apart
 * between the render and the signature (ADR-S-T7-14). Total: it descends into already-frozen parents too (an `Object.freeze({ nested })`
 * still has a mutable `nested`), and it refuses anything freezing cannot make immutable or canonical JSON cannot carry as displayed data
 * (a `Date`, whose `setTime` survives `Object.freeze`; a Map, Set, typed array or class instance): render ISO strings from the server.
 */
export function deepFreeze<T>(value: T): DeepReadonly<T> {
  freezeAll(value, '$', new WeakSet());
  return value as DeepReadonly<T>;
}

function freezeAll(value: unknown, path: string, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  if (!Array.isArray(value)) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new CanonicalJsonError(
        `${value instanceof Date ? 'a Date' : 'a non-plain object'} cannot be frozen as displayed data at ${path.slice(0, 40)}`,
      );
  }
  seen.add(value);
  Object.freeze(value);
  for (const [key, child] of Object.entries(value as Record<string, unknown>))
    freezeAll(child, `${path}.${key}`, seen);
}
