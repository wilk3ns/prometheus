import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 P17.1][ARCHITECT-P17-SPEC section 4 item 1] nothing that guards integrity or paging lives in the Valkey the ops-api shares. A `startCooldown` in the core is a comfort towards one user; a scheduled job
 * is claimed in `ops.core_job_claim` (`JobClaimPort`), a page in `ops.ticket_page_sent`. A new use fails here until somebody decided which of the two it is.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const DECIDED: Readonly<Record<string, string>> = {
  'composition/feedback.ts': 'one feedback prompt per signed-in session',
  'modules/commerce/infra/commerce-runner.ts': 'the cooldown after a lock miss, over the in-process map',
  'modules/commerce/infra/in-process-cooldown.ts': 'that map',
  'modules/msg/app/telegram-service.ts': 'one answer per hour to a chat nobody linked',
};

const uses = (files: Readonly<Record<string, string>>): string[] =>
  Object.keys(files)
    .filter((file) => /\b(?:start|end)Cooldown\b/.test(files[file] ?? ''))
    .sort();
const sources = Object.fromEntries(
  readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => [
      relative(SRC, join(SRC, file)).split(sep).join('/'),
      readFileSync(join(SRC, file), 'utf8'),
    ]),
);

describe('[ENG-T8 P17.1] the Valkey claims of the core', () => {
  it('are the decided ones and no other', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(200);
    expect(uses(sources)).toEqual(Object.keys(DECIDED).sort());
  });

  it('CONTROL: a scheduled job that claims there is found', () => {
    expect(
      uses({ 'modules/econ/app/wf15.ts': `await this.d.rateLimit.startCooldown('wf15:breakers', 1)` }),
    ).toEqual(['modules/econ/app/wf15.ts']);
  });

  it('the checkout cooldown is wired to the in-process map', () => {
    expect(sources['composition/commerce.ts']).toContain(
      'new CommerceRunner(db, new InProcessCooldown(), log',
    );
  });
});
