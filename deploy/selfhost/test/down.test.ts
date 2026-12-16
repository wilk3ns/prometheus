import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runDown } from '../cli/down.js';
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
  const volumes = [...EVERY_VOLUME]
    .filter((v) => v !== 'valkey_data')
    .map((v) => `${PROJECT}_${v}`)
    .join('\n');
  const docker = new FakeDocker([
    dockerRunning,
    when(['ps', '-a'], { stdout: running ? 'abc123\ndef456\n' : '' }),
    when(['volume', 'ls', '--filter'], { stdout: `${volumes}\n` }),
  ]);
  return { docker, paths, say: (): void => undefined };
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
    await runDown(
      { docker: f.docker, project: PROJECT, paths: f.paths, say: f.say },
      { purgeData: false, confirm: undefined },
    );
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
      const error = await refusal(
        runDown(
          { docker: f.docker, project: PROJECT, paths: f.paths, say: f.say },
          { purgeData: true, confirm },
        ),
      );
      expect(error.code).toBe('PURGE_NOT_CONFIRMED');
      expect(error.status).toBe(2);
      expect(error.nextStep).toContain('--confirm prometheus-selfhost');
      expect(f.docker.calls).toEqual([]);
      expect(existsSync(f.paths.settings)).toBe(true);
    }
  });

  it("control: with the typed name ALL the project's volumes go in ONE `volume rm` (Postgres, MinIO and the rest together, never one alone) and the settings file goes", async () => {
    const f = fixture(false);
    await runDown(
      { docker: f.docker, project: PROJECT, paths: f.paths, say: f.say },
      { purgeData: true, confirm: PROJECT },
    );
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
  });

  it('nothing running: says so and exits cleanly', async () => {
    const said: string[] = [];
    const f = fixture(false);
    await runDown(
      { docker: f.docker, project: PROJECT, paths: f.paths, say: (line) => said.push(line) },
      { purgeData: false, confirm: undefined },
    );
    expect(said[0]).toContain('Nothing of prometheus-selfhost is running');
    expect(f.docker.called('compose')).toBe(false);
  });
});
