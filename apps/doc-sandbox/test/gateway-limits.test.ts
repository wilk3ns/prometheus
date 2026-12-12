import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** [T6-G3][TC-18 2] the `sbx-gateway` forwarder is a bounded hop: 16 forks, 64 MiB, 64 pids (read from the compose file the stack runs). */
const compose = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'deploy', 'compose', 'compose.yaml'),
  'utf8',
);

const block = (service: string): string => {
  const start = compose.indexOf(`\n  ${service}:`);
  expect(start, `${service} is a compose service`).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n|\n[a-z]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

describe('[TC-18 2] sbx-gateway resource limits', () => {
  it('forks at most 16 children and holds 64 MiB / 64 pids', () => {
    const gateway = block('sbx-gateway');
    expect(gateway).toContain('max-children=16');
    expect(gateway).toMatch(/\n\s+mem_limit: 64m\n/);
    expect(gateway).toMatch(/\n\s+pids_limit: 64\n/);
  });

  it('CONTROL: the block parser does not bleed into the sandbox itself (its own limits are different)', () => {
    expect(block('doc-sandbox')).not.toContain('max-children');
    expect(block('doc-sandbox')).not.toMatch(/mem_limit: 64m/);
  });
});
