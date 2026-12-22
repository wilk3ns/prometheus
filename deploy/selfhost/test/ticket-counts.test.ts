import { describe, expect, it } from 'vitest';
import {
  TICKET_COUNTS_ENTRY,
  parseTicketCounts,
  readTicketCounts,
  ticketLines,
} from '../cli/ticket-counts.js';
import { FakeDocker, when } from './support/fake-docker.js';

/** [ENG-T8 P8b] `selfhost:status` shows the open P0 / P1 tickets and the unsent pages, and says so in words when it cannot read them. */
const head = ['compose', '-p', 'prometheus-probe-p8b-unit'];
const running = [{ Service: 'core', State: 'running' }];
const answering = (stdout: string, code = 0, stderr = ''): FakeDocker =>
  new FakeDocker([when(['compose'], { code, stdout, stderr })]);

describe('[ENG-T8 P8b] reading the ticket counts', () => {
  it('runs the counting entry inside the running core container and nothing else', async () => {
    const docker = answering('{"openP0":1,"openP1":2,"unsentPages":3}\n');
    const report = await readTicketCounts(docker, head, { hideEnv: ['X'] }, running);
    expect(report).toEqual({ kind: 'counts', openP0: 1, openP1: 2, unsentPages: 3 });
    expect(docker.calls.map((c) => c.args)).toEqual([
      [...head, 'exec', '-T', 'core', 'node', TICKET_COUNTS_ENTRY],
    ]);
    expect(docker.calls[0]?.options).toMatchObject({ hideEnv: ['X'], timeoutMs: 30_000 });
  });

  it('a stopped or missing core is unknown, and docker is not called', async () => {
    for (const rows of [
      [],
      [{ Service: 'core', State: 'exited' }],
      [{ Service: 'ops-api', State: 'running' }],
    ]) {
      const docker = answering('');
      expect(await readTicketCounts(docker, head, {}, rows)).toEqual({
        kind: 'unknown',
        why: 'core is not running',
      });
      expect(docker.calls).toEqual([]);
    }
  });

  it('a failing entry is an unreachable database, or older images; never zero', async () => {
    expect(await readTicketCounts(answering('', 1, 'ECONNREFUSED'), head, {}, running)).toEqual({
      kind: 'unknown',
      why: 'the database did not answer',
    });
    const older = await readTicketCounts(
      answering('', 1, "Error: Cannot find module '/app/x'"),
      head,
      {},
      running,
    );
    expect(older).toMatchObject({ kind: 'unknown', why: expect.stringContaining('older than this command') });
    expect(await readTicketCounts(answering('nothing'), head, {}, running)).toEqual({
      kind: 'unknown',
      why: 'the answer could not be read',
    });
  });

  it('CONTROL: a partial, negative or textual count is not an answer; other log lines are skipped', () => {
    for (const bad of [
      '{"openP0":1,"openP1":2}',
      '{"openP0":-1,"openP1":0,"unsentPages":0}',
      '{"openP0":"0","openP1":0,"unsentPages":0}',
      '[]',
      'null',
    ])
      expect(parseTicketCounts(bad), bad).toBeUndefined();
    expect(parseTicketCounts('{"event":"x"}\n{"openP0":0,"openP1":0,"unsentPages":0}\n')).toMatchObject({
      kind: 'counts',
    });
  });

  it('the printed lines, with the note when alerts are off', () => {
    const counts = { kind: 'counts', openP0: 1, openP1: 2, unsentPages: 3 } as const;
    expect(ticketLines(counts, false)).toEqual([
      'Tickets      unresolved P0: 1, P1: 2',
      'Pages        3 not sent',
    ]);
    expect(ticketLines(counts, true)[1]).toBe(
      'Pages        3 not sent (OPS_ALERTS is disabled: nothing is sent)',
    );
    expect(ticketLines({ kind: 'unknown', why: 'core is not running' }, true)).toEqual([
      'Tickets      unknown: core is not running',
    ]);
  });
});
