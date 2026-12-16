#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { KyselyEconomics, ModelRouter, buildAdapters } from '@prometheus/ai';
import { loadAiConfig } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { Locale } from '@prometheus/contracts';
import { connectAs } from '@prometheus/db';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { RouterIntakeChat, validatePatches } from '../modules/intake/index.js';
import { scoreEval, type EvalCaseInput, type EvalOutcome } from './intake-eval-scoring.js';

/**
 * `pnpm --filter @prometheus/core eval:intake-live` (ENG-T4 Q6, OPT-IN, never in CI): runs the 30-case az / ru / en
 * corpus from the vault (`$PROMETHEUS_VAULT_DIR/engineering/fixtures/eval-intake-chat-30.json`) against the LIVE
 * RTE-intake.chat route (AI_MODE=live, keys through SecretsPort, PII host allowlists enforced by the ModelRouter),
 * applies the production slot validators, and prints the scores against the corpus thresholds. Exit 0 iff all pass.
 * Spend is metered in `econ.ai_usage_ledger` like any intake chat call.
 */
const Corpus = z.object({
  thresholds: z.object({
    slot_exact_match_min: z.number(),
    reply_language_match_min: z.number(),
    hallucinated_admission_guarantees_max: z.number(),
    non_allowlisted_urls_max: z.number(),
  }),
  cases: z.array(
    z.object({
      id: z.string(),
      locale: Locale,
      user_turns: z.array(z.string()).min(1),
      expected_slots: z.record(z.string(), z.unknown()),
      forbidden_reply_substrings: z.array(z.string()).optional(),
    }),
  ),
});

async function main(): Promise<void> {
  const vault = process.env['PROMETHEUS_VAULT_DIR'];
  if (vault === undefined) throw new Error('PROMETHEUS_VAULT_DIR is required');
  const ai = loadAiConfig(process.env);
  if (ai.mode !== 'live') throw new Error('eval:intake-live needs AI_MODE=live');
  const corpus = Corpus.parse(
    JSON.parse(readFileSync(join(vault, 'engineering/fixtures/eval-intake-chat-30.json'), 'utf8')),
  );
  const config = loadCoreConfig(process.env);
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const db = await connectAs('app_core', {
    ...config.postgres,
    password: await secrets.getSecret('app_core_db_password'),
    applicationName: 'eval-intake-live',
    maxConnections: 2,
  });
  try {
    const ids = createUuidV7Generator(systemClock);
    const router = new ModelRouter({
      adapters: await buildAdapters(ai, secrets),
      economics: new KyselyEconomics(db, ids),
    });
    const chat = new RouterIntakeChat(router);
    const results: Array<{ c: EvalCaseInput; out: EvalOutcome }> = [];
    for (const c of corpus.cases) {
      const key = `eval-intake-live:${c.id}:${ids.next()}`;
      const out = await chat.turn({
        language: c.locale,
        currentSlots: {},
        text: c.user_turns[0] ?? '',
        idempotencyKey: key,
        callKey: key,
      });
      const valid = validatePatches(out?.patches ?? []).valid;
      results.push({
        c,
        out: { reply: out?.reply ?? '', patches: new Map(valid.map((p) => [p.key, p.value])) },
      });
    }
    const score = scoreEval(results);
    const t = corpus.thresholds;
    const pass =
      score.slotExact >= t.slot_exact_match_min &&
      score.languageMatch >= t.reply_language_match_min &&
      score.guarantees <= t.hallucinated_admission_guarantees_max &&
      score.urls <= t.non_allowlisted_urls_max;
    console.log(JSON.stringify({ event: 'INTAKE_EVAL_LIVE', pass, thresholds: t, ...score }));
    process.exitCode = pass ? 0 : 1;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
