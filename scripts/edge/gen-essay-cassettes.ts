/**
 * `pnpm exec tsx scripts/edge/gen-essay-cassettes.ts [--out <dir>]` (ENG-T7 M-R): writes the committed REPLAY cassettes of the essay review the browser journeys run
 * (`RTE-essay.review` over the smoke suite's real letter, for every BACHELOR programme the golden catalogue imports, so whichever two the seeded student buys is answered).
 * The key is the request's own material (route, prompt hash, tier, input hash), so a prompt change makes these stale: rerun this and commit the result (the journey then fails
 * loudly with a CASSETTE_MISS rather than silently answering). No model is called; the answer is a fixed one comment over the first words of the letter.
 * needs PROMETHEUS_VAULT_DIR (the vault's engineering/fixtures). Writes to `cassettes/` by default.
 */
import { join } from 'node:path';
import { writeCassette } from '../../packages/ai/src/index.js';
import { readGoldenPlan } from '../../apps/wiki-curator/src/curator/golden-importer.js';
import { essayCassette, entryOf, loadManifest } from '../../tests/e2e/support/smoke-docs.js';
import { ROOT } from '../../tests/e2e/support/smoke-kit.js';
import { GOLDEN_FILES, goldenPath } from '../../tests/e2e/test/support/golden.js';

interface Programme {
  readonly university: string;
  readonly programme: string;
  readonly degree_level: string;
  readonly admission_season: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

async function programmes(): Promise<Programme[]> {
  const found: Programme[] = [];
  for (const file of GOLDEN_FILES) {
    const plan = await readGoldenPlan(goldenPath(file));
    const university = plan.nodes.find((n) => n.layer === 'UNIVERSITY');
    for (const node of plan.nodes.filter((n) => n.layer === 'PROGRAM_SPEC')) {
      const program = (node.fields['program'] ?? node.fields) as Record<string, unknown>;
      const degree = text(program['degree_level'] ?? node.fields['degree_level']);
      if (degree !== 'BACHELOR') continue;
      found.push({
        university: text(university?.fields['name_en']),
        programme: text(program['name_en'] ?? node.fields['name_en']),
        degree_level: degree,
        admission_season: plan.season,
      });
    }
  }
  return found;
}

async function main(): Promise<void> {
  const at = process.argv.indexOf('--out');
  const out = at === -1 ? join(ROOT, 'cassettes') : String(process.argv[at + 1]);
  const letter = entryOf(loadManifest(), 'letter.pdf').expect.extracted_text ?? '';
  if (letter === '') throw new Error('the letter fixture has no extracted text in the manifest');
  const list = await programmes();
  if (list.length === 0) throw new Error('the golden catalogue yielded no BACHELOR programme');
  for (const p of list) {
    const cassette = essayCassette(letter, p);
    writeCassette(out, { ...cassette, note: `journey essay.review: ${p.programme} (${p.admission_season})` });
    console.log(`${cassette.key}  ${p.university} / ${p.programme}`);
  }
}

await main();
