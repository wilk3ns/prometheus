import type { ChainVerifyReport, ComplianceTable } from '@prometheus/contracts';
import { sha256Hex } from '@prometheus/kernel';
import type { DigestValue, FieldDigester } from './digests.js';
import { GENESIS_SHA256, REDACTABLE } from './records.js';

/**
 * Verifies one compliance hash chain (ENG-T4 `chain-verify`), before and after GDPR redaction:
 *  1. link: walking from the genesis hash, every record's `prev_record_sha256` is its predecessor's hash, every row
 *     is reached exactly once, and the last hash equals `compliance.chain_head`;
 *  2. record: `record_sha256 = sha256(prev_record_sha256 || field_digests_json::text)` (the trigger's formula, over
 *     the exact jsonb text Postgres hashed);
 *  3. content: every column still holding a value matches its keyed digest; a NULL is accepted only for a
 *     redactable personal column of a redacted row (its digest keeps proving what was there).
 */
export interface ChainRow {
  readonly id: string;
  readonly prevRecordSha256: string;
  readonly recordSha256: string;
  /** `field_digests_json::text` exactly as Postgres renders it. */
  readonly digestsText: string;
  readonly redactedAt: Date | null;
  readonly values: Readonly<Record<string, DigestValue>>;
}

export function verifyChain(
  table: ComplianceTable,
  rows: readonly ChainRow[],
  headSha256: string,
  digester: FieldDigester,
): ChainVerifyReport {
  const mismatches: Array<{ id: string; field: string }> = [];
  const redactable = new Set(REDACTABLE[table]);
  for (const row of rows) {
    let digests: Record<string, unknown>;
    try {
      digests = JSON.parse(row.digestsText) as Record<string, unknown>;
    } catch {
      mismatches.push({ id: row.id, field: '<field_digests_json>' });
      continue;
    }
    const fields = new Set([...Object.keys(digests), ...Object.keys(row.values)]);
    for (const field of fields) {
      const stored = digests[field];
      const value = row.values[field];
      if (typeof stored !== 'string' || value === undefined) {
        mismatches.push({ id: row.id, field });
        continue;
      }
      if (value === null && row.redactedAt !== null && redactable.has(field)) continue;
      if (!digester.matches(field, value, stored)) mismatches.push({ id: row.id, field });
    }
  }

  const byPrev = new Map<string, ChainRow>();
  let brokenAt: string | null = null;
  for (const row of rows) {
    if (byPrev.has(row.prevRecordSha256))
      brokenAt ??= row.id; // a fork: two records claim the same predecessor
    else byPrev.set(row.prevRecordSha256, row);
  }
  let cursor = GENESIS_SHA256;
  const visited = new Set<string>();
  for (
    let next = byPrev.get(cursor);
    next !== undefined && !visited.has(next.id);
    next = byPrev.get(cursor)
  ) {
    if (sha256Hex(next.prevRecordSha256 + next.digestsText) !== next.recordSha256) {
      brokenAt ??= next.id;
      break;
    }
    visited.add(next.id);
    cursor = next.recordSha256;
  }
  if (brokenAt === null && visited.size !== rows.length) {
    brokenAt = rows.find((r) => !visited.has(r.id))?.id ?? null;
  }
  const headMatches = cursor === headSha256;
  return {
    table,
    records: rows.length,
    redacted: rows.filter((r) => r.redactedAt !== null).length,
    digest_mismatches: mismatches,
    broken_at: brokenAt,
    head_matches: headMatches,
    ok: mismatches.length === 0 && brokenAt === null && headMatches,
  };
}

/** Anything that can load a chain (the Kysely store; tests). */
export interface ChainSource {
  loadChain(table: ComplianceTable): Promise<{ readonly rows: readonly ChainRow[]; readonly head: string }>;
}

/** Verifies both compliance chains (the `chain-verify` CLI and the ITs). */
export async function verifyComplianceChains(
  source: ChainSource,
  digester: FieldDigester,
): Promise<ChainVerifyReport[]> {
  const reports: ChainVerifyReport[] = [];
  for (const table of ['checkout_attestation_log', 'non_eu_vat_evidence'] as const) {
    const { rows, head } = await source.loadChain(table);
    reports.push(verifyChain(table, rows, head, digester));
  }
  return reports;
}
