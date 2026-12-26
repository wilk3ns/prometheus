/** What was erased, as the ledger holds it. */
export interface LedgerRow {
  readonly kind: 'ACCOUNT' | 'ART9_DOCUMENT';
  readonly subjectId: string;
  /** As Postgres writes it in UTC, to the microsecond: replayed unchanged. */
  readonly erasedAt: string;
}

/** An erasure that was asked for and waits (a refund or a dispute holds it): not in the ledger, because it has not happened. */
export interface PendingErasure {
  readonly applicantId: string;
  /** As Postgres writes it in UTC: the GDPR Art. 12(3) clock of the request runs from it. */
  readonly requestedAt: string;
}

/** One export holds the WHOLE ledger of its moment and every request that was waiting. */
export interface ErasuresPayload {
  readonly ledger: readonly LedgerRow[];
  readonly pending: readonly PendingErasure[];
}

const VERSION = 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

/** All six digits of the fraction: `psql` drops the zeros at its end and the core does not, and one instant must be one text. */
function canonical(instant: string): string {
  const [, seconds = '', fraction = '', offset = ''] =
    /^([^.+-]+-[^.+-]+-[^.+-]+)(?:\.(\d+))?([+-].*)$/.exec(instant) ?? [];
  return `${seconds}.${fraction.padEnd(6, '0')}${offset}`;
}

function ledgerRow(value: unknown): LedgerRow {
  const row = value as Partial<LedgerRow> | null;
  if (
    (row?.kind !== 'ACCOUNT' && row?.kind !== 'ART9_DOCUMENT') ||
    typeof row.subjectId !== 'string' ||
    !UUID.test(row.subjectId) ||
    typeof row.erasedAt !== 'string' ||
    !INSTANT.test(row.erasedAt)
  )
    throw new Error('not an erasure ledger row');
  return { kind: row.kind, subjectId: row.subjectId, erasedAt: canonical(row.erasedAt) };
}

function pendingErasure(value: unknown): PendingErasure {
  const row = value as Partial<PendingErasure> | null;
  if (
    typeof row?.applicantId !== 'string' ||
    !UUID.test(row.applicantId) ||
    typeof row.requestedAt !== 'string' ||
    !INSTANT.test(row.requestedAt)
  )
    throw new Error('not a pending erasure');
  return { applicantId: row.applicantId, requestedAt: canonical(row.requestedAt) };
}

/** Both directions check every row: what is written can be read again. */
export function serialisePayload(payload: ErasuresPayload): string {
  return JSON.stringify({
    version: VERSION,
    ledger: payload.ledger.map(ledgerRow),
    pending: payload.pending.map(pendingErasure),
  });
}

/** Version 1 was the ledger alone, a bare array (the exports `selfhost:backup --erasures-only` wrote before P17.3). */
export function parsePayload(text: string): ErasuresPayload {
  const raw = JSON.parse(text) as unknown;
  if (Array.isArray(raw)) return { ledger: raw.map(ledgerRow), pending: [] };
  const value = raw as { version?: unknown; ledger?: unknown; pending?: unknown } | null;
  if (value?.version !== VERSION || !Array.isArray(value.ledger) || !Array.isArray(value.pending))
    throw new Error('not an erasures payload of a known version');
  return { ledger: value.ledger.map(ledgerRow), pending: value.pending.map(pendingErasure) };
}
