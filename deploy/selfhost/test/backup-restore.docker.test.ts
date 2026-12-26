// T8 P7 against REAL Docker, one scratch project (`prometheus-probe-p7-stack`), in order: up, seed twice, data and objects, rotations (with killed runs), admin enrolment, backup, the refusals of a
// restore, a control restore without erasures (hash-equal to the source, and the erased person is back), and the real restore with them, read by the core's image from the folder of the exports (T8 P17.3).
// `[T8-P7]` `[T8-P17.3]` `[C20]` `[C62]` `[C266]`.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeSums, listFiles } from '../cli/backup/format.js';
import { DockerCli } from '../cli/docker.js';
import { SelfhostError } from '../cli/errors.js';
import { EVERY_VOLUME, LAYOUT, REPO_ROOT, pathsFor, postgresImage } from '../cli/layout.js';
import { main } from '../cli/main.js';
import { probeLoopbackPort, firstOwner, dockerPortOwner, windowsPortOwner } from '../cli/ports.js';
import { runSecret, type SecretContext } from '../cli/secret.js';
import { openStack } from '../cli/stack.js';
import { StackVolumes } from '../cli/volumes.js';
import { sweepStaleProbes } from './probe-sweep.js';

const PROJECT = 'prometheus-probe-p7-stack';
const work = mkdtempSync(join(tmpdir(), 'p7-proof-'));
const passphraseFile = join(work, 'passphrase');
const backups = join(work, 'backups');
/** The folder of the deployment for its exports of the erasure record. */
const exports = join(work, 'exports');
const emptyDir = mkdtempSync(join(work, 'no-erasures-'));
const docker = new DockerCli();
const paths = pathsFor(PROJECT);
const said: string[] = [];
const ops = { docker, project: PROJECT, paths, say: (line: string): void => void said.push(line) };
const secretContext: SecretContext = {
  ...ops,
  probePort: probeLoopbackPort,
  portOwner: firstOwner(dockerPortOwner(docker), windowsPortOwner()),
};

/** A CLI command exactly as the founder types it, on the scratch project. */
async function cli(...args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = vi
    .spyOn(console, 'log')
    .mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')));
  try {
    expect(await main(args)).toBe(0);
  } catch (error) {
    if (error instanceof SelfhostError) lines.push(error.code, ...error.details);
    throw error;
  } finally {
    spy.mockRestore();
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return lines.join('\n');
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SelfhostError) return error.code;
    throw error;
  }
  return 'NOT REFUSED';
}

const raw = (args: string[], input?: string): { code: number; out: string } => {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
};
const psql = async (sql: string): Promise<string[]> => (await openStack(ops)).psql(sql);

/** A shell in the object store's one-shot with its root credential: only scratch objects. */
async function mc(script: string): Promise<string> {
  const stack = await openStack(ops);
  const setup = `set -e; export MC_CONFIG_DIR=/tmp/mc; mkdir -p /tmp/mc/certs/CAs; cp /run/prometheus/pki/stack-ca.pem /tmp/mc/certs/CAs/; s=/run/prometheus/secrets; printf '%s\\n%s\\n' "$(cat $s/root_user)" "$(cat $s/root_password)" | mc alias set r https://minio:9000 >/dev/null; `;
  return (
    await stack.compose([
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '--entrypoint',
      'bash',
      'minio-init',
      '-c',
      setup + script,
    ])
  ).stdout;
}
const objectHashes = (): Promise<string> =>
  mc(
    'for o in $(mc find r | sort); do [ "${o%/}" = "$o" ] && printf "%s %s\\n" "$o" "$(mc cat "$o" | sha256sum | cut -c1-16)" || true; done',
  );

const DIGEST_TABLES = [
  'identity.applicant',
  'vault.document',
  'apps.slot_group',
  'wiki.official_domain_allowlist',
  'wiki.crawl_target',
  'ops.admin_user',
];
const rowDigests = async (): Promise<string[]> =>
  psql(
    DIGEST_TABLES.map(
      (t) =>
        `SELECT '${t}', count(*), md5(coalesce(string_agg(x::text, ',' ORDER BY x::text), '')) FROM ${t} x;`,
    ).join('\n'),
  );

/** Names, owners, modes and content hashes of every secret and certificate file (never a value). */
async function secretFacts(): Promise<string[]> {
  const seen = await new StackVolumes(docker, PROJECT, postgresImage()).inspect(LAYOUT.manifest);
  return [...seen.files].map(([path, f]) => `${path} ${f.mode} ${f.owner} ${f.hash}`).sort();
}

const volumeList = (): string[] =>
  raw(['volume', 'ls', '--format', '{{.Name}}'])
    .out.split('\n')
    .filter((v) => v.startsWith(`${PROJECT}_`))
    .sort();

const person = (tag: string) => ({ tag, id: randomUUID(), slot: randomUUID(), doc: randomUUID() });
const keeper = person('a');
const erased = person('b');
const withdrawer = person('c');
/** Asks for erasure after the backup and still waits for it when the data is lost. */
const waiting = person('d');
const people = [keeper, erased, withdrawer, waiting];
/** The first instant of that request: five days ago, which no restore may shorten. */
const askedAt = new Date(Date.now() - 5 * 86_400_000).toISOString();

let backup = '';
let before: { rows: string[]; objects: string; secrets: string[] };
let erasedAt: string[] = [];
const ledgerOfTheTwo = (): Promise<string[]> =>
  psql(
    `SET timezone = 'UTC'; SELECT kind, subject_id, erased_at FROM compliance.erasure_ledger WHERE subject_id IN ('${erased.id}', '${withdrawer.doc}') ORDER BY subject_id;`,
  );

beforeAll(() => {
  sweepStaleProbes('prometheus-probe-p7-stack');
  rmSync(paths.generated, { recursive: true, force: true });
  process.env['SELFHOST_PROJECT'] = PROJECT;
  writeFileSync(passphraseFile, 'a scratch passphrase of the P7 proof\n');
  writeFileSync(join(work, 'wrong'), 'another scratch passphrase entirely\n');
});
afterAll(() => {
  delete process.env['SELFHOST_PROJECT'];
  sweepStaleProbes('prometheus-probe-p7-stack');
  for (const name of raw(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).out.split('\n'))
    if (name.startsWith(`${PROJECT}/`)) raw(['image', 'rm', name]);
  rmSync(paths.generated, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe('[T8-P7] the running stack: seed, secrets, admin', () => {
  it('starts, and the launch catalogue seeded twice gives the same rows', async () => {
    await cli(
      'init',
      '--https-port',
      '18543',
      '--http-port',
      '18180',
      '--mailpit-port',
      '18925',
      '--erasures-dir',
      exports,
    );
    await cli('up', '--build', '--wait-timeout', '600');
    expect(await cli('seed-az-launch')).toContain(
      '58 official domains (58 new) and 68 crawl targets (68 new)',
    );
    const first = await rowDigests();
    expect(await cli('seed-az-launch')).toContain('58 official domains (0 new) and 68 crawl targets (0 new)');
    const counts = (rows: string[]): string[] => rows.map((line) => line.split('|').slice(0, 2).join('|'));
    expect(counts(await rowDigests())).toEqual(counts(first));
  }, 1_800_000);

  it('[T8-P17.3] CONTROL: with no restore under way the replay entry of the core refuses, and applies nothing', async () => {
    const result = await (
      await openStack(ops)
    ).tryCompose(['exec', '-T', 'core', 'node', 'dist-prod/prod-restore-replay.js']);
    expect(result.code, result.stderr).toBe(6);
    expect(result.stdout).toContain('"refused":"RESTORE_WINDOW_CLOSED"');
  }, 120_000);

  it('[T8-P17.3-A] while the erasures of a restore are not applied no process starts; while it only waits for its confirmation the back office, the curator and the seed do (CONTROL)', async () => {
    const stack = await openStack(ops);
    /** One more process of the service, in its running container. A start that is not refused would serve for ever: `timeout` ends it. */
    const start = (service: string, entry: string) =>
      stack.tryCompose(['exec', '-T', service, 'timeout', '60', 'node', `dist-prod/${entry}`]);
    try {
      await psql(`INSERT INTO compliance.restore_window (backup_created_at) VALUES (now());`);
      for (const [service, entry] of [
        ['core', 'server-prod.js'],
        ['ops-api', 'ops-server-prod.js'],
        ['curator', 'curator-server-prod.js'],
        ['curator', 'seed-prod.js'],
      ] as const) {
        const refused = await start(service, entry);
        expect(refused.code, `${entry}: ${refused.stdout}${refused.stderr}`).toBe(2);
        expect(`${refused.stdout}${refused.stderr}`, entry).toContain('RESTORE_REPLAY_PENDING');
      }
      await psql('UPDATE compliance.restore_window SET replayed_at = now();');
      await stack.compose(['restart', 'ops-api', 'curator']);
      await stack.compose(['up', '-d', '--wait', '--no-deps', '--no-recreate', 'ops-api', 'curator']);
      const seeded = await start('curator', 'seed-prod.js');
      expect(seeded.code, seeded.stderr).toBe(0);
    } finally {
      await psql('DELETE FROM compliance.restore_window;');
    }
  }, 600_000);

  it('makes four people with a document and its files', async () => {
    const hex = (): string => randomBytes(32).toString('hex');
    await psql(
      people
        .map(
          (
            p,
          ) => `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${p.id}', '${p.tag}@p7.example', '${hex()}', '${hex()}');
INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${p.slot}', '${p.id}', '${p === withdrawer ? 'MEDICAL_CERTIFICATE' : 'PASSPORT'}');
INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, clean_blob, size_bytes, mime, validation_status) VALUES ('${p.doc}', '${p.id}', '${p.slot}', 'PDF', 'doc/${p.doc}/c', 10, 'application/pdf', 'VALIDATED');`,
        )
        .join('\n'),
    );
    await mc(
      // a file of known size, never `mc pipe`: for input of unknown size it reserves a buffer of hundreds of MB, which the memory limit of `minio-init` (where this runs) sometimes kills
      people
        .map(
          (p) =>
            `echo scratch-${p.tag} > /tmp/scratch && mc cp -q /tmp/scratch r/clean-vault/doc/${p.doc}/c >/dev/null`,
        )
        .join('; '),
    );
    expect(await objectHashes()).toContain(`clean-vault/doc/${erased.doc}/c`);
  }, 600_000);

  const readSecret = (volume: string, file: string): string =>
    raw([
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      `${PROJECT}_${volume}:/s:ro`,
      '--entrypoint',
      'cat',
      postgresImage(),
      `/s/${file}`,
    ]).out;
  const container = (service: string): string => `${PROJECT}-${service}-1`;
  const dbAccepts = (password: string): boolean =>
    raw([
      'exec',
      '-e',
      `PGPASSWORD=${password}`,
      container('postgres'),
      'psql',
      'host=postgres user=app_core dbname=prometheus sslmode=require',
      '-Atc',
      'select 1',
    ]).code === 0;
  const valkeyAccepts = (password: string): boolean =>
    raw([
      'exec',
      '-e',
      `REDISCLI_AUTH=${password}`,
      container('valkey'),
      'valkey-cli',
      '--tls',
      '--cacert',
      '/run/prometheus/pki/stack-ca.pem',
      '-h',
      'valkey',
      'ping',
    ]).out.trim() === 'PONG';
  const s3Accepts = async (key: string): Promise<boolean> => {
    const script = `export MC_CONFIG_DIR=/tmp/k; mkdir -p /tmp/k/certs/CAs; cp /run/prometheus/pki/stack-ca.pem /tmp/k/certs/CAs/; printf '%s\\n%s\\n' prometheus-app '${key}' | mc alias set k https://minio:9000 >/dev/null 2>&1 && mc ls k/clean-vault >/dev/null 2>&1 && echo yes || echo no`;
    return (await mc(script)).trim() === 'yes';
  };

  it('rotates a database password, the Valkey password and an S3 key: the stack is healthy and the old value is refused', async () => {
    const old = {
      db: readSecret('secrets_core', 'app_core_db_password'),
      valkey: readSecret('secrets_core', 'valkey_password'),
      s3: readSecret('secrets_core', 's3_secret_access_key'),
    };
    // control: the old values work before
    expect([dbAccepts(old.db), valkeyAccepts(old.valkey), await s3Accepts(old.s3)]).toEqual([
      true,
      true,
      true,
    ]);
    for (const name of ['app_core_db_password', 'valkey_password', 's3_secret_access_key']) {
      const output = await cli('secret', 'rotate', name);
      expect(output).toContain('the services are running with it');
    }
    expect([dbAccepts(old.db), valkeyAccepts(old.valkey), await s3Accepts(old.s3)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(dbAccepts(readSecret('secrets_core', 'app_core_db_password'))).toBe(true);
    expect(valkeyAccepts(readSecret('secrets_ops_api', 'valkey_password'))).toBe(true);
    expect(await s3Accepts(readSecret('secrets_minio_init', 's3_app_secret_access_key'))).toBe(true);
    expect(await cli('status')).toContain('healthy');
  }, 1_800_000);

  const killAt = (step: 'staged' | 'carriers' | 'written'): SecretContext => ({
    ...secretContext,
    afterStep: (at) => {
      if (at === step) throw new Error(`killed at ${step}`);
    },
  });

  it('a change killed after the files are half written is refused by up and finished by resume', async () => {
    for (const step of ['staged', 'carriers', 'written'] as const) {
      const old = readSecret('secrets_core', 'valkey_password');
      await expect(runSecret(killAt(step), { action: 'rotate', name: 'valkey_password' })).rejects.toThrow(
        `killed at ${step}`,
      );
      expect(await refusal(() => cli('up'))).toBe('ROTATION_INTERRUPTED');
      expect(await refusal(() => cli('secret', 'rotate', 'valkey_password'))).toBe('ROTATION_INTERRUPTED');
      await cli('secret', 'resume');
      const now = readSecret('secrets_valkey', 'valkey_password');
      expect(now).not.toBe(old);
      for (const volume of ['secrets_core', 'secrets_ops_api', 'secrets_curator'])
        expect(readSecret(volume, 'valkey_password')).toBe(now);
      expect(readSecret('secrets_valkey', 'valkey-auth.conf')).toBe(`requirepass ${now}\n`);
      expect([valkeyAccepts(old), valkeyAccepts(now)]).toEqual([false, true]);
    }
  }, 1_800_000);

  it('the command killed for real while it restarts the services is finished by resume', async () => {
    const old = readSecret('secrets_core', 'app_core_db_password');
    // the founder's own command, as a process of its own; its whole tree is ended the moment it starts to recreate the services
    const child = spawn(
      process.execPath,
      [
        '--conditions=@prometheus/source',
        '--import',
        'tsx',
        'deploy/selfhost/cli/run.ts',
        'secret',
        'rotate',
        'app_core_db_password',
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, SELFHOST_PROJECT: PROJECT },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
    let killed = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (killed || !chunk.includes('Recreating the services')) return;
      killed = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]);
      else child.kill('SIGKILL');
    });
    await ended;
    expect(killed).toBe(true);
    expect(await refusal(() => cli('up'))).toBe('ROTATION_INTERRUPTED');
    await cli('secret', 'resume');
    const now = readSecret('secrets_core', 'app_core_db_password');
    expect(now).not.toBe(old);
    expect([dbAccepts(old), dbAccepts(now)]).toEqual([false, true]);
    expect(await cli('status')).toContain('healthy');
  }, 1_800_000);

  it('sets a key that arrives after init, rotates the database administrator password, and prints no value', async () => {
    const value = `sk-scratch-${randomBytes(24).toString('hex')}`;
    said.length = 0;
    await runSecret(secretContext, { action: 'set', name: 'openai_api_key', value });
    expect(readSecret('secrets_core', 'openai_api_key')).toBe(value);
    expect(
      await refusal(() =>
        runSecret(secretContext, { action: 'set', name: 'stripe_ops_read_key', value: `sk_${value}` }),
      ),
    ).toBe('SECRET_VALUE_REFUSED');
    for (const name of ['kms_master_key', 'erasures_export_passphrase'])
      expect(await refusal(() => cli('secret', 'rotate', name)), name).toBe('SECRET_NOT_ROTATABLE');
    const admin = readSecret('secrets_pg', 'pg_admin_password');
    const output = await cli('secret', 'rotate', 'pg_admin_password');
    const now = readSecret('secrets_migrate', 'pg_admin_password');
    expect(now).not.toBe(admin);
    for (const text of [output, said.join('\n')])
      for (const secret of [value, admin, now]) expect(text).not.toContain(secret);
    await cli('up');
  }, 1_800_000);

  it('enrols the first administrator, and ops_admin stays sealed', async () => {
    const members = (): Promise<string[]> =>
      psql(
        "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname = 'ops_admin';",
      );
    const sealed = await members();
    const state = join(work, 'state.json');
    await cli(
      'admin',
      'enroll',
      '--email',
      'founder@p7.example',
      '--name',
      'P7 Founder',
      '--role',
      'SUPER_ADMIN',
      '--reason',
      'scratch proof',
      '--out',
      state,
    );
    const { challenge } = JSON.parse(readFileSync(state, 'utf8')) as { challenge: string };
    const response = join(work, 'response.json');
    // control: an answer to another challenge is refused
    writeFileSync(response, JSON.stringify(registration(randomBytes(32).toString('base64url'))));
    expect(
      await refusal(() =>
        cli('admin', 'finish', '--state', state, '--response', response, '--reason', 'scratch proof'),
      ),
    ).toBe('ADMIN_REFUSED');
    writeFileSync(response, JSON.stringify(registration(challenge)));
    await cli('admin', 'finish', '--state', state, '--response', response, '--reason', 'scratch proof');
    expect(await psql('SELECT count(*) FROM ops.admin_credential;')).toEqual(['1']);
    expect(await members()).toEqual(sealed);
  }, 600_000);
});

describe('[T8-P7][C20][C62] backup, purge, restore', () => {
  /** `erasures`: the folder the exports are read from; the restored deployment goes on writing into it. */
  const restore = (
    from: string,
    extra: string[],
    passphrase = passphraseFile,
    erasures = exports,
  ): Promise<string> =>
    cli(
      'restore',
      '--from',
      from,
      '--passphrase-file',
      passphrase,
      '--confirm',
      PROJECT,
      '--erasures',
      erasures,
      ...extra,
    );
  /** A copy, so that what a deployment of a control exports never mixes with the exports of the real one. */
  const copyOfExports = (name: string): string => {
    const copy = join(work, name);
    cpSync(exports, copy, { recursive: true });
    return copy;
  };

  it('takes one encrypted copy and leaves the stack running', async () => {
    expect(
      await refusal(() =>
        cli('backup', '--out', join(process.cwd(), 'no-backup-here'), '--passphrase-file', passphraseFile),
      ),
    ).toBe('BACKUP_PATH_REFUSED');
    expect(
      await refusal(() =>
        cli('backup', '--out', backups, '--passphrase-file', join(work, 'state.json.missing')),
      ),
    ).toBe('USAGE');
    await cli('backup', '--out', backups, '--passphrase-file', passphraseFile);
    const [name = ''] = readdirSync(backups);
    backup = join(backups, name);
    const files = listFiles(backup);
    expect(files).toEqual(
      expect.arrayContaining([
        'HEADER.json',
        'SHA256SUMS',
        'manifest.json.enc',
        'pg.dump.enc',
        'roles.sql.enc',
        'secrets.tar.enc',
        'buckets/clean-vault.tar.enc',
      ]),
    );
    // nothing readable is on the Windows disk
    for (const file of files)
      expect(readFileSync(join(backup, ...file.split('/'))).includes('a@p7.example')).toBe(false);
    before = { rows: await rowDigests(), objects: await objectHashes(), secrets: await secretFacts() };
    expect(await cli('status')).toContain('healthy');
  }, 900_000);

  it('erases one person and withdraws one health document after the backup; the purge saves that record', async () => {
    await psql(
      `SELECT vault.withdraw_art9_upload('${withdrawer.id}', '${withdrawer.doc}', '${randomUUID()}');`,
    );
    await psql(`SELECT identity.delete_account_cascade('${erased.id}');`);
    erasedAt = await ledgerOfTheTwo();
    expect(erasedAt).toHaveLength(2);
    // the application is stopped first: running, it would execute this request before the data is lost
    await (await openStack(ops)).compose(['stop', 'core']);
    await psql(
      `UPDATE identity.applicant SET deletion_requested_at = '${askedAt}', first_deletion_requested_at = '${askedAt}' WHERE id = '${waiting.id}';`,
    );
    const daily = readdirSync(exports);
    expect(daily.length).toBeGreaterThan(0);
    // control: a backed-up deployment is not purged without the record
    renameSync(exports, `${exports}-away`);
    expect(await refusal(() => cli('down', '--purge-data', '--confirm', PROJECT))).toBe(
      'PURGE_NEEDS_ERASURES',
    );
    renameSync(`${exports}-away`, exports);
    expect(volumeList().length).toBeGreaterThan(10);
    await cli('down', '--purge-data', '--confirm', PROJECT);
    expect(volumeList()).toEqual([]);
    // the last export is on this computer, and nobody can read a person's id in it
    expect(readdirSync(exports)).toHaveLength(daily.length + 1);
    for (const file of readdirSync(exports))
      expect(readFileSync(join(exports, file)).includes(erased.id)).toBe(false);
  }, 900_000);

  it('refuses a wrong passphrase, a changed byte and a missing confirmation, and changes nothing', async () => {
    expect(await refusal(() => cli('restore', '--from', backup, '--passphrase-file', passphraseFile))).toBe(
      'RESTORE_NOT_CONFIRMED',
    );
    expect(
      await refusal(() =>
        cli(
          'restore',
          '--from',
          backup,
          '--passphrase-file',
          passphraseFile,
          '--confirm',
          'prometheus-selfhost',
        ),
      ),
    ).toBe('RESTORE_NOT_CONFIRMED');
    expect(await refusal(() => restore(backup, [], join(work, 'wrong')))).toBe('BACKUP_DECRYPT_FAILED');
    const flipped = join(work, 'flipped');
    cpSync(backup, flipped, { recursive: true });
    const target = join(flipped, 'pg.dump.enc');
    const bytes = readFileSync(target);
    bytes.writeUInt8(bytes.readUInt8(100) ^ 1, 100);
    writeFileSync(target, bytes);
    expect(await refusal(() => restore(flipped, []))).toBe('BACKUP_HASH_MISMATCH');
    // and with the sums recomputed to match: the encryption itself refuses it
    await writeSums(flipped);
    expect(await refusal(() => restore(flipped, []))).toBe('BACKUP_DECRYPT_FAILED');
    expect(await refusal(() => restore(backup, [], passphraseFile, emptyDir))).toBe(
      'RESTORE_ERASURES_UNKNOWN',
    );
    expect(volumeList()).toEqual([]);
  }, 900_000);

  it('[T8-P17.3] an export that cannot be read undoes the restore whole: no volume stays, not even an empty one that was there before', async () => {
    const damaged = copyOfExports('damaged');
    writeFileSync(join(damaged, 'erasures-20991231T235959Z.enc'), randomBytes(64));
    await new StackVolumes(docker, PROJECT, postgresImage()).create('pg_data');
    expect(volumeList()).toEqual([`${PROJECT}_pg_data`]);
    expect(await refusal(() => restore(backup, [], passphraseFile, damaged))).toBe(
      'RESTORE_ERASURES_UNREADABLE',
    );
    expect(volumeList()).toEqual([]);
    expect(existsSync(paths.settings)).toBe(false);
  }, 900_000);

  it('control restore without the erasures: rows, objects, secrets and certificates equal the source, and the erased person is back', async () => {
    await restore(backup, ['--accept-missing-erasures'], passphraseFile, emptyDir);
    expect(await rowDigests()).toEqual(before.rows);
    expect(await objectHashes()).toBe(before.objects);
    expect(await secretFacts()).toEqual(before.secrets);
    expect(await psql(`SELECT count(*) FROM identity.applicant WHERE id = '${erased.id}';`)).toEqual(['1']);
    expect(await refusal(() => restore(backup, []))).toBe('RESTORE_TARGET_NOT_EMPTY');
    await cli('down', '--purge-data', '--confirm', PROJECT, '--no-erasures-export');
  }, 1_800_000);

  it('[R2 H-1][B1] a restore killed just after the database is back: nothing starts what it left (CONTROL: without the recorded intent it starts and serves the erased person)', async () => {
    const child = spawn(
      process.execPath,
      [
        '--conditions=@prometheus/source',
        '--import',
        'tsx',
        'deploy/selfhost/cli/run.ts',
        'restore',
        '--from',
        backup,
        '--passphrase-file',
        passphraseFile,
        '--confirm',
        PROJECT,
        '--erasures',
        copyOfExports('killed'),
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, SELFHOST_PROJECT: PROJECT },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
    let killed = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      process.stdout.write(chunk);
      if (killed || !chunk.includes('The database is restored')) return;
      killed = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]);
      else child.kill('SIGKILL');
    });
    await ended;
    expect(killed).toBe(true);
    for (const command of [
      ['up'],
      ['backup', '--out', backups, '--passphrase-file', passphraseFile],
      ['secret', 'rotate', 'valkey_password'],
      ['seed-az-launch'],
      ['admin', 'suspend', '--email', 'founder@p7.example', '--reason', 'x'],
    ])
      expect(await refusal(() => cli(...command)), command[0]).toBe('RESTORE_INTERRUPTED');
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    await main(['status']).finally(() => spy.mockRestore());
    expect(lines.join('\n')).toContain('INTERRUPTED');
    expect(await refusal(() => restore(backup, []))).toBe('RESTORE_TARGET_NOT_EMPTY');
    // CONTROL: the same half-restored deployment without the intent in its record starts, with the erased person in it
    const volumes = new StackVolumes(docker, PROJECT, postgresImage());
    const state = await volumes.readState();
    expect(state?.restore).toBeDefined();
    const { restore: _intent, ...forgotten } = state as NonNullable<typeof state>;
    await volumes.writeState(forgotten);
    await cli('up');
    expect(await psql(`SELECT count(*) FROM identity.applicant WHERE id = '${erased.id}';`)).toEqual(['1']);
    await cli('down', '--purge-data', '--confirm', PROJECT, '--no-erasures-export');
    expect(volumeList()).toEqual([]);
  }, 1_800_000);

  it('the real restore: the erased stay erased with their original instant, and their files go again', async () => {
    const output = await restore(backup, []);
    expect(output).toContain('1 account(s), 1 document(s), 1 request(s) still waiting');
    expect(output).toContain('Consent withdrawals and unsubscribes made after the backup are undone');
    // the newest: the control restore before this one left its own report in the folder (the names carry the instant)
    const report =
      readdirSync(paths.generated)
        .filter((f) => f.startsWith('restore-report-'))
        .sort()
        .at(-1) ?? '';
    expect(JSON.parse(readFileSync(join(paths.generated, report), 'utf8'))).toMatchObject({
      accountsErasedAgain: 1,
      documentsWithdrawnAgain: 1,
      erasureRequestsStillWaiting: 1,
    });
    // the window of the restore is closed and, in a rehearsal, confirmed by the restore itself
    expect(
      await psql('SELECT replayed_at IS NOT NULL, confirmed_at IS NOT NULL FROM compliance.restore_window;'),
    ).toEqual(['t|t']);
    expect(await psql(`SELECT count(*) FROM identity.applicant WHERE id = '${erased.id}';`)).toEqual(['0']);
    expect(
      await psql(`SELECT count(*) FROM identity.applicant WHERE id IN ('${keeper.id}', '${withdrawer.id}');`),
    ).toEqual(['2']);
    expect(
      await psql(
        `SELECT validation_status, coalesce(clean_blob, '-') FROM vault.document WHERE id = '${withdrawer.doc}';`,
      ),
    ).toEqual(['REJECTED|-']);
    expect(await ledgerOfTheTwo()).toEqual(erasedAt);
    // queued again, and the application's own drain removes them; the request that was still waiting is executed by the application like any other
    await vi.waitFor(
      async () => {
        expect(await psql(`SELECT count(*) FROM identity.applicant WHERE id = '${waiting.id}';`)).toEqual([
          '0',
        ]);
        const objects = await objectHashes();
        expect(objects).not.toContain(erased.doc);
        expect(objects).not.toContain(withdrawer.doc);
        expect(objects).toContain(keeper.doc);
      },
      { timeout: 420_000, interval: 15_000 },
    );
    expect(await cli('status')).toContain('healthy');
  }, 1_800_000);

  it('a purge leaves nothing of the project behind', async () => {
    await cli('down', '--purge-data', '--confirm', PROJECT, '--no-erasures-export');
    expect(volumeList()).toEqual([]);
    // control: purging what is already gone creates nothing (asking about the trusted certificate used to create its volume)
    await cli('down', '--purge-data', '--confirm', PROJECT, '--no-erasures-export');
    expect(volumeList()).toEqual([]);
    expect(EVERY_VOLUME.length).toBeGreaterThan(10);
    expect(existsSync(paths.settings)).toBe(false);
    // the reports of the restores name people; the exports are what the backups still need
    expect(readdirSync(paths.generated).filter((name) => name.startsWith('restore-report-'))).toEqual([]);
    expect(readdirSync(exports).length).toBeGreaterThan(0);
  }, 600_000);
});

/** A software security key: a new P-256 key, attestation "none", user present and verified. */
function registration(challenge: string): unknown {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const credentialId = randomBytes(32);
  const head = (major: number, n: number): Buffer =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 256
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const bytes = (b: Buffer): Buffer => Buffer.concat([head(2, b.length), b]);
  const text = (s: string): Buffer => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s)]);
  // COSE key {1: EC2, 3: ES256, -1: P-256, -2: x, -3: y}
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
    bytes(Buffer.from(jwk.x ?? '', 'base64url')),
    Buffer.from([0x22]),
    bytes(Buffer.from(jwk.y ?? '', 'base64url')),
  ]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(credentialId.length);
  const rpIdHash = createHash('sha256').update('ops.prometheusedu.localhost').digest();
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x45, 0, 0, 0, 0]),
    Buffer.alloc(16),
    length,
    credentialId,
    cose,
  ]);
  const attestationObject = Buffer.concat([
    head(5, 3),
    text('fmt'),
    text('none'),
    text('attStmt'),
    head(5, 0),
    text('authData'),
    bytes(authData),
  ]);
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge,
      origin: 'https://ops.prometheusedu.localhost:18543',
      crossOrigin: false,
    }),
  );
  const id = credentialId.toString('base64url');
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON: clientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
      transports: ['usb'],
    },
    clientExtensionResults: {},
  };
}
