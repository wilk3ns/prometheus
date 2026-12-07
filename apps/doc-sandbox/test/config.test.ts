import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_JOB_DEADLINE_MS, loadConfig } from '../src/config.js';

const jwk = join(mkdtempSync(join(tmpdir(), 'sbx-cfg-')), 'job.jwk');
writeFileSync(jwk, JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }));
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ JOB_PUBLIC_JWK_FILE: jwk, ...extra });

describe('[T5-M-C][TC-16 L-1] the sandbox deadline never exceeds what the client waits for', () => {
  it('defaults to the contract deadline and accepts a shorter one', () => {
    expect(loadConfig(env({})).jobDeadlineMs).toBe(DEFAULT_JOB_DEADLINE_MS);
    expect(loadConfig(env({ JOB_DEADLINE_MS: '3000' })).jobDeadlineMs).toBe(3000);
  });
  it.each(['120001', '0', '-5', 'abc'])('refuses to boot with JOB_DEADLINE_MS=%s', (v) => {
    expect(() => loadConfig(env({ JOB_DEADLINE_MS: v }))).toThrow(/JOB_DEADLINE_MS/);
  });
});
