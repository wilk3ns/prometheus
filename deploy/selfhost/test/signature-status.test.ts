// T8 P6-4: the signature line of `selfhost:status`.
import { describe, expect, it } from 'vitest';
import { readSignatureDatabase, signatureLines } from '../cli/signature-status.js';
import { FakeDocker } from './support/fake-docker.js';

const REPLY = 'ClamAV 1.5.5/28196/Sun Nov 29 06:25:42 2026\n';
const running = [{ Service: 'clamd', State: 'running' }];

describe('[ADR-07] status shows the age of the signatures', () => {
  it('asks the running clamd and prints the age, with the P1 sentence past seven days', async () => {
    const docker = new FakeDocker([() => ({ stdout: REPLY })]);
    const report = await readSignatureDatabase(docker, ['compose'], {}, running);
    const lines = signatureLines(report, new Date('2026-12-22T12:00:00Z')).join('\n');
    expect(lines).toContain('database 28196, built 2026-11-29 (23 days old)');
    expect(lines).toContain('(P1)');
    expect(docker.calls[0]?.args.join(' ')).toContain('exec -T clamd');
  });

  it('CONTROL: a fresh database has one line; a stopped clamd is unknown and nothing is executed', async () => {
    const docker = new FakeDocker([() => ({ stdout: REPLY })]);
    const report = await readSignatureDatabase(docker, ['compose'], {}, running);
    expect(signatureLines(report, new Date('2026-11-30T00:00:00Z'))).toHaveLength(1);
    const idle = new FakeDocker([]);
    const stopped = await readSignatureDatabase(idle, ['compose'], {}, [
      { Service: 'clamd', State: 'exited' },
    ]);
    expect(signatureLines(stopped, new Date()).join()).toContain('not running');
    expect(idle.calls).toEqual([]);
  });
});
