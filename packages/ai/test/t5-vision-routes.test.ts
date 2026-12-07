import { describe, expect, it } from 'vitest';
import { DocVlmResult, EssayReviewResult } from '@prometheus/contracts';
import { ModelRouter } from '../src/router.js';
import { ROUTES } from '../src/routes.js';
import { CATALOG } from '../src/catalog.js';
import { loadPrompt } from '../src/prompts/registry.js';
import { MemoryEconomics, ScriptedAdapter, okJson } from './support.js';

/**
 * [T5-M-C][gate 1][GR-AI-034] the two applicant-document routes: Flash / Mini only, APPLICANT_PII only (the router refuses a
 * non-EU endpoint), no tools anywhere, rasters budgeted and carried in the request, never a name or a date of birth in a prompt.
 */
const IMAGE = {
  mime: 'image/jpeg' as const,
  base64: Buffer.from('jpeg').toString('base64'),
  sha256: 'a'.repeat(64),
};
const GOOD_VLM = {
  doc_class: 'TRANSCRIPT',
  confidence: 0.97,
  tamper_flags: [],
  mrz_lines: null,
  printed_name_latin: null,
  expiry_date: null,
};

describe('[T5-M-C][gate 1] route policy of RTE-doc.vlm and RTE-essay.review', () => {
  it.each(['RTE-doc.vlm', 'RTE-essay.review'] as const)(
    '%s is Flash / Mini ONLY, APPLICANT_PII only, bounded',
    (id) => {
      const route = ROUTES[id];
      expect([route.primary, route.fallback].sort()).toEqual(['gg.flash', 'oa.mini']);
      expect(route.allowedDataClasses).toEqual(['APPLICANT_PII']);
      for (const tier of [route.primary, route.fallback]) expect(['gg.flash', 'oa.mini']).toContain(tier);
      expect(CATALOG[route.primary].kind).toBe('GENERATE');
    },
  );

  it('caps: $0.025 / 800 output tokens per document, $0.020 / 2000 per essay review', () => {
    expect([ROUTES['RTE-doc.vlm'].costCapUsd, ROUTES['RTE-doc.vlm'].maxOutputTokens]).toEqual([0.025, 800]);
    expect([ROUTES['RTE-essay.review'].costCapUsd, ROUTES['RTE-essay.review'].maxOutputTokens]).toEqual([
      0.02, 2000,
    ]);
  });

  it('no request this router can build carries a tools member (the adapter request type has none)', async () => {
    const gemini = new ScriptedAdapter('google-gemini', () => okJson(GOOD_VLM), true);
    const router = new ModelRouter({
      adapters: {
        'google-gemini': gemini,
        'openai-gpt': new ScriptedAdapter('openai-gpt', () => okJson(GOOD_VLM), true),
      },
      economics: new MemoryEconomics(),
    });
    const result = await router.generate({
      route: 'RTE-doc.vlm',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: 'doc-1',
      vars: { declared_class: 'TRANSCRIPT', slot: 'TRANSCRIPT' },
      images: [IMAGE],
      schema: DocVlmResult,
      schemaName: 'doc_vlm',
    });
    expect(result.ok).toBe(true);
    const request = gemini.requests[0];
    expect(request?.images).toEqual([IMAGE]);
    expect(Object.keys(request ?? {})).not.toContain('tools');
  });

  it('a non-EU endpoint (not piiApproved, e.g. gemini-api direct) is refused for APPLICANT_PII: POLICY_DENIED on both candidates, nothing is sent', async () => {
    const direct = new ScriptedAdapter('google-gemini', () => okJson(GOOD_VLM), false);
    const mini = new ScriptedAdapter('openai-gpt', () => okJson(GOOD_VLM), false);
    const router = new ModelRouter({
      adapters: { 'google-gemini': direct, 'openai-gpt': mini },
      economics: new MemoryEconomics(),
    });
    const result = await router.generate({
      route: 'RTE-doc.vlm',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: 'doc-2',
      vars: { declared_class: 'TRANSCRIPT', slot: 'TRANSCRIPT' },
      images: [IMAGE],
      schema: DocVlmResult,
      schemaName: 'doc_vlm',
    });
    expect(result.ok).toBe(false);
    expect(direct.requests).toHaveLength(0);
    expect(mini.requests).toHaveLength(0);
  });

  it('OFFICIAL_SOURCE_ONLY is refused on both routes (an applicant document is never "official source")', async () => {
    const router = new ModelRouter({
      adapters: {
        'google-gemini': new ScriptedAdapter('google-gemini', () => okJson({}), true),
        'openai-gpt': new ScriptedAdapter('openai-gpt', () => okJson({}), true),
      },
      economics: new MemoryEconomics(),
    });
    const r = await router.generate({
      route: 'RTE-essay.review',
      dataClass: 'OFFICIAL_SOURCE_ONLY',
      idempotencyKey: 'e-1',
      vars: { programme: '{}' },
      schema: EssayReviewResult,
      schemaName: 'essay',
    });
    expect(r).toMatchObject({ ok: false, outcome: 'POLICY_DENIED' });
  });

  it('prompts carry NO applicant identity variable: the VLM prompt takes exactly declared_class and slot, the essay prompt exactly programme', () => {
    const vars = (id: string) =>
      [
        ...loadPrompt(id).system.matchAll(/\{\{([a-z_]+)\}\}/g),
        ...loadPrompt(id).userTemplate.matchAll(/\{\{([a-z_]+)\}\}/g),
      ].map((m) => m[1]);
    expect(new Set(vars('doc.vlm').filter((v) => v !== 'nonce' && v !== 'untrusted'))).toEqual(
      new Set(['declared_class', 'slot']),
    );
    expect(new Set(vars('essay.review').filter((v) => v !== 'nonce' && v !== 'untrusted'))).toEqual(
      new Set(['programme']),
    );
    expect(loadPrompt('doc.vlm').system).not.toMatch(/full_name|date of birth|\bdob\b/i);
  });

  it('a raster is budgeted: the reservation grows with the images, so a route cap that cannot hold them is a BUDGET refusal', async () => {
    const gemini = new ScriptedAdapter('google-gemini', () => okJson(GOOD_VLM), true);
    const router = new ModelRouter({
      adapters: {
        'google-gemini': gemini,
        'openai-gpt': new ScriptedAdapter('openai-gpt', () => okJson(GOOD_VLM), true),
      },
      economics: new MemoryEconomics(),
    });
    const images = Array.from({ length: 200 }, () => IMAGE);
    const r = await router.generate({
      route: 'RTE-doc.vlm',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: 'doc-big',
      vars: { declared_class: 'TRANSCRIPT', slot: 'TRANSCRIPT' },
      images,
      schema: DocVlmResult,
      schemaName: 'doc_vlm',
    });
    expect(r).toMatchObject({ ok: false, outcome: 'BUDGET' });
    expect(gemini.requests).toHaveLength(0);
  });
});
