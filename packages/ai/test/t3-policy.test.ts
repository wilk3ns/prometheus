import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IntakeChatResult } from '@prometheus/contracts';
import { hostAllowed, hostMatchesPattern } from '@prometheus/kernel';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { CATALOG } from '../src/catalog.js';
import { ROUTES } from '../src/routes.js';
import { ModelRouter } from '../src/router.js';
import { MemoryEconomics, ScriptedAdapter, okJson } from './support.js';

const chatCall = {
  route: 'RTE-intake.chat' as const,
  dataClass: 'APPLICANT_PII' as const,
  idempotencyKey: 'chat:s:1',
  vars: { language: 'en', slot_catalog: 'x', current_slots: '{}' },
  untrusted: [{ kind: 'user' as const, url: 'about:applicant-chat', text: 'I study CS' }],
  schema: IntakeChatResult,
  schemaName: 'intake_chat_result',
};

describe('[T3-G8] APPLICANT_PII host allowlists in the ModelRouter (gemini-api hard-refused)', () => {
  it('intake routes carry APPLICANT_PII only', () => {
    expect(ROUTES['RTE-intake.chat'].allowedDataClasses).toEqual(['APPLICANT_PII']);
    expect(ROUTES['RTE-intake.extract_slots'].allowedDataClasses).toEqual(['APPLICANT_PII']);
    expect(ROUTES['RTE-intake.chat'].costCapUsd).toBe(0.02);
  });

  it('the consumer Gemini API is refused (POLICY_DENIED) and never called for applicant data', async () => {
    const reply = okJson({ reply: 'ok', slot_patches: [] });
    const openai = new ScriptedAdapter('openai-gpt', () => reply, false); // not on OPENAI_PII_ALLOWED_HOSTS
    const consumerGemini = new GeminiAdapter({ mode: 'direct', apiKey: 'k' });
    const econ = new MemoryEconomics();
    const router = new ModelRouter({
      adapters: { 'openai-gpt': openai, 'google-gemini': consumerGemini },
      economics: econ,
    });
    const r = await router.generate(chatCall);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.outcome).toBe('POLICY_DENIED');
    expect(openai.requests).toHaveLength(0);
    expect(econ.ledger.map((l) => l.outcome)).toEqual(['POLICY_DENIED', 'POLICY_DENIED']);
  });

  it('an allowlisted endpoint serves the turn', async () => {
    const openai = new ScriptedAdapter('openai-gpt', () => okJson({ reply: 'ok', slot_patches: [] }), true);
    const gemini = new ScriptedAdapter('google-gemini', () => okJson({}), false);
    const router = new ModelRouter({
      adapters: { 'openai-gpt': openai, 'google-gemini': gemini },
      economics: new MemoryEconomics(),
    });
    const r = await router.generate(chatCall);
    expect(r.ok && r.value.reply).toBe('ok');
  });

  it('host patterns: exact or one-label leading wildcard, never spanning a dot', () => {
    expect(hostMatchesPattern('acme.openai.azure.com', '*.openai.azure.com')).toBe(true);
    expect(hostMatchesPattern('a.b.openai.azure.com', '*.openai.azure.com')).toBe(false);
    expect(hostMatchesPattern('openai.azure.com', '*.openai.azure.com')).toBe(false);
    expect(hostMatchesPattern('europe-west3-aiplatform.googleapis.com', '*-aiplatform.googleapis.com')).toBe(
      true,
    );
    expect(hostMatchesPattern('evil.com-aiplatform.googleapis.com', '*-aiplatform.googleapis.com')).toBe(
      false,
    );
    expect(hostAllowed('api.openai.com', ['api.openai.com'])).toBe(true);
    expect(
      hostAllowed('generativelanguage.googleapis.com', [
        '*-aiplatform.googleapis.com',
        'aiplatform.googleapis.com',
      ]),
    ).toBe(false);
  });
});

describe('[T3-G2] catalog.ts == the official econ.rate_card seed of migration 0003', () => {
  it('every catalog tier price equals its seeded row', () => {
    const sql = readFileSync(
      new URL(
        '../../../db/migrations/202611270003_t3_identity_intake_and_persisted_matches.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const rows = new Map<string, number>();
    for (const m of sql.matchAll(
      /\('([a-z-]+)',\s*'([^']+)',\s*'([A-Z_0-9]+)',\s*([0-9.]+),\s*'2026-01-01'\)/g,
    )) {
      rows.set(`${m[1]}|${m[2]}|${m[3]}`, Number(m[4]));
    }
    expect(rows.size).toBe(12);
    expect(rows.get('elevenlabs|agents-standard|VOICE_MINUTE')).toBe(0.08);
    for (const spec of Object.values(CATALOG)) {
      if (spec.kind === 'EMBED') {
        expect(rows.get(`${spec.family}|${spec.model}|EMBED_1M_TOKENS`)).toBe(spec.inputUsdPer1M);
      } else {
        expect(rows.get(`${spec.family}|${spec.model}|INPUT_1M_TOKENS`)).toBe(spec.inputUsdPer1M);
        expect(rows.get(`${spec.family}|${spec.model}|OUTPUT_1M_TOKENS`)).toBe(spec.outputUsdPer1M);
      }
    }
  });
});
