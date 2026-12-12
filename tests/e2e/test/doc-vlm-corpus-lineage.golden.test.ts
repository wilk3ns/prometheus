import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cassetteMaterialFor, type Cassette } from '@prometheus/ai';
import { cassetteFileSha } from '../../../apps/core/test/support/t5-corpus.js';
import {
  docCassette,
  docItems,
  previewImage,
  type DocManifest,
} from '../../../apps/core/test/support/doc-vlm-corpus.js';

/**
 * [T6-M-0][TC-22 TQ1] lineage of the re-keyed vision corpus. `cassettes/t5/doc-vlm/` is frozen evidence (read by no other gate); the
 * T6 corpus must be the SAME corpus under the registry's codes: per item, the model answer is byte-identical, the cassette material
 * equals the T5 one once the requirement-code positions (`vars.declared_class`, `vars.slot`) are mapped back, and the two items that make
 * no model call have no cassette on either side. The expected verdicts are equal too, except the three CLASS_MAP items (H-3). Delete this test with `cassettes/t5/doc-vlm/` at T8.
 */
const CASSETTES = join(import.meta.dirname, '..', '..', '..', 'cassettes');
const T5 = join(CASSETTES, 't5', 'doc-vlm');
const T6 = join(CASSETTES, 't6', 'doc-vlm');

/** T6 registry code -> the T5 shorthand it replaced (`PASSPORT_BIO` is unchanged). */
const OLD_CODE: Readonly<Record<string, string>> = {
  TRANSCRIPT_OF_RECORDS: 'TRANSCRIPT',
  HIGH_SCHOOL_CERT_FINAL: 'DIPLOMA',
  PASSPORT_BIO: 'PASSPORT_BIO',
};

/**
 * The `doc.vlm` prompt hash the frozen T5 cassettes were recorded under. The prompt moved to 1.1.0 at T6 M-A4 (it now asks for
 * `instruction_language`, HUMAN-4): the T6 corpus is re-keyed under the new hash, the T5 one stays under this one, and every model answer is unchanged.
 */
const T5_PROMPT_HASH = '6a8e028be97f9bf9407709acac9ac2c174dead99a508e0a8aab4b4cb0350a863';

const H3_VERDICT = { status: 'REJECTED', reasons: ['CLASS_MISMATCH'] };
const H3_T5_VERDICT = { status: 'NEEDS_HUMAN_GLANCE', reasons: ['CLASS_MISMATCH'] };

interface T5Manifest {
  readonly label: string;
  readonly items: ReadonlyArray<{
    id: string;
    cassette_sha256: string | null;
    expected_pipeline_verdict: unknown;
    exercised_validator: string;
    adversarial: boolean;
  }>;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

function t5CassettesBySha(): Map<string, Cassette> {
  const dir = join(T5, 'cassettes');
  const out = new Map<string, Cassette>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const c = readJson<Cassette>(join(dir, f));
    out.set(cassetteFileSha(c), c);
  }
  return out;
}

/** Every disagreement between the T5 corpus and the T6 one, as readable strings (empty = same corpus). */
function lineageDiffs(t6Cassette: (id: string) => Cassette | undefined, t6Items = docItems()): string[] {
  const t5 = readJson<T5Manifest>(join(T5, 'manifest.json'));
  const bySha = t5CassettesBySha();
  const diffs: string[] = [];
  if (t5.items.length !== t6Items.length) diffs.push(`item count ${t5.items.length} vs ${t6Items.length}`);
  for (const item of t6Items) {
    const old = t5.items.find((x) => x.id === item.id);
    if (old === undefined) {
      diffs.push(`${item.id}: not in the T5 manifest`);
      continue;
    }
    if (old.exercised_validator !== item.validator) diffs.push(`${item.id}: validator changed`);
    if (old.adversarial !== item.adversarial) diffs.push(`${item.id}: adversarial flag changed`);
    // the ONE intended change of the cutover (H-3 = A, TC-18 3.4): a confident wrong class in a general slot is refused, not parked
    const h3 = item.validator === 'CLASS_MAP';
    const wanted = h3 ? H3_VERDICT : old.expected_pipeline_verdict;
    if (JSON.stringify(wanted) !== JSON.stringify(item.expected))
      diffs.push(`${item.id}: expected verdict changed`);
    if (h3 && JSON.stringify(old.expected_pipeline_verdict) !== JSON.stringify(H3_T5_VERDICT))
      diffs.push(`${item.id}: T5 CLASS_MAP verdict is not the interim glance`);
    const c6 = t6Cassette(item.id);
    if (old.cassette_sha256 === null || c6 === undefined) {
      if (old.cassette_sha256 !== null || c6 !== undefined)
        diffs.push(`${item.id}: a model call exists on one side only`);
      continue;
    }
    const c5 = bySha.get(old.cassette_sha256);
    if (c5 === undefined) {
      diffs.push(`${item.id}: T5 cassette ${old.cassette_sha256} not found`);
      continue;
    }
    if (JSON.stringify(c5.response) !== JSON.stringify(c6.response))
      diffs.push(`${item.id}: model answer differs`);
    const oldCode = OLD_CODE[item.declaredType];
    if (oldCode === undefined) {
      diffs.push(`${item.id}: no T5 code for ${item.declaredType}`);
      continue;
    }
    // the T5 material is what the T6 call would have hashed with the T5 code in the two requirement-code positions
    const expectedT5 = {
      ...cassetteMaterialFor(
        {
          route: 'RTE-doc.vlm',
          vars: { declared_class: oldCode, slot: oldCode },
          images: [previewImage(item.id)],
        },
        'gg.flash',
      ),
      promptHash: T5_PROMPT_HASH,
    };
    if (JSON.stringify(c5.material) !== JSON.stringify(expectedT5))
      diffs.push(`${item.id}: T5 material is not the T6 one under the T5 code`);
    if (c6.material.promptHash === T5_PROMPT_HASH)
      diffs.push(`${item.id}: the T6 corpus is not re-keyed to the current prompt`);
  }
  return diffs;
}

describe('[T6-M-0][TC-22 TQ1] the T6 vision corpus is the T5 corpus under registry codes', () => {
  const t6Manifest = readJson<DocManifest>(join(T6, 'manifest.json'));
  const generated = (id: string): Cassette | undefined => {
    const item = docItems().find((x) => x.id === id);
    return item === undefined ? undefined : docCassette(item);
  };

  it('50 items; per item the model answer is byte-identical, the material equals the T5 one under the mapped-back code, and the 2 no-call items have no cassette on either side', () => {
    expect(t6Manifest.items).toHaveLength(50);
    expect(t6Manifest.items.filter((i) => i.cassette_sha256 === null)).toHaveLength(2);
    expect(lineageDiffs(generated)).toEqual([]);
  });

  it('CONTROL: mutating one T6 model answer in memory fails the lineage; so does a wrong code mapping and a call that exists on one side only', () => {
    const first = docItems().find((i) => docCassette(i) !== undefined);
    if (first === undefined) throw new Error('no item with a cassette');
    const mutated = (id: string): Cassette | undefined => {
      const c = generated(id);
      return c !== undefined && id === first.id && c.response.kind === 'GENERATE'
        ? { ...c, response: { ...c.response, text: c.response.text.replace('0.', '0.1') } }
        : c;
    };
    expect(lineageDiffs(mutated)).toEqual([`${first.id}: model answer differs`]);
    const dropped = (id: string): Cassette | undefined => (id === first.id ? undefined : generated(id));
    expect(lineageDiffs(dropped)).toEqual([`${first.id}: a model call exists on one side only`]);
    // CONTROL: any other verdict edit is a diff (only the CLASS_MAP trio may differ)
    const flipped = docItems().map((i) =>
      i.id === first.id ? { ...i, expected: { status: 'REJECTED' as const, reasons: [] } } : i,
    );
    expect(lineageDiffs(generated, flipped)).toContain(`${first.id}: expected verdict changed`);
    // CONTROL: the trio at its T5 verdict (a glance) is a diff now
    const trio = docItems().filter((i) => i.validator === 'CLASS_MAP');
    expect(trio).toHaveLength(3);
    const old = docItems().map((i) =>
      i.validator === 'CLASS_MAP'
        ? { ...i, expected: { status: 'NEEDS_HUMAN_GLANCE' as const, reasons: ['CLASS_MISMATCH'] } }
        : i,
    );
    expect(lineageDiffs(generated, old)).toHaveLength(3);
    const remapped = docItems().map((i) =>
      i.id === first.id ? { ...i, declaredType: 'HIGH_SCHOOL_CERT_FINAL' as const } : i,
    );
    expect(lineageDiffs(generated, remapped).length).toBeGreaterThan(0);
  });
});
