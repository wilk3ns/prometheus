import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { opsWriteSurface, readInventory } from '../../../scripts/db-ops-write-surface.mjs';
import { functionBefore } from './support/session-as.js';

/**
 * [ENG-T8][ARCHITECT-0045-RULING-ADDENDUM item 9][ARCHITECT-0045-STOP-RULING (a)] `pnpm db:verify` holds the ops-api login against db/ops-api-write-surface.json: these are its red controls, over the real
 * database. A grant or a definition of a control exists only inside a transaction that is rolled back.
 */
const inventory = readInventory();
const failures = (over: Partial<typeof inventory> = {}): readonly string[] =>
  opsWriteSurface(adminSql, { ...inventory, ...over }).failures;
const failuresAfter = (change: string): readonly string[] =>
  opsWriteSurface((query) => adminSql(`BEGIN; ${change}; ${query}; ROLLBACK`), inventory).failures;
const RAISE = 'ops.raise_ticket(uuid,text,text,text,uuid,uuid,text,timestamp with time zone,jsonb,boolean)';

describe('[ENG-T8][0045-11][0045-17] db/ops-api-write-surface.json: every privilege of the login is decided', () => {
  it('test 11: nothing is left to decide, and without its entry ops.raise_ticket is named', () => {
    expect(failures()).toEqual([]);
    expect(failuresAfter('SELECT 1 WHERE false')).toEqual([]);
    expect(failures({ functions: inventory.functions.filter((f) => f.function !== RAISE) })).toEqual([
      `${RAISE} has no entry`,
    ]);
  });

  it('test 17: an entry that waits for a ruling is a failure, alone or beside a decision', () => {
    const waits = (keep: boolean) =>
      inventory.functions.map((f) =>
        f.function === RAISE
          ? { function: RAISE, ...(keep ? { guard: f.guard ?? '' } : {}), pending: 'architect' }
          : f,
      );
    expect(failures({ functions: waits(false) })).toEqual([`${RAISE} needs exactly one of guard, accepted`]);
    expect(failures({ functions: waits(true) })).toEqual([`${RAISE} says pending, which decides nothing`]);
  });

  it('test 17: a guard that only a comment of the function names is no guard; CONTROL: the same words in its code are', () => {
    const old = functionBefore('2026122400045', 'ops.raise_ticket');
    const saying = (words: string): readonly string[] =>
      failuresAfter(old.replace('\nBEGIN\n', `\nBEGIN\n${words}\n`));
    for (const comment of ['-- raised_by_ops', '/* a /* nested */ raised_by_ops */'])
      expect(saying(comment), comment).toEqual([`${RAISE} does not contain its guard raised_by_ops`]);
    expect(saying(`PERFORM '-- raised_by_ops';`)).toEqual([]);
  });

  it.each([
    ['inherits', 'WITH INHERIT TRUE, SET FALSE'],
    ['may only SET ROLE to', 'WITH INHERIT FALSE, SET TRUE'],
  ])('test 17: a second role the login %s is named', (_how, options) => {
    expect(failuresAfter(`GRANT app_core TO ops_api_server ${options}`)).toContain(
      'ops_api_server is a member of app_core',
    );
  });

  it.each([
    ['TRIGGER', 'GRANT TRIGGER ON ops.discrepancy_ticket TO ops_api', 'TRIGGER ops.discrepancy_ticket'],
    ['TRUNCATE', 'GRANT TRUNCATE ON msg.outbox TO ops_api_server', 'TRUNCATE msg.outbox'],
    ['REFERENCES', 'GRANT REFERENCES (id) ON msg.outbox TO PUBLIC', 'REFERENCES msg.outbox.id'],
    ['CREATE on a schema', 'GRANT CREATE ON SCHEMA ops TO ops_api', 'CREATE schema ops'],
    [
      'UPDATE on a sequence (setval)',
      'GRANT UPDATE ON SEQUENCE ops.admin_audit_log_id_seq TO ops_api',
      'UPDATE ops.admin_audit_log_id_seq',
    ],
  ])('a new %s is named', (_what, grant, name) => {
    expect(failuresAfter(grant)).toEqual([`${name} has no entry`]);
  });

  it('a sequence has its own list: missing, doubled and guarded entries are named', () => {
    const [id] = inventory.sequences;
    if (id === undefined) throw new Error('the inventory names no sequence');
    const name = `${id.privilege} ${id.sequence}`;
    expect(failures({ sequences: [] })).toEqual([`${name} has no entry`]);
    expect(failures({ sequences: [id, id] })).toEqual([`${name} has two entries`]);
    const { accepted: _accepted, ruling: _ruling, ...bare } = id;
    expect(failures({ sequences: [{ ...bare, guard: 'trg_any' }] })[0]).toContain(
      `${name} is not judged by trg_any`,
    );
  });
});
