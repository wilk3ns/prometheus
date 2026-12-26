// T8 P17.3 (review entry 505, N-1): the restore of a LIVE deployment end to end against REAL Docker, one scratch project (`prometheus-probe-p17-live`): live settings, a backup, a loss, the restore, the core that
// refuses to start until a person has confirmed the restore, and the confirmation. It is asked for by name, because it builds every image under one more project name:
//   SELFHOST_LIVE_RESTORE=1 pnpm vitest run --project selfhost deploy/selfhost/test/live-restore.docker.test.ts
// No vendor is called: the domain and the values are reserved examples, the core is never served, and what it needs of a vendor is not there (which is how the last row knows that it got past the check).
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../cli/docker.js';
import { DockerCli } from '../cli/docker.js';
import { SelfhostError } from '../cli/errors.js';
import { runHelper } from '../cli/helper.js';
import { pathsFor, postgresImage } from '../cli/layout.js';
import { main } from '../cli/main.js';
import { readSettings, writeSettings } from '../cli/settings.js';
import { openStack } from '../cli/stack.js';
import { pinImages } from '../cli/start-checks.js';
import { sweepStaleProbes } from './probe-sweep.js';

const PROJECT = 'prometheus-probe-p17-live';
const DOMAIN = 'example.test';

/** What an operator writes into the settings file of a live deployment, at its smallest. */
const LIVE_SETTINGS: Readonly<Record<string, string>> = {
  BREAKER_UAH_PER_EUR: '44.50',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com,aiplatform.googleapis.com',
  TURNSTILE: 'enabled',
  TURNSTILE_HOSTNAMES: `${DOMAIN},pay.${DOMAIN}`,
  MAIL_PROVIDER: 'resend',
  MAIL_FROM: `Prometheus <no-reply@${DOMAIN}>`,
  OPS_ALERTS: 'telegram',
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  DOCUMENT_CHECKING: 'enabled',
  SANDBOX_URL: 'http://doc-sandbox:8080',
  IMPRINT_REGISTRY_CODE: '00000000',
  IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
  IMPRINT_REGISTERED_ADDRESS: 'An address',
};

describe.skipIf(process.env['SELFHOST_LIVE_RESTORE'] !== '1')(
  '[T8-P17.3][N-1] a live deployment comes back from its backup',
  () => {
    const work = mkdtempSync(join(tmpdir(), 'p17-live-'));
    const exports = join(work, 'exports');
    const backups = join(work, 'backups');
    const passphraseFile = join(work, 'passphrase');
    const docker = new DockerCli();
    const paths = pathsFor(PROJECT);
    const ops = { docker, project: PROJECT, paths, say: (line: string): void => console.log(line) };
    const erased = randomUUID();
    const waiting = randomUUID();
    const keeper = randomUUID();
    /** Had asked for erasure when the backup was made, and took it back afterwards. */
    const takenBack = randomUUID();

    const cli = async (...args: string[]): Promise<string> => {
      const lines: string[] = [];
      const spy = vi
        .spyOn(console, 'log')
        .mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')));
      try {
        expect(await main(args)).toBe(0);
      } finally {
        spy.mockRestore();
        process.stdout.write(`${lines.join('\n')}\n`);
      }
      return lines.join('\n');
    };
    const refusal = async (run: () => Promise<unknown>): Promise<string> => {
      try {
        await run();
      } catch (error) {
        if (error instanceof SelfhostError) return error.code;
        throw error;
      }
      return 'NOT REFUSED';
    };
    const psql = async (sql: string): Promise<string[]> => (await openStack(ops)).psql(sql);
    /** The vendor secrets a live core reads BEFORE it asks its database about a restore: invented here, so that the start gets that far. */
    const writeVendorSecrets = async (): Promise<void> => {
      const invented = {
        resend_api_key: `fake-${randomBytes(24).toString('hex')}`,
        turnstile_secret_key: `fake-${randomBytes(24).toString('hex')}`,
        ops_alert_bot_token: `123456789:${randomBytes(27).toString('base64url')}`,
      };
      const written = await runHelper(docker, {
        project: PROJECT,
        image: postgresImage(),
        entrypoint: 'sh',
        args: [
          '-c',
          Object.entries(invented)
            .map(([name, value]) => {
              const file = `/vol/secrets_core/${name}`;
              return `printf %s '${value}' > ${file} && chown 10010:10010 ${file} && chmod 0400 ${file}`;
            })
            .join(' && '),
        ],
        mounts: [{ volume: 'secrets_core', readOnly: false }],
        writes: true,
      });
      if (written.code !== 0) throw new Error(written.stderr);
    };
    /** One start of the live core; it always ends, on the restore or later on a vendor's secret that is not there. */
    const startCore = async (): Promise<CommandResult> =>
      (await openStack(ops)).tryCompose(['run', '--rm', '--no-deps', '-T', 'core']);
    /** The start ended on a vendor secret, and not on one of the three that are read before the check. */
    const expectPastTheCheck = (start: CommandResult): void => {
      const said = `${start.stdout}${start.stderr}`;
      expect(start.code).toBe(2);
      expect(said).toContain('SECRET_MISSING');
      expect(said).not.toMatch(/RESTORE_|resend_api_key|turnstile_secret_key|ops_alert_bot_token/);
    };
    const databaseUp = async (): Promise<unknown> =>
      (await openStack(ops)).compose(['up', '-d', '--wait', '--no-deps', 'postgres']);

    beforeAll(() => {
      sweepStaleProbes(PROJECT);
      rmSync(paths.generated, { recursive: true, force: true });
      process.env['SELFHOST_PROJECT'] = PROJECT;
      writeFileSync(passphraseFile, 'a scratch passphrase of the live proof\n');
    });
    afterAll(() => {
      delete process.env['SELFHOST_PROJECT'];
      sweepStaleProbes(PROJECT);
      const images = spawnSync('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'], {
        encoding: 'utf8',
      }).stdout.split('\n');
      for (const name of images)
        if (name.startsWith(`${PROJECT}/`)) spawnSync('docker', ['image', 'rm', name]);
      rmSync(paths.generated, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    });

    it('is set up with live settings, and its database holds four people', async () => {
      const init = [
        ...['init', '--no-rehearsal', '--domain', DOMAIN, '--edge-mode', 'acme'],
        ...['--erasures-dir', exports],
      ];
      expect(await refusal(() => cli(...init))).toBe('LIVE_SETTINGS_MISSING');
      const settings = readSettings(paths.settings);
      if (settings === undefined) throw new Error('init wrote no settings');
      for (const [name, value] of Object.entries(LIVE_SETTINGS)) settings.set(name, value);
      writeSettings(paths.settings, settings);
      await cli(...init);
      const written = readSettings(paths.settings);
      if (written === undefined) throw new Error('init wrote no settings');
      await writeVendorSecrets();
      await pinImages(ops, written, true);
      await databaseUp();
      await (await openStack(ops)).compose(['run', '--rm', '--no-deps', 'migrate']);
      const hex = (): string => randomBytes(32).toString('hex');
      await psql(
        [erased, waiting, keeper, takenBack]
          .map(
            (id) =>
              `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', '${id}@p17.example', '${hex()}', '${hex()}');`,
          )
          .join('\n'),
      );
    }, 1_800_000);

    it('CONTROL: before any restore the live core is not stopped by the check, only later by a vendor secret', async () => {
      expectPastTheCheck(await startCore());
    }, 300_000);

    it('is backed up, one person is erased and one asks for it, and everything is lost', async () => {
      const asks = (id: string, at: 'now()' | 'NULL'): string =>
        `UPDATE identity.applicant SET deletion_requested_at = ${at}, first_deletion_requested_at = ${at} WHERE id = '${id}';`;
      await psql(asks(takenBack, 'now()'));
      await cli('backup', '--out', backups, '--passphrase-file', passphraseFile);
      await psql(
        `SELECT identity.delete_account_cascade('${erased}');\n${asks(waiting, 'now()')}\n${asks(takenBack, 'NULL')}`,
      );
      await cli('down', '--purge-data', '--confirm', PROJECT);
      expect(readdirSync(exports).length).toBeGreaterThan(0);
    }, 900_000);

    it('comes back without the erased person, starts nothing, and its core refuses until the restore is confirmed', async () => {
      const [name = ''] = readdirSync(backups);
      const output = await cli(
        ...['restore', '--from', join(backups, name), '--passphrase-file', passphraseFile],
        ...['--confirm', PROJECT, '--erasures', exports],
      );
      expect(output).toContain('1 account(s), 0 document(s), 1 request(s) still waiting');
      // the request that was taken back is in the backup only: an item of the list; CONTROL: the one the export lists is none
      const toResolve = output.split('\n').filter((line) => line.includes('RESOLVE before the restore'));
      expect(toResolve).toHaveLength(1);
      expect(toResolve[0]).toContain(`account ${takenBack}`);
      expect(toResolve[0]).toContain('probably taken back');
      const running = await (await openStack(ops)).running();
      for (const service of ['core', 'edge', 'ops-api', 'curator']) expect(running).not.toContain(service);
      await databaseUp();
      expect(await psql(`SELECT id FROM identity.applicant ORDER BY id;`)).toEqual(
        [waiting, keeper, takenBack].sort(),
      );

      const refused = await startCore();
      expect(refused.code).toBe(2);
      expect(`${refused.stdout}${refused.stderr}`).toContain('RESTORE_AWAITING_CONFIRMATION');
      // control: another project's name confirms nothing
      expect(await refusal(() => cli('restore', '--confirm', 'prometheus-selfhost'))).toBe(
        'RESTORE_NOT_CONFIRMED',
      );
      expect((await startCore()).code).toBe(2);
    }, 1_800_000);

    it('after the confirmation the core gets past the check; a second confirmation has nothing to confirm', async () => {
      await cli('restore', '--confirm', PROJECT);
      expectPastTheCheck(await startCore());
      expect(await refusal(() => cli('restore', '--confirm', PROJECT))).toBe('RESTORE_NOTHING_TO_CONFIRM');
      await cli('down', '--purge-data', '--confirm', PROJECT, '--no-erasures-export');
    }, 900_000);
  },
);
