import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composeRunOptions, composeVariableNames } from '../cli/compose.js';
import { childEnvironment, runCommand } from '../cli/docker.js';
import { runDown } from '../cli/down.js';
import { IMAGE_ROLES, settingKey } from '../cli/images.js';
import { composeFiles, pathsFor, type Mode } from '../cli/layout.js';
import { Settings, writeSettings } from '../cli/settings.js';
import { dockerRunning, FakeDocker, when } from './support/fake-docker.js';

/**
 * [R1 MEDIUM] every `docker compose` call that reads the stack hides the SAME variables from the founder's shell: the ones the settings file holds, the five image variables, and every
 * `${VARIABLE}` the compose files read. Before, up, down and status hid fewer than the render did, so a shell exporting PAYMENTS or SANDBOX_URL changed what started although the rules had
 * checked a definition without it.
 */
const MODES: readonly Mode[] = ['rehearsal', 'live'];
const referenced = (mode: Mode): string[] =>
  composeFiles(mode).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1] ?? ''),
  );

describe('[R1 MEDIUM] one variable-hiding list for every compose call', () => {
  it.each(MODES)(
    '%s: composeRunOptions hides every variable the compose files read, every settings key and the five image variables',
    (mode) => {
      const settings = new Settings([
        ['SELFHOST_MODE', mode],
        ['PUBLIC_BASE_DOMAIN', 'prometheusedu.localhost'],
      ]);
      const hidden = new Set(composeRunOptions(mode, settings).hideEnv);
      for (const name of referenced(mode)) expect(hidden.has(name), name).toBe(true);
      for (const role of IMAGE_ROLES) expect(hidden.has(settingKey(role)), settingKey(role)).toBe(true);
      for (const key of ['SELFHOST_MODE', 'PUBLIC_BASE_DOMAIN']) expect(hidden.has(key), key).toBe(true);
      expect([...hidden].sort()).toEqual(
        composeVariableNames(mode, [
          'SELFHOST_MODE',
          'PUBLIC_BASE_DOMAIN',
          ...IMAGE_ROLES.map(settingKey),
        ]).sort(),
      );
    },
  );

  it('hostile shell variables never reach the child: a real process started with these options sees none of them, and keeps the ones the compose files do not read', async () => {
    const mode: Mode = 'rehearsal';
    const names = [...new Set(referenced(mode))].filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
    expect(names).toContain('PAYMENTS');
    const hostile: Record<string, string> = Object.fromEntries(names.map((name) => [name, 'hostile']));
    hostile['PROMETHEUS_CORE_IMAGE'] = 'evil.example/core@sha256:' + '0'.repeat(64);
    const before = { ...process.env };
    Object.assign(process.env, hostile, { R1_UNRELATED_VARIABLE: 'kept' });
    try {
      const options = composeRunOptions(mode, new Settings([['SELFHOST_MODE', mode]]));
      const result = await runCommand(
        process.execPath,
        ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        options,
      );
      const seen = JSON.parse(result.stdout) as Record<string, string>;
      // none of the hostile values arrives: a name the CLI sets itself (the config file hashes) holds the CLI's value, every other one is absent
      for (const name of Object.keys(hostile)) expect(seen[name], name).toBe(options.env?.[name]);
      expect(seen['R1_UNRELATED_VARIABLE']).toBe('kept');
    } finally {
      for (const name of Object.keys(hostile)) delete process.env[name];
      delete process.env['R1_UNRELATED_VARIABLE'];
      Object.assign(process.env, before);
    }
  });

  it('[R1 C2 MEDIUM 1] names are compared WITHOUT regard to case: a mixed-case shell variable (`Payments`, `Sandbox_Url`, `Prometheus_Core_Image`) never reaches the child either, nor does one that `env` overrides', async () => {
    const mode: Mode = 'rehearsal';
    const options = composeRunOptions(mode, new Settings([['SELFHOST_MODE', mode]]));
    const hidden = new Set((options.hideEnv ?? []).map((name) => name.toUpperCase()));
    const mixed: Record<string, string> = {
      Payments: 'hostile',
      Sandbox_Url: 'hostile',
      Prometheus_Core_Image: 'evil.example/core@sha256:' + '0'.repeat(64),
      pUbLiC_bAsE_dOmAiN: 'hostile',
      R1c2_Unrelated_Variable: 'kept',
    };
    const before = { ...process.env };
    Object.assign(process.env, mixed);
    try {
      const result = await runCommand(
        process.execPath,
        ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        { ...options, env: { MSYS_NO_PATHCONV: '1', R1c2_set_by_env: 'x' } },
      );
      const seen = JSON.parse(result.stdout) as Record<string, string>;
      expect(Object.keys(seen).filter((name) => hidden.has(name.toUpperCase()))).toEqual([]);
      expect(seen['R1c2_Unrelated_Variable']).toBe('kept');
    } finally {
      for (const name of Object.keys(mixed)) delete process.env[name];
      Object.assign(process.env, before);
    }
  });

  it("[R1 C2 MEDIUM 1] a variable `env` sets replaces the inherited one of any case (a child gets one of each name, so the platform cannot pick the shell's)", () => {
    const child = childEnvironment({ Foo: 'shell', FOO: 'shell2', keep: 'k' }, { env: { FOO: 'ours' } });
    expect(child).toEqual({ keep: 'k', MSYS_NO_PATHCONV: '1', FOO: 'ours' });
  });

  it('control: the list `down` used before (the settings keys only) leaves compose variables visible, so the check can fail', () => {
    const old = new Set(['SELFHOST_MODE', 'PUBLIC_BASE_DOMAIN']);
    const missing = referenced('rehearsal').filter((name) => !old.has(name));
    expect(missing.length).toBeGreaterThan(5);
  });

  it('down hides the full list from `docker compose down`', async () => {
    const work = mkdtempSync(join(tmpdir(), 'selfhost-envlist-'));
    try {
      const paths = pathsFor('prometheus-selfhost', work);
      const settings = new Settings([
        ['SELFHOST_MODE', 'rehearsal'],
        ['PUBLIC_BASE_DOMAIN', 'prometheusedu.localhost'],
      ]);
      writeSettings(paths.settings, settings);
      const docker = new FakeDocker([dockerRunning, when(['ps', '-a'], { stdout: 'abc123\n' })]);
      await runDown(
        { docker, project: 'prometheus-selfhost', paths, say: (): void => undefined },
        { purgeData: false, confirm: undefined, exportErasures: () => Promise.resolve() },
      );
      const down = docker.calls.find((call) => call.args.includes('down'));
      expect(new Set(down?.options?.hideEnv)).toEqual(
        new Set(composeRunOptions('rehearsal', settings).hideEnv),
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('no call site builds a list of its own: `hideEnv:` is written in compose.ts and nowhere else in the CLI', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli');
    const offenders = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /\bhideEnv\s*:/.test(readFileSync(join(dir, file), 'utf8')))
      .filter((file) => !['compose.ts'].includes(file));
    expect(offenders).toEqual([]);
  });
});
