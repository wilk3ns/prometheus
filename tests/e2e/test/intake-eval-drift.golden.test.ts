import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVAL_FIXTURE, EVAL_FIXTURE_SHA256 } from '../../../apps/core/test/support/intake-eval.js';

/**
 * [T4-G8][Q6] The Q6 corpus is vendored byte for byte (the replay cassettes are keyed on it, CI has no vault): the
 * vendored copy must equal the vault's `engineering/fixtures/eval-intake-chat-30.json` and its pinned SHA-256.
 */
describe('[T4-G8][Q6] vendored eval corpus == vault corpus', () => {
  it('has the same bytes as the vault fixture', () => {
    const vault = process.env['PROMETHEUS_VAULT_DIR'];
    if (vault === undefined || !isAbsolute(vault)) throw new Error('PROMETHEUS_VAULT_DIR is required');
    const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
    expect(sha(join(vault, 'engineering', 'fixtures', 'eval-intake-chat-30.json'))).toBe(EVAL_FIXTURE_SHA256);
    expect(sha(EVAL_FIXTURE)).toBe(EVAL_FIXTURE_SHA256);
  });
});
