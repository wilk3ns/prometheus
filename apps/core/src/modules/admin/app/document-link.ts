import { MAX_READ_LINK_TTL_SECONDS, MIN_READ_LINK_TTL_SECONDS } from '@prometheus/infra-ports';

/**
 * How long a document link issued under a break-glass grant lives: `min(60, whole seconds left on the grant)`. `undefined` below 5 seconds (and for an expired grant): no link is issued, so a link
 * can never outlive its grant.
 */
export function readLinkTtlSeconds(grantExpiresAt: Date, now: Date): number | undefined {
  const remaining = Math.floor((grantExpiresAt.getTime() - now.getTime()) / 1000);
  const ttl = Math.min(MAX_READ_LINK_TTL_SECONDS, remaining);
  return ttl < MIN_READ_LINK_TTL_SECONDS ? undefined : ttl;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** The saved name of a downloaded document: its id, never a person's name or the name it was uploaded under. */
export function documentDownloadName(documentId: string, mime: string): string {
  return `document-${documentId}.${EXTENSIONS[mime] ?? 'bin'}`;
}
