import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXIT, SelfhostError, renderRefusal, type SelfhostErrorCode } from '../cli/errors.js';
import { main } from '../cli/main.js';
import { lastLines, redact } from '../cli/redact.js';
import { VOLUME_OWNERS } from '../cli/owners.js';
import { DEFAULT_PROJECT, PROBE_PROJECT, resolveProject } from '../cli/layout.js';
import { SCRATCH, assertScratch } from '../proof/scratch-cli.mjs';

const source = readFileSync(new URL('../cli/errors.ts', import.meta.url), 'utf8');
const CODES = [...source.matchAll(/^\s+\| '([A-Z_]+)'/gm)].map((m) => m[1] as SelfhostErrorCode);

describe('[T8-P5c] every refusal has a code, one plain-English sentence and the next step, and no stack trace', () => {
  it('every code maps to an exit status of the ADR-S-T8-08 table', () => {
    expect(CODES.length).toBeGreaterThan(20);
    for (const code of CODES) {
      const error = new SelfhostError(code, 'One sentence.', 'Do this.');
      expect([EXIT.usage, EXIT.precondition, EXIT.unhealthy, EXIT.integrity, EXIT.locked]).toContain(
        error.status,
      );
    }
    expect(new SelfhostError('SELFHOST_LOCKED', 's', 'n').status).toBe(6);
    expect(new SelfhostError('SELFHOST_PORT_IN_USE', 's', 'n').status).toBe(3);
    expect(new SelfhostError('SELFHOST_MEMORY_LOW', 's', 'n').status).toBe(3);
    expect(new SelfhostError('SELFHOST_NOT_INITIALISED', 's', 'n').status).toBe(3);
    expect(new SelfhostError('SELFHOST_UNHEALTHY', 's', 'n').status).toBe(4);
    expect(new SelfhostError('INIT_STATE_INCONSISTENT', 's', 'n').status).toBe(5);
  });

  it('the terminal text is the code, the sentence, the details and the next step, and nothing that looks like a stack', () => {
    const text = renderRefusal(
      new SelfhostError('SELFHOST_PORT_IN_USE', 'Port 443 is used.', 'Choose another.', ['a', 'b']),
    );
    expect(text.split('\n')).toEqual([
      'Stopped: SELFHOST_PORT_IN_USE',
      'Port 443 is used.',
      '  a',
      '  b',
      'Next step: Choose another.',
    ]);
    expect(text).not.toMatch(/\bat \S+ \(|\.ts:\d+|node:internal/);
  });

  it('a mistyped option is a usage refusal (exit 2) and an unknown command too', async () => {
    await expect(main(['up', '--bogus'])).rejects.toMatchObject({ code: 'USAGE', status: 2 });
    await expect(main(['explode'])).rejects.toMatchObject({ code: 'USAGE' });
    await expect(main(['init', '--https-port', 'abc'])).rejects.toMatchObject({ code: 'USAGE' });
    await expect(main(['init', '--edge-mode', 'sideways'])).rejects.toMatchObject({ code: 'USAGE' });
  });
});

describe('[T8-P5c] nothing a log line quotes can carry a secret to the terminal', () => {
  it('PEM blocks, key=value credentials and long token runs are replaced', () => {
    const pem =
      '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----';
    expect(redact(pem)).toBe('[redacted: PEM block]');
    expect(redact('password=hunter2 ok')).toBe('password=[redacted] ok');
    expect(redact('token: abcdefghijklmnopqrstuvwxyz0123456789ABCDEF')).not.toContain('abcdefghij');
    expect(redact('plain words stay')).toBe('plain words stay');
    expect(lastLines('a\n\nb\nc\nd', 2)).toEqual(['c', 'd']);
  });
});

describe("[T8-P5c] the owner table is the compose files' uids", () => {
  it("each secret volume's owner is the `user:` of the service that mounts it", () => {
    const compose =
      readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8') +
      readFileSync(new URL('../compose.rehearsal.yaml', import.meta.url), 'utf8');
    const services = [...compose.matchAll(/^ {2}([a-z-]+):\n(?:(?: {4}.*|)\n)*?/gm)];
    expect(services.length).toBeGreaterThan(5);
    const owners: Record<string, string> = {};
    let current = '';
    for (const line of compose.split('\n')) {
      const service = /^ {2}([a-z-]+):\s*$/.exec(line);
      if (service?.[1] !== undefined) current = service[1];
      const user = /^ {4}user: '(\d+):(\d+)'/.exec(line);
      if (user !== null) owners[current] = `${user[1] ?? ''}:${user[2] ?? ''}`;
      const volume = /^ {6}- (secrets_[a-z_]+):\/run\/prometheus\/secrets:ro/.exec(line);
      if (volume?.[1] !== undefined && owners[current] !== undefined) {
        const table = VOLUME_OWNERS[volume[1]];
        expect(`${String(table?.uid)}:${String(table?.gid)}`, `${volume[1]} (${current})`).toBe(
          owners[current],
        );
      }
    }
    expect(Object.keys(owners)).toEqual(
      expect.arrayContaining([
        'core',
        'ops-api',
        'edge',
        'migrate',
        'web-ssr',
        'postgres',
        'valkey',
        'minio',
        'mailpit',
      ]),
    );
  });
});

describe('[T8-P6-1][T8-P6-3] the CLI is pointed at a scratch project by SELFHOST_PROJECT, and by nothing else', () => {
  it('a probe project of ANY part resolves to itself; every real name, and every name that only looks like a probe, is refused with PROJECT_NAME_REFUSED', () => {
    for (const name of [
      'prometheus-probe-p61-it-main',
      'prometheus-probe-p5c-it-main',
      'prometheus-probe-p63',
      'prometheus-probe-p63-it-minio',
      'prometheus-probe-p62-up',
      'prometheus-probe-p8b-x',
    ])
      expect(resolveProject(name), name).toBe(name);
    expect(resolveProject(undefined)).toBe('prometheus-selfhost');
    expect(resolveProject('prometheus-selfhost')).toBe('prometheus-selfhost');
    expect(resolveProject('prometheus-selfhost-smoke')).toBe('prometheus-selfhost-smoke');
    for (const name of [
      'prometheus',
      'prometheus_it',
      'prometheus-it',
      'prometheus-dev',
      'comfy-h3-webui',
      'prometheus-selfhost-x',
      'prometheus-selfhost-smoke-x',
      'prometheus-probe',
      'prometheus-probe-',
      'prometheus-probe-x',
      'prometheus-probe-p',
      'prometheus-probe-pp63',
      'prometheus-probe-P63',
      'prometheus-probe-p63-',
      'prometheus-probe-p63--x',
      'prometheus-probe-p63_x',
      'prometheus-probe-p63 x',
      'prometheus-probe-p63\nprometheus-selfhost',
      'xprometheus-probe-p63',
      'prometheus-probe-p63/../prometheus-selfhost',
      '',
    ])
      expect(() => resolveProject(name), JSON.stringify(name)).toThrow(/not one this tool may touch/);
  });

  it("no real project name is a probe name, and the proofs' own pattern is the CLI's pattern", () => {
    for (const real of ['prometheus', DEFAULT_PROJECT, 'prometheus-selfhost-smoke', 'comfy-h3-webui'])
      expect(PROBE_PROJECT.test(real), real).toBe(false);
    expect(SCRATCH.source).toBe(PROBE_PROJECT.source);
    expect(() => assertScratch('prometheus-selfhost')).toThrow(/not a scratch project/);
    expect(() => assertScratch('')).toThrow(/not a scratch project/);
    expect(assertScratch('prometheus-probe-p63-up')).toBe('prometheus-probe-p63-up');
  });
});
