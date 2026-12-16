import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [R1 early read M-1][ADR-S-T8-01] every process an image starts is named in `deploy/images/image-entries.json`, and the rule `prod-entry-never-local` (dependency-cruiser) covers each source it runs: a
 * Dockerfile `CMD` target that is not in the list, or a listed source the rule does not match, turns this red. The rule's `from` is built from the same list.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const entries = JSON.parse(readFileSync(join(REPO, 'deploy/images/image-entries.json'), 'utf8')) as Record<
  string,
  { cmd: string; source: string; from: string }
>;

/** The `CMD ["node", "<file>"]` lines of the Dockerfile that start a role (the HEALTHCHECK CMD runs `node -e`). */
function dockerfileCommands(): string[] {
  const text = readFileSync(join(REPO, 'deploy/images/Dockerfile'), 'utf8');
  return [...text.matchAll(/^CMD \["node", "([^"-][^"]*)"\]\s*$/gm)].map((m) => m[1] ?? '');
}

const ruleFrom = (): RegExp => {
  const loaded = createRequire(import.meta.url)(join(REPO, '.dependency-cruiser.cjs')) as {
    forbidden: { name: string; from: { path?: string } }[];
  };
  const rule = loaded.forbidden.find((r) => r.name === 'prod-entry-never-local');
  return new RegExp(rule?.from.path ?? '^$');
};

function sourceFiles(dir: string): string[] {
  return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(`${dir}/${e.name}`) : e.name.endsWith('.ts') ? [`${dir}/${e.name}`] : [],
  );
}

describe('[R1 M-1] the image entries and the prod-entry-never-local rule', () => {
  it('every Dockerfile CMD target is a listed image entry (and every listed entry is started by a CMD)', () => {
    const commands = dockerfileCommands();
    expect(commands.length).toBeGreaterThan(0);
    const listed = Object.values(entries).map((e) => e.cmd);
    for (const cmd of commands) expect(listed, `CMD ${cmd} is not in image-entries.json`).toContain(cmd);
    for (const cmd of listed) expect(commands, `${cmd} is listed but no CMD starts it`).toContain(cmd);
  });

  it('the rule matches the source of every listed entry, and every file the migrate image runs', () => {
    const from = ruleFrom();
    for (const [role, entry] of Object.entries(entries)) {
      expect(existsSync(join(REPO, entry.source)), `${role}: ${entry.source} does not exist`).toBe(true);
      expect(from.test(entry.source), `${role}: ${entry.source} is not under prod-entry-never-local`).toBe(
        true,
      );
    }
    for (const file of sourceFiles('apps/migrate/src'))
      expect(from.test(file), `${file} is not under prod-entry-never-local`).toBe(true);
  });

  it('CONTROL: a CMD target outside the list is detected, and the dev entries stay outside the rule', () => {
    const listed = Object.values(entries).map((e) => e.cmd);
    expect(listed).not.toContain('dist/init.js');
    const from = ruleFrom();
    for (const dev of [
      'apps/core/src/server.ts',
      'apps/core/src/ops-server.ts',
      'apps/core/src/composition/dev.ts',
    ])
      expect(from.test(dev), dev).toBe(false);
  });
});
