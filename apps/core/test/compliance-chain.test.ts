import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '@prometheus/kernel';
import {
  FieldDigester,
  GENESIS_SHA256,
  verifyChain,
  type ChainRow,
} from '../src/modules/compliance/index.js';

/**
 * [T4-G6] chain-verify really detects tampering: a changed value, a rewritten record hash, a removed record and a
 * stale head all fail; a redacted (NULLed) personal column passes because its keyed digest stays.
 */
const digester = new FieldDigester('k'.repeat(40));
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function chain(n: number): { rows: ChainRow[]; head: string } {
  const rows: ChainRow[] = [];
  let prev = GENESIS_SHA256;
  for (let i = 0; i < n; i += 1) {
    const values = {
      id: `00000000-0000-7000-8000-00000000000${i}`,
      client_ip: `10.0.0.${i}`,
      outcome: 'ACCEPTED',
    };
    const digestsText = canonicalJson(digester.digestAll(values));
    const record = sha(prev + digestsText);
    rows.push({
      id: values.id,
      prevRecordSha256: prev,
      recordSha256: record,
      digestsText,
      redactedAt: null,
      values,
    });
    prev = record;
  }
  return { rows, head: prev };
}

describe('[T4-G6] compliance chain verifier', () => {
  it('accepts an intact chain and a redacted personal column', () => {
    const { rows, head } = chain(3);
    expect(verifyChain('non_eu_vat_evidence', rows, head, digester).ok).toBe(true);
    const redacted = rows.map((r, i) =>
      i === 1 ? { ...r, redactedAt: new Date(), values: { ...r.values, client_ip: null } } : r,
    );
    expect(verifyChain('non_eu_vat_evidence', redacted, head, digester)).toMatchObject({
      ok: true,
      redacted: 1,
    });
  });

  it('rejects a changed value, a NULL on a non-redacted row, a rewritten hash, a missing record and a stale head', () => {
    const { rows, head } = chain(3);
    const changed = rows.map((r, i) =>
      i === 1 ? { ...r, values: { ...r.values, outcome: 'REJECTED' } } : r,
    );
    expect(verifyChain('non_eu_vat_evidence', changed, head, digester).digest_mismatches).toHaveLength(1);
    const nulled = rows.map((r, i) => (i === 1 ? { ...r, values: { ...r.values, client_ip: null } } : r));
    expect(verifyChain('non_eu_vat_evidence', nulled, head, digester).ok).toBe(false);
    const rewritten = rows.map((r, i) => (i === 1 ? { ...r, recordSha256: '1'.repeat(64) } : r));
    expect(verifyChain('non_eu_vat_evidence', rewritten, head, digester).broken_at).toBe(rows[1]?.id);
    expect(
      verifyChain('non_eu_vat_evidence', [rows[0] as ChainRow, rows[2] as ChainRow], head, digester).ok,
    ).toBe(false);
    expect(verifyChain('non_eu_vat_evidence', rows, rows[1]?.recordSha256 ?? '', digester).head_matches).toBe(
      false,
    );
  });
});
