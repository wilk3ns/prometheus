import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LAST_BACKUP_FILE, recordInstant } from '../cli/backup/export-age.js';
import { runDown, type DownOptions } from '../cli/down.js';
import { SelfhostError } from '../cli/errors.js';
import { EVERY_VOLUME, pathsFor } from '../cli/layout.js';
import { Settings, writeSettings } from '../cli/settings.js';
import { dockerRunning, FakeDocker, when } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-down-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const PROJECT = 'prometheus-selfhost';

function fixture(running: boolean) {
  const paths = pathsFor(PROJECT, join(work, String(Math.random()).slice(2)));
  writeSettings(
    paths.settings,
    new Settings([
      ['SELFHOST_MODE', 'rehearsal'],
      ['PUBLIC_BASE_DOMAIN', 'prometheusedu.localhost'],
    ]),
  );
  writeFileSync(paths.edgeCaCopy, 'public cert');
  const volumes = [...EVERY_VOLUME].map((v) => `${PROJECT}_${v}`).join('\n');
  const docker = new FakeDocker([
    dockerRunning,
    when(['ps', '-a'], { stdout: running ? 'abc123\ndef456\n' : '' }),
    when(['volume', 'ls', '--filter'], { stdout: `${volumes}\n` }),
  ]);
  const said: string[] = [];
  let exports = 0;
  const down = (options: Partial<DownOptions>): Promise<void> =>
    runDown(
      { docker, project: PROJECT, paths, say: (line) => said.push(line) },
      {
        purgeData: false,
        confirm: undefined,
        exportErasures: () => ((exports += 1), Promise.resolve()),
        ...options,
      },
    );
  return { docker, paths, said, down, exported: () => exports };
}

const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] selfhost:down keeps all data; the purge removes every volume together, only with the typed name', () => {
  it('plain down runs `compose down` and never `volume rm` or `-v`', async () => {
    const f = fixture(true);
    await f.down({});
    const down = f.docker.calls.find((call) => call.args.includes('down'));
    expect(down?.args).toContain('-p');
    expect(down?.args[down.args.indexOf('-p') + 1]).toBe(PROJECT);
    expect(down?.args).not.toContain('-v');
    expect(down?.args).not.toContain('--volumes');
    expect(f.docker.called('volume', 'rm')).toBe(false);
  });

  it('control: --purge-data without the typed name is refused BEFORE anything is stopped or removed', async () => {
    for (const confirm of [undefined, '', 'prometheus-selfhost-smoke', 'PROMETHEUS-SELFHOST', 'yes']) {
      const f = fixture(true);
      const error = await refusal(f.down({ purgeData: true, confirm }));
      expect(error.code).toBe('PURGE_NOT_CONFIRMED');
      expect(error.status).toBe(2);
      expect(error.nextStep).toContain('--confirm prometheus-selfhost');
      expect(f.docker.calls).toEqual([]);
      expect(existsSync(f.paths.settings)).toBe(true);
    }
  });

  it("control: with the typed name ALL the project's volumes go in ONE `volume rm` (Postgres, MinIO and the rest together, never one alone) and the settings file goes", async () => {
    const f = fixture(false);
    await f.down({ purgeData: true, confirm: PROJECT });
    const removals = f.docker.calls.filter((call) => call.args[0] === 'volume' && call.args[1] === 'rm');
    expect(removals).toHaveLength(1);
    const removed = removals[0]?.args.slice(2) ?? [];
    expect(removed).toContain(`${PROJECT}_pg_data`);
    expect(removed).toContain(`${PROJECT}_minio_data`);
    expect(removed).toContain(`${PROJECT}_secrets_core`);
    expect(removed).toContain(`${PROJECT}_init_state`);
    expect(removed.every((name) => name.startsWith(`${PROJECT}_`))).toBe(true);
    expect(existsSync(f.paths.settings)).toBe(false);
    expect(existsSync(f.paths.edgeCaCopy)).toBe(false);
    // it was never backed up, so no backup needs its record of erasures
    expect(f.exported()).toBe(0);
  });

  it('nothing running: says so and exits cleanly', async () => {
    const f = fixture(false);
    await f.down({});
    expect(f.said[0]).toContain('Nothing of prometheus-selfhost is running');
    expect(f.docker.called('compose')).toBe(false);
  });
});

describe('[T8 P17.3] a purge of a deployment that was backed up', () => {
  const backedUp = (running: boolean) => {
    const f = fixture(running);
    recordInstant(f.paths, LAST_BACKUP_FILE, new Date('2026-12-24T03:00:00Z'));
    return f;
  };
  const purge = { purgeData: true, confirm: PROJECT };

  it('stops what writes, exports the record of erasures, and only then removes', async () => {
    const f = backedUp(true);
    const at: string[] = [];
    await f.down({
      ...purge,
      exportErasures: () => {
        at.push(...f.docker.calls.map(({ args }) => args.join(' ')));
        return Promise.resolve();
      },
    });
    expect(at.at(-1)).toContain('stop edge');
    expect(at.some((line) => line.startsWith('volume rm'))).toBe(false);
    expect(f.docker.called('volume', 'rm')).toBe(true);
  });

  it('CONTROL: an export that fails stops the purge, by name and with the reason; nothing is removed', async () => {
    const f = backedUp(true);
    const error = await refusal(
      f.down({ ...purge, exportErasures: () => Promise.reject(new Error('no such module')) }),
    );
    expect(error.code).toBe('PURGE_NEEDS_ERASURES');
    expect(error.details.join()).toContain('no such module');
    expect(f.docker.called('volume', 'rm')).toBe(false);
    expect(existsSync(f.paths.settings)).toBe(true);
    // unless those backups will never be restored
    await f.down({ ...purge, withoutErasuresExport: true });
    expect(f.exported()).toBe(0);
    expect(f.docker.called('volume', 'rm')).toBe(true);
  });

  it('takes the reports of earlier restores with it, and leaves the record of the trusted certificate', async () => {
    const f = fixture(false);
    writeFileSync(join(f.paths.generated, 'restore-report-20261224T030000Z.json'), '{}');
    writeFileSync(f.paths.trustRecord, '{}');
    await f.down({});
    expect(readdirSync(f.paths.generated)).toContain('restore-report-20261224T030000Z.json');
    await f.down(purge);
    expect(readdirSync(f.paths.generated)).toEqual(['trusted-ca.json']);
  });
});
