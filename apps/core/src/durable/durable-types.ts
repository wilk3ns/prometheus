import { isUuid, type Uuid } from '@prometheus/kernel';

/**
 * What may cross a durable boundary (ENG-T6 TECH_CONSULT-18 1.1, 18a R-A/R-B). Workflow arguments and returns, step returns
 * and `DBOS.send` / `setEvent` / `writeStream` payloads are persisted verbatim in `dbos_core.*` and survive U-2 erasure of
 * the applicant, so they may carry no applicant data: only booleans, numbers, string LITERAL types and the closed list of
 * validated brands below, in readonly arrays and plain object types with literal keys. Plain `string`, template-literal
 * types, `any`, `unknown`, index signatures, `Date`, `Buffer`, `Map`, `Set`, class instances and `Error` are all rejected at
 * compile time by {@link Durable}, and independently by the compiler-API fitness test `test/fitness/dbos-durable-shapes.test.ts`.
 * Every brand is a unique-symbol brand (not forgeable inline) minted only by the validating constructors here and in
 * `./keys.ts`. A new brand needs a TECH_CONSULT.
 */
export type { Uuid };

declare const durableKeyBrand: unique symbol;
declare const sha256HexBrand: unique symbol;
declare const requirementCodeBrand: unique symbol;
declare const vendorConversationIdBrand: unique symbol;
declare const wikiNodeRefBrand: unique symbol;

/** Workflow ids, dedupe keys, object keys: built only by the functions of `./keys.ts`. */
export type DurableKey = string & { readonly [durableKeyBrand]: true };
export type Sha256Hex = string & { readonly [sha256HexBrand]: true };
/** A registry requirement code, `^[A-Z0-9_]{2,64}$`. */
export type RequirementCode = string & { readonly [requirementCodeBrand]: true };
/** An ElevenLabs conversation id (WF-11): vendor-assigned, no applicant data. */
export type VendorConversationId = string & { readonly [vendorConversationIdBrand]: true };
/** A wiki node row id (never a nodeKey): uuid for four layers, public curator slug for CITY / UNIVERSITY. */
export type WikiNodeRef = string & { readonly [wikiNodeRefBrand]: true };

export type Brands = Uuid | DurableKey | Sha256Hex | RequirementCode | VendorConversationId | WikiNodeRef;

type IsAny<T> = 0 extends 1 & T ? true : false;

/** type-fest `_IsStringLiteral`: an infinite string type (`string`, `x${string}`, `${number}`, `Uppercase<string>`) makes `Record<T, never>` an index signature, which `{}` extends. */
export type IsLiteral<T extends string> = {} extends Record<T, never> ? false : true;

type NonLiteralKey<K> = K extends string
  ? IsLiteral<K> extends true
    ? never
    : K
  : K extends number
    ? number extends K
      ? K
      : never
    : K; // symbol keys are always rejected

type HasOnlyLiteralKeys<T> = [keyof T] extends [never]
  ? false // {} and object
  : [NonLiteralKey<keyof T>] extends [never]
    ? true
    : false; // index and pattern signatures

export type Durable<T> =
  IsAny<T> extends true
    ? never
    : unknown extends T
      ? never
      : T extends string
        ? string extends T
          ? never
          : T extends Brands
            ? T
            : IsLiteral<T> extends true
              ? T
              : never
        : T extends number | boolean | null | undefined | void
          ? T
          : T extends
                | Date
                | Uint8Array
                | ArrayBuffer
                | Map<unknown, unknown>
                | Set<unknown>
                | Error
                | RegExp
                | Promise<unknown>
                | ((...a: never[]) => unknown)
            ? never
            : T extends readonly (infer U)[]
              ? readonly Durable<U>[]
              : T extends object
                ? HasOnlyLiteralKeys<T> extends true
                  ? { readonly [K in keyof T]: Durable<T[K]> }
                  : never
                : never; // bigint, symbol

/**
 * The compile-time gate: an empty rest parameter for a {@link Durable} shape and a required, impossible argument otherwise
 * (so the call fails with "Expected N arguments"). A `T extends Durable<T>` constraint would be circular.
 */
export type AssertDurable<T> = [T] extends [Durable<T>]
  ? []
  : [notDurable: 'the value is not a Durable shape: see durable-types.ts'];
export type AssertDurableArgs<A extends readonly unknown[]> = [A] extends [
  { readonly [K in keyof A]: Durable<A[K]> },
]
  ? []
  : [notDurable: 'a workflow argument is not a Durable shape: see durable-types.ts'];

/** Database-lane retry of one durable step: waits `intervalSeconds * backoffRate^(n-1)` between attempt n and n+1. */
export interface StepRetry {
  readonly maxAttempts: number;
  readonly intervalSeconds: number;
  readonly backoffRate: number;
}

/** The only door a workflow body has to the outside world: every effect and every decision-relevant read is a step. */
export interface DurableIo {
  step<T>(name: string, fn: () => Promise<T>, ...durable: AssertDurable<T>): Promise<T>;
  sleep(ms: number): Promise<void>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const REQUIREMENT_CODE_RE = /^[A-Z0-9_]{2,64}$/;
const VENDOR_CONVERSATION_RE = /^[A-Za-z0-9_.-]{8,128}$/;
const ANY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function toUuid(value: string): Uuid {
  if (!isUuid(value)) throw new RangeError('not a UUID');
  return value;
}
export function toSha256Hex(value: string): Sha256Hex {
  if (!SHA256_RE.test(value)) throw new RangeError('not a sha256 hex digest');
  return value as Sha256Hex;
}
export function toRequirementCode(value: string): RequirementCode {
  if (!REQUIREMENT_CODE_RE.test(value)) throw new RangeError('not a requirement code');
  return value as RequirementCode;
}
export function toVendorConversationId(value: string): VendorConversationId {
  if (!VENDOR_CONVERSATION_RE.test(value)) throw new RangeError('not a vendor conversation id');
  return value as VendorConversationId;
}

export const WIKI_NODE_LAYERS = [
  'COUNTRY',
  'CITY',
  'ORIGIN_EQUIVALENCY',
  'UNIVERSITY',
  'HOUSING',
  'PROGRAM_SPEC',
] as const;
export type WikiNodeLayer = (typeof WIKI_NODE_LAYERS)[number];

const WIKI_NODE_ID_RE: Readonly<Record<WikiNodeLayer, RegExp>> = {
  COUNTRY: ANY_UUID_RE,
  ORIGIN_EQUIVALENCY: ANY_UUID_RE,
  HOUSING: ANY_UUID_RE,
  PROGRAM_SPEC: ANY_UUID_RE,
  CITY: /^[A-Z]{2}-[A-Z0-9-]{1,61}$/, // at most 64 characters in all
  UNIVERSITY: /^[a-z0-9-]{1,64}$/,
};

/** Constant message, listed in the PII-free error registry (TC-18 1.2.3); never echoes the value. */
export class WikiNodeRefInvalid extends Error {
  override readonly name = 'WikiNodeRefInvalid';
  constructor(readonly layer: WikiNodeLayer) {
    super(`wiki node id does not match the ${layer} format`);
  }
}

export function toWikiNodeRef(layer: WikiNodeLayer, id: string): WikiNodeRef {
  if (!WIKI_NODE_ID_RE[layer].test(id)) throw new WikiNodeRefInvalid(layer);
  return id as WikiNodeRef;
}
