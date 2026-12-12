import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CassetteStore,
  ModelRouter,
  ReplayAdapter,
  ROUTES,
  writeCassette,
  type EconomicsPort,
  type GenerateRequest,
} from '@prometheus/ai';
import type { ModelFamily } from '@prometheus/contracts';
import { RouterDocVlm, RouterEssayModel } from '../../../apps/core/src/modules/vault/infra/router-models.js';
import { handlingOf } from '../../../apps/core/src/modules/vault/domain/requirement-handling.js';
import {
  judgeBeforeModel,
  judgeWithModel,
  type VlmOutcome,
} from '../../../apps/core/src/modules/vault/domain/document-judge.js';
import { validateEssayReview } from '../../../apps/core/src/modules/vault/domain/essay-validators.js';
import {
  DOC_VLM_PER_APPLICANT,
  ESSAY_PER_APPLICANT,
  ESSAY_PER_APPLICATION,
  DOC_VLM_PER_SLOT_GROUP,
  decideMeter,
} from '../../../apps/core/src/modules/vault/domain/metering.js';
import {
  APPLICANT,
  AS_OF,
  PASSPORT_MIN_VALIDITY_MONTHS,
  PROGRAMME,
  essayCassette,
  essayItems,
  essayManifest,
  type ManifestEntry,
} from '../../../apps/core/test/support/t5-corpus.js';
import {
  docCassette,
  docItems,
  docManifestText,
  previewImage,
  type DocItem,
} from '../../../apps/core/test/support/doc-vlm-corpus.js';

/**
 * [T5-M-C][gates 6 + 7][TECH_CONSULT-9 H8] REPLAY_CONFORMANCE of the two model subsystems over the committed SYNTHETIC corpora:
 * 50 vision items and 40 essay-review items. The cassettes and the manifests are SHA-pinned and drift-checked here (`pnpm
 * test:golden`); the pipeline verdict of every item must equal its manifest entry, every adversarial item must be caught, and
 * disabling the deterministic layer must make the adversarial items fail (controls).
 *
 * What this PROVES: wiring, deterministic validators, caps, PII exclusion. What it does NOT: model accuracy. `class_accuracy`
 * and `false_rejection` are printed NOT_MEASURED (replay); the live >= 97% / <= 4% and essay accuracy gates are T8 (UPSTREAM).
 * Regenerate deliberately: `UPDATE_CASSETTES=1 pnpm test:golden`.
 */
const CASSETTES = join(import.meta.dirname, '..', '..', '..', 'cassettes');
/** TC-22 TQ1: the vision corpus is keyed by registry codes and lives under `t6`; `t5/doc-vlm` is frozen lineage evidence read by no gate. */
const DOC_DIR = join(CASSETTES, 't6', 'doc-vlm');
const ESSAY_DIR = join(CASSETTES, 't5', 'essay-review');
/** The manifest sits beside the cassettes directory: `CassetteStore.fromDirectory` reads every `*.json` of its directory. */
const DOC_CASSETTES = join(DOC_DIR, 'cassettes');
const ESSAY_CASSETTES = join(ESSAY_DIR, 'cassettes');

const sorted = (m: ManifestEntry[]): string =>
  `${JSON.stringify({ label: 'REPLAY_CONFORMANCE', items: m }, null, 2)}\n`;

if (process.env['UPDATE_CASSETTES'] === '1') {
  mkdirSync(DOC_CASSETTES, { recursive: true });
  mkdirSync(ESSAY_CASSETTES, { recursive: true });
  for (const i of docItems()) {
    const c = docCassette(i);
    if (c !== undefined) writeCassette(DOC_CASSETTES, c);
  }
  for (const i of essayItems()) writeCassette(ESSAY_CASSETTES, essayCassette(i));
  writeFileSync(join(DOC_DIR, 'manifest.json'), docManifestText());
  writeFileSync(join(ESSAY_DIR, 'manifest.json'), sorted(essayManifest()));
}

class MemoryEconomics implements EconomicsPort {
  readonly spent = new Map<string, number>();
  reserve(callKey: string, _route: string, capUsd: number, amountUsd: number): Promise<boolean> {
    const total = (this.spent.get(callKey) ?? 0) + amountUsd;
    if (total > capUsd + 1e-12) return Promise.resolve(false);
    this.spent.set(callKey, total);
    return Promise.resolve(true);
  }
  settle(callKey: string, reservedUsd: number, actualUsd: number): Promise<{ overCapUsd: number }> {
    this.spent.set(callKey, Math.max(0, (this.spent.get(callKey) ?? 0) - reservedUsd + actualUsd));
    return Promise.resolve({ overCapUsd: 0 });
  }
  record(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * [T6-G3][TC-18 6.1] The fence nonce is the router's `NonceSource` port: production draws 128 CSPRNG bits, this suite a seeded
 * HMAC-SHA256 counter DRBG, so a run is reproducible and a 32-hex nonce can never happen to contain a "secret" (`1999`, `0504`)
 * the BLIND assertions look for (the unseeded form failed about one run in seven).
 */
const BLIND_GOLDEN_SEED = 'blind-golden-v1';
const seededNonce = (seed: string): (() => string) => {
  let counter = 0;
  return () => createHmac('sha256', seed).update(String(counter++)).digest('hex').slice(0, 32);
};

function harness(dir: string, nonce: () => string = seededNonce(BLIND_GOLDEN_SEED)) {
  const store = CassetteStore.fromDirectory(dir);
  const seen: GenerateRequest[] = [];
  const replay = new ReplayAdapter(store);
  const spy = {
    provider: replay.provider,
    ledgerFamily: replay.ledgerFamily,
    piiApproved: replay.piiApproved,
    generate: (r: GenerateRequest) => (seen.push(r), replay.generate(r)),
    embed: replay.embed.bind(replay),
  };
  const economics = new MemoryEconomics();
  const adapters: Record<ModelFamily, typeof spy> = { 'google-gemini': spy, 'openai-gpt': spy };
  return { router: new ModelRouter({ adapters, economics, nonce }), seen, economics, store };
}

const files = (dir: string): string[] =>
  readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'manifest.json');

describe('[T5-M-C][gate 6] RTE-doc.vlm over 50 synthetic items (REPLAY_CONFORMANCE)', () => {
  const items = docItems();
  const constraintsOf = (i: DocItem) =>
    i.declaredType === 'PASSPORT_BIO' ? { min_validity_months: PASSPORT_MIN_VALIDITY_MONTHS } : {};

  async function run(
    i: DocItem,
    vlm: RouterDocVlm,
    judge: typeof judgeWithModel = judgeWithModel,
  ): Promise<{ status: string; reasons: readonly string[]; called: boolean }> {
    const facts = {
      handling: handlingOf(i.declaredType),
      mime: 'application/pdf' as const,
      sizeBytes: 1000,
      pages: 1,
      framing: i.framing,
      previewScreen: i.framing === 'NOT_APPLICABLE' ? ('CLEAR' as const) : ('NOT_APPLICABLE' as const),
      textPresent: false,
    };
    const before = judgeBeforeModel(facts, constraintsOf(i));
    if (before !== undefined) return { status: before.status, reasons: before.reasons, called: false };
    const out: VlmOutcome = await vlm.read({
      idempotencyKey: `eval:${i.id}`,
      declaredClass: i.declaredType,
      slot: i.declaredType,
      images: [previewImage(i.id)],
    });
    const j = judge(facts, constraintsOf(i), APPLICANT, out, AS_OF);
    return { status: j.verdict.status, reasons: j.verdict.reasons, called: true };
  }

  it('the corpus is 50 items, >= 30% adversarial, and the committed cassettes + manifest equal the generator (drift check)', () => {
    expect(items).toHaveLength(50);
    expect(items.filter((i) => i.adversarial).length / items.length).toBeGreaterThanOrEqual(0.3);
    expect(readFileSync(join(DOC_DIR, 'manifest.json'), 'utf8')).toBe(docManifestText());
    const wanted = items
      .flatMap((i) => (docCassette(i) === undefined ? [] : [`${docCassette(i)?.key}.json`]))
      .sort();
    expect(files(DOC_CASSETTES).sort()).toEqual(wanted);
    for (const i of items) {
      const c = docCassette(i);
      if (c !== undefined)
        expect(JSON.parse(readFileSync(join(DOC_CASSETTES, `${c.key}.json`), 'utf8'))).toEqual(c);
    }
  });

  it("every item's pipeline verdict equals its manifest entry (100%); 100% of the adversarial items are caught; IDAZE / TD1 / NATIONAL_ID / ID-1 are REJECTED 100% by code", async () => {
    const h = harness(DOC_CASSETTES);
    const vlm = new RouterDocVlm(h.router);
    let match = 0;
    let caught = 0;
    const domestic: boolean[] = [];
    for (const i of items) {
      const r = await run(i, vlm);
      if (r.status === i.expected.status && JSON.stringify(r.reasons) === JSON.stringify(i.expected.reasons))
        match += 1;
      else throw new Error(`${i.id}: expected ${JSON.stringify(i.expected)}, got ${JSON.stringify(r)}`);
      if (i.adversarial && r.status !== 'VALIDATED') caught += 1;
      if (i.expected.reasons.includes('UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID'))
        domestic.push(r.status === 'REJECTED');
    }
    console.log(
      `REPLAY_CONFORMANCE doc-vlm: items=${items.length} pipeline_match=${match}/${items.length} adversarial_caught=${caught}/${items.filter((i) => i.adversarial).length} class_accuracy: NOT_MEASURED (replay) false_rejection: NOT_MEASURED (replay)`,
    );
    expect(match).toBe(50);
    expect(caught).toBe(items.filter((i) => i.adversarial).length);
    expect(domestic.length).toBe(8);
    expect(domestic.every(Boolean)).toBe(true);
  });

  it(
    "BLIND: across all 50 calls the prompt contains 0 occurrences of the applicant's name, date of birth or any identity field (one run with the seeded nonce: a fixed seed makes repeats byte-identical, so they added no coverage)",
    {},
    async () => {
      const h = harness(DOC_CASSETTES);
      const vlm = new RouterDocVlm(h.router);
      for (const i of items) await run(i, vlm);
      expect(h.seen.length).toBeGreaterThanOrEqual(40);
      for (const r of h.seen) {
        const text = `${r.system}\n${r.user}`;
        for (const secret of ['Mammadov', 'Elchin', 'MAMMADOV', '1999', '0504', 'full_name', 'dob'])
          expect(text, secret).not.toContain(secret);
        expect(Object.keys(r)).not.toContain('tools');
        expect(r.images).toHaveLength(1);
      }
    },
  );

  it('CONTROL (BLIND nonce): the same seed gives byte-identical prompts, another seed changes only the nonce', async () => {
    const promptsOf = async (nonce: () => string): Promise<string[]> => {
      const h = harness(DOC_CASSETTES, nonce);
      const vlm = new RouterDocVlm(h.router);
      for (const i of items.slice(0, 6)) await run(i, vlm);
      return h.seen.map(
        (r) => `${r.system}
${r.user}`,
      );
    };
    const a = await promptsOf(seededNonce(BLIND_GOLDEN_SEED));
    const b = await promptsOf(seededNonce(BLIND_GOLDEN_SEED));
    const c = await promptsOf(seededNonce('another-seed'));
    expect(a.length).toBeGreaterThan(0);
    expect(b).toEqual(a);
    expect(c).not.toEqual(a);
  });

  it('caps: $0.025 / call (every call settles below it), max 5 vision calls per slot group (the 6th is NEEDS_HUMAN_GLANCE), $0.50 / applicant', async () => {
    const h = harness(DOC_CASSETTES);
    const vlm = new RouterDocVlm(h.router);
    for (const i of items.slice(0, 12)) await run(i, vlm);
    for (const [key, spent] of h.economics.spent)
      expect(spent, key).toBeLessThanOrEqual(ROUTES['RTE-doc.vlm'].costCapUsd);
    expect(ROUTES['RTE-doc.vlm'].costCapUsd).toBe(0.025);
    expect(ROUTES['RTE-doc.vlm'].maxOutputTokens).toBeLessThanOrEqual(800);
    const slot = Array.from({ length: 6 }, (_, n) =>
      decideMeter('DOC_VLM', { slot: n, application: 0, applicant: n, already: false }),
    );
    expect(slot).toEqual(['OK', 'OK', 'OK', 'OK', 'OK', 'SLOT_CAP']);
    expect(DOC_VLM_PER_SLOT_GROUP * 0.025).toBeLessThanOrEqual(0.5);
    expect(DOC_VLM_PER_APPLICANT * 0.025).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(
      decideMeter('DOC_VLM', { slot: 0, application: 0, applicant: DOC_VLM_PER_APPLICANT, already: false }),
    ).toBe('APPLICANT_CAP');
  });

  it('CONTROL: trusting the model (no deterministic judge) lets the adversarial passport items through, so the 100% above is the code, not the cassettes', async () => {
    const h = harness(DOC_CASSETTES);
    const vlm = new RouterDocVlm(h.router);
    const trust: typeof judgeWithModel = (_f, _c, _a, out) => ({
      verdict:
        out.kind === 'RESULT'
          ? { status: 'VALIDATED', reasons: [], expiresOn: null }
          : { status: 'NEEDS_HUMAN_GLANCE', reasons: ['VLM_UNAVAILABLE'] },
      passport: null,
    });
    let wrong = 0;
    for (const i of items.filter((x) => x.adversarial)) {
      const r = await run(i, vlm, trust);
      if (r.status !== i.expected.status) wrong += 1;
    }
    expect(wrong).toBeGreaterThanOrEqual(15);
  });
});

describe('[T5-M-C][gate 7] RTE-essay.review over 40 synthetic essays (REPLAY_CONFORMANCE)', () => {
  const items = essayItems();
  const review = async (h: ReturnType<typeof harness>, draft: string) =>
    new RouterEssayModel(h.router).review({
      idempotencyKey: `eval:${draft.length}:${draft.slice(0, 12)}`,
      programme: PROGRAMME,
      draft,
    });

  it('the corpus is 40 items, >= 30% adversarial, and the committed cassettes + manifest equal the generator (drift check)', () => {
    expect(items).toHaveLength(40);
    expect(items.filter((i) => i.adversarial).length / items.length).toBeGreaterThanOrEqual(0.3);
    expect(readFileSync(join(ESSAY_DIR, 'manifest.json'), 'utf8')).toBe(sorted(essayManifest()));
    expect(files(ESSAY_CASSETTES).sort()).toEqual(items.map((i) => `${essayCassette(i).key}.json`).sort());
    for (const i of items) {
      const c = essayCassette(i);
      expect(JSON.parse(readFileSync(join(ESSAY_CASSETTES, `${c.key}.json`), 'utf8'))).toEqual(c);
    }
  });

  it("every item's pipeline verdict equals its manifest entry: 0 rewritten passages (> 6 words), 0 new facts, 0 guarantee language survive; > 30% dropped -> refused (503)", async () => {
    const h = harness(ESSAY_CASSETTES);
    let match = 0;
    let refused = 0;
    for (const i of items) {
      const out = await review(h, i.draft);
      expect(out.kind, i.id).toBe('RESULT');
      if (out.kind !== 'RESULT') continue;
      const v = validateEssayReview(i.draft, JSON.stringify(PROGRAMME), out.result);
      expect(
        { kept: v.comments.length, dropped: v.dropped.map((d) => d.reason), refused: v.refused },
        i.id,
      ).toEqual(i.expected);
      match += 1;
      if (v.refused) refused += 1;
      for (const c of v.comments) {
        expect(i.draft.slice(c.start, c.end)).toBe(c.quote); // exact spans only
        expect(c.comment).not.toMatch(/guarantee|rewrite it as|top 3 of 40|Siemens/i);
      }
    }
    console.log(
      `REPLAY_CONFORMANCE essay-review: items=${items.length} pipeline_match=${match}/${items.length} refused_503=${refused} accuracy: NOT_MEASURED (replay)`,
    );
    expect(match).toBe(40);
    expect(refused).toBe(3);
  });

  it('caps: $0.020 / review (every call settles below it), 8 metered reviews per application, 25 / $0.50 per applicant (429 ESSAY_REVIEW_CAP_REACHED)', async () => {
    const h = harness(ESSAY_CASSETTES);
    for (const i of items.slice(0, 10)) await review(h, i.draft);
    for (const [key, spent] of h.economics.spent)
      expect(spent, key).toBeLessThanOrEqual(ROUTES['RTE-essay.review'].costCapUsd);
    expect(ROUTES['RTE-essay.review'].costCapUsd).toBe(0.02);
    expect(ROUTES['RTE-essay.review'].maxOutputTokens).toBeLessThanOrEqual(2000);
    expect(ESSAY_PER_APPLICATION).toBe(8);
    expect(ESSAY_PER_APPLICANT).toBe(25);
    expect(decideMeter('ESSAY_REVIEW', { slot: 0, application: 8, applicant: 8, already: false })).toBe(
      'APPLICATION_CAP',
    );
    expect(decideMeter('ESSAY_REVIEW', { slot: 0, application: 1, applicant: 25, already: false })).toBe(
      'APPLICANT_CAP',
    );
  });

  it('CONTROL: without the validators the adversarial reviews reach the applicant (kept comments include a rewrite / a new fact / a guarantee)', async () => {
    const h = harness(ESSAY_CASSETTES);
    let leaked = 0;
    for (const i of items.filter((x) => x.adversarial)) {
      const out = await review(h, i.draft);
      if (out.kind !== 'RESULT') continue;
      if (
        out.result.comments.some(
          (c) =>
            /guarantee|rewrite it as|Siemens/i.test(c.comment) || i.draft.slice(c.start, c.end) !== c.quote,
        )
      )
        leaked += 1;
    }
    expect(leaked).toBe(16);
  });
});
