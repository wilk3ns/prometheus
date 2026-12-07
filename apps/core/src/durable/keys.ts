import type {
  DurableKey,
  IsLiteral,
  Sha256Hex,
  Uuid,
  VendorConversationId,
  WikiNodeLayer,
  WikiNodeRef,
} from './durable-types.js';

/**
 * The only constructors of {@link DurableKey} (workflow ids, dedupe keys, object keys): a LITERAL prefix followed by
 * validated ids and integers, so a key can never embed an applicant value (TECH_CONSULT-18 1.1). This file is one of the
 * three places allowed to mint a brand with `as` (the fitness test enforces it).
 */
type Part = Uuid | Sha256Hex | VendorConversationId | number;
type LiteralPrefix<P extends string> = IsLiteral<P> extends true ? P : never;

export function durableKey<P extends string>(
  prefix: LiteralPrefix<P>,
  ...parts: readonly Part[]
): DurableKey {
  for (const part of parts)
    if (typeof part === 'number' && !Number.isSafeInteger(part))
      throw new RangeError('a key part is an integer');
  return [prefix, ...parts.map(String)].join(':') as DurableKey;
}

/** `{prefix}:{id}:r{run}`: the id of a restarted run of a workflow keyed by one entity (run 0 is the unsuffixed original). */
export function durableRunKey<P extends string>(prefix: LiteralPrefix<P>, id: Uuid, run: number): DurableKey {
  if (!Number.isSafeInteger(run) || run < 0) throw new RangeError('a run counter is a non-negative integer');
  return (run === 0 ? `${prefix}:${id}` : `${prefix}:${id}:r${run}`) as DurableKey;
}

/** The vault object key of a document: `doc/{id}/q` (quarantine), `/c` (clean), `/p` (preview). */
export const documentObjectKey = (kind: 'q' | 'c' | 'p', documentId: Uuid): DurableKey =>
  `doc/${documentId}/${kind}` as DurableKey;

/** `wn:{LAYER}:{nodeId}:v{version}`: one version of one wiki node (the WF-02 "already requested" set). */
export function wikiNodeKey(layer: WikiNodeLayer, nodeId: WikiNodeRef, version: number): DurableKey {
  if (!Number.isSafeInteger(version) || version < 0)
    throw new RangeError('a node version is a non-negative integer');
  return `wn:${layer}:${nodeId}:v${version}` as DurableKey;
}

const PURGE_TAG = /^(u2|unattributed|[0-9]{4}-[0-9]{2}-[0-9]{2})$/;

/** `voice-vendor-purge:{conversation or slot}:{tag}`: the tag is `u2`, `unattributed` or a UTC day (the re-drive of that day). */
export function vendorPurgeKey(subject: VendorConversationId | Uuid, tag: string): DurableKey {
  if (!PURGE_TAG.test(tag)) throw new RangeError('unexpected vendor purge tag');
  return `voice-vendor-purge:${subject}:${tag}` as DurableKey;
}
