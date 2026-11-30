import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Cassette, writeCassette } from '@prometheus/ai';
import { synthesizeEvalCassettes } from './support/intake-eval.js';
import { CASSETTE_DIR, synthesizeIntakeCassettes } from './support/intake-scenarios.js';

/**
 * [T3-G6] The committed RTE-intake.chat replay cassettes are exactly the ones the chat scenarios need (a prompt,
 * schema or adapter change alters the keys and fails here). Regenerate deliberately: `UPDATE_CASSETTES=1 pnpm test`.
 */
describe('[T3-G6] intake chat replay cassettes are committed and current', () => {
  // T3 chat scenarios + the ENG-T4 Q6 eval corpus (30 cases, synthesized: see support/intake-eval.ts)
  const synthesized = [...synthesizeIntakeCassettes(), ...synthesizeEvalCassettes()];
  if (process.env['UPDATE_CASSETTES'] === '1') for (const c of synthesized) writeCassette(CASSETTE_DIR, c);

  it('every cassette a chat scenario needs is committed with identical content', () => {
    for (const c of synthesized) {
      const file = join(CASSETTE_DIR, `${c.key}.json`);
      expect(existsSync(file), `missing cassette ${c.note}`).toBe(true);
      expect(Cassette.parse(JSON.parse(readFileSync(file, 'utf8')))).toEqual(c);
    }
  });

  it('no stale intake-chat cassettes are left behind', () => {
    const wanted = new Set(synthesized.map((c) => `${c.key}.json`));
    const stale = readdirSync(CASSETTE_DIR)
      .filter((f) => f.endsWith('.json'))
      .filter((f) =>
        /^intake-(chat|eval) /.test(
          Cassette.parse(JSON.parse(readFileSync(join(CASSETTE_DIR, f), 'utf8'))).note,
        ),
      )
      .filter((f) => !wanted.has(f));
    expect(stale).toEqual([]);
  });
});
