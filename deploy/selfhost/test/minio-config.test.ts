// T8 P6-3 (ADR-S-T8-06 "MinIO", ARCHITECT-P6-SPLIT section 1): the object store's setup step as FILES, before any container runs. The three policies are the ADR table and nothing more; the script has no `|| true`, no
// --insecure, no credential in an argument; the rendered definition gives the root credential to the server and minio-init only, and the core and the ops-api wait for minio-init's exit code 0. What the policies and
// the script DO on a real MinIO is proven by `minio.docker.test.ts` and by the smoke. Needs the `docker` CLI (no daemon) for the rendered definition and `bash` for the syntax check.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER_IMAGES, renderCompose, type Rendered } from '../cli/compose.js';
import { DockerCli } from '../cli/docker.js';
import { REHEARSAL_EXPLICIT_SETTINGS } from '../cli/settings.js';

const read = (name: string): string => readFileSync(new URL(`../config/${name}`, import.meta.url), 'utf8');
const SCRIPT = read('minio-init.sh');
/** The lines that run: comments are prose (the header says "no `|| true`" in words). */
const code = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

interface Statement {
  readonly Effect: string;
  readonly Action: readonly string[];
  readonly Resource: readonly string[];
}
const policy = (file: string): Statement[] =>
  (JSON.parse(read(file)) as { Statement: Statement[] }).Statement;
/** Every (action, resource) pair a policy allows, sorted: the policy as a set of permissions. */
const pairs = (statements: readonly Statement[]): string[] =>
  statements.flatMap((s) => s.Action.flatMap((a) => s.Resource.map((r) => `${s.Effect} ${a} ${r}`))).sort();
const grant = (actions: string[], resources: string[]): string[] =>
  actions.flatMap((a) => resources.map((r) => `Allow ${a} arn:aws:s3:::${r}`)).sort();

describe('[T8-P6-3][ADR-S-T8-06] the three policies are the MinIO table of the ADR, exactly', () => {
  it('application: Get, Put and Delete on the objects of quarantine, clean-vault and exports; ListBucket on those three buckets and nothing else', () => {
    expect(pairs(policy('minio-policy-app.json'))).toEqual(
      [
        ...grant(
          ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
          ['quarantine/*', 'clean-vault/*', 'exports/*'],
        ),
        ...grant(['s3:ListBucket'], ['quarantine', 'clean-vault', 'exports']),
      ].sort(),
    );
  });

  it('curator: Get and Put on the objects of wiki-snapshots and nothing else (no list, no delete, no other bucket)', () => {
    expect(pairs(policy('minio-policy-curator.json'))).toEqual(
      grant(['s3:GetObject', 's3:PutObject'], ['wiki-snapshots/*']),
    );
  });

  it('ops read: GetObject on the objects of clean-vault and nothing else', () => {
    expect(pairs(policy('minio-policy-ops-read.json'))).toEqual(grant(['s3:GetObject'], ['clean-vault/*']));
  });

  it('every list in a policy is sorted (a canonical file; minio-init sorts both sides before it compares, because the server returns lists in an order of its own)', () => {
    for (const file of ['minio-policy-app.json', 'minio-policy-curator.json', 'minio-policy-ops-read.json'])
      for (const statement of policy(file)) {
        expect([...statement.Action], file).toEqual([...statement.Action].sort());
        expect([...statement.Resource], file).toEqual([...statement.Resource].sort());
      }
  });

  it('control: the dev stack policy (s3:* on every bucket) is none of the three, and every policy is a plain Allow with no wildcard action, no Deny, no condition and no NotAction', () => {
    const dev = pairs([
      {
        Effect: 'Allow',
        Action: ['s3:*'],
        Resource: ['arn:aws:s3:::quarantine', 'arn:aws:s3:::quarantine/*'],
      },
    ]);
    for (const file of ['minio-policy-app.json', 'minio-policy-curator.json', 'minio-policy-ops-read.json']) {
      const text = read(file);
      expect(pairs(policy(file)), file).not.toEqual(dev);
      expect(text, file).not.toMatch(/"\*"|s3:\*|NotAction|NotResource|Deny|Condition|Principal/);
      for (const s of policy(file)) expect(s.Effect).toBe('Allow');
    }
    expect(JSON.stringify(dev)).toMatch(/s3:\*/);
  });
});

/** What each finder looks for in the script text; a planted copy is found (the control), the real script has none. */
const finders = {
  swallowedFailure: (text: string): boolean => /\|\|\s*(true|:)\b|set \+e|2>\/dev\/null\s*\|\|/.test(text),
  insecureTls: (text: string): boolean => /--insecure|MC_INSECURE|-k\b|curl/.test(text),
  tracing: (text: string): boolean => /set -[a-zA-Z]*x|set -o xtrace|--debug/.test(text),
  // a secret value as an ARGUMENT: it appears in a command line that is not a `printf` (a shell builtin) feeding standard input
  secretInArgument: (text: string): boolean =>
    text
      .split('\n')
      .some(
        (line) =>
          /\$\{?(root_password|app_key|curator_key|ops_read_key)\b/.test(line) &&
          !/^\s*(printf '%s\\n(%s\\n)?' |for key in|\(\(|unset|read_secret|ensure_user|\[\[|#)/.test(line) &&
          !/^\s*(local )?\w+="\$\{?(app_key|curator_key|ops_read_key)\}?"$/.test(line),
      ),
  environmentSecret: (text: string): boolean =>
    /export\s+\w*(key|password|secret)\w*/i.test(text) ||
    /export\s[^\n]*\$\{?(root_password|app_key|curator_key|ops_read_key)\b/.test(text),
};

describe('[T8-P6-3] the script: every failing step ends it, TLS is verified, no credential is an argument or an environment value', () => {
  it.each([
    [
      'a swallowed failure (|| true, set +e)',
      'swallowedFailure',
      'mc admin policy attach x --user y || true',
    ],
    ['an unverified TLS connection', 'insecureTls', 'mc --insecure alias set a https://minio:9000'],
    ['shell tracing, which would print every command with its arguments', 'tracing', 'set -euxo pipefail'],
    [
      'a secret in an argument',
      'secretInArgument',
      'mc alias set root https://minio:9000 "$root_user" "$root_password"',
    ],
    ['an exported secret', 'environmentSecret', 'export MC_HOST_root="https://u:$root_password@minio"'],
  ] as const)('%s: found in a planted line, absent from the script', (_label, finder, planted) => {
    expect(finders[finder](planted), 'control: the planted copy is found').toBe(true);
    expect(finders[finder](code(SCRIPT))).toBe(false);
  });

  it('it stops on the first error, in every function, with a message that names the step and never a value', () => {
    expect(SCRIPT).toMatch(/^set -Eeuo pipefail$/m);
    expect(SCRIPT).toMatch(/trap '.*FAILED at.*' ERR/);
    expect(SCRIPT).toContain('exit 1');
    // a value is printed by nothing: `say`, `fail` and `echo` never take one, and the one `printf` that does is the pipe into mc
    const secret = /\$\{?(root_password|app_key|curator_key|ops_read_key|key)\b/;
    for (const line of code(SCRIPT).split('\n')) {
      if (!secret.test(line)) continue;
      expect(line, 'no output command prints a secret').not.toMatch(/^\s*(say|fail|echo)\b/);
      if (/printf/.test(line)) expect(line).toMatch(/\|\s*mcq? /);
    }
  });

  it('the credentials are read from the mounted files and handed to mc on standard input', () => {
    expect(SCRIPT).toContain('/run/prometheus/secrets');
    expect(SCRIPT).toMatch(
      /printf '%s\\n%s\\n' "\$root_user" "\$root_password" \| mc --quiet alias set root/,
    );
    expect(SCRIPT).toMatch(/printf '%s\\n' "\$key" \| mcq admin user add root "\$user"/);
    expect(SCRIPT).toContain('/run/prometheus/pki/stack-ca.pem');
    expect(SCRIPT).toContain('certs/CAs');
  });

  it('the four buckets and the expiry are the ADR: one day on quarantine and exports, none anywhere else', () => {
    expect(SCRIPT).toContain('readonly BUCKETS=(quarantine clean-vault exports wiki-snapshots)');
    expect(SCRIPT).toContain('readonly EXPIRING=(quarantine exports)');
    expect(SCRIPT).toContain('--expire-days 1');
    expect(SCRIPT).not.toMatch(/--expire-days [02-9]/);
  });

  it.skipIf(spawnSync('bash', ['--version']).status !== 0)('bash accepts the script (syntax)', () => {
    const result = spawnSync('bash', ['-n'], { input: SCRIPT, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

const docker = new DockerCli();
const render = (mode: 'rehearsal' | 'live'): Promise<Rendered> => {
  const values: Record<string, string> =
    mode === 'rehearsal'
      ? {
          SELFHOST_MODE: 'rehearsal',
          PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
          EDGE_MODE: 'localhost',
          EDGE_HTTPS_PORT: '443',
          EDGE_HTTP_PORT: '80',
          PUBLIC_PORT_SUFFIX: '',
          MAILPIT_PORT: '8825',
          BREAKER_UAH_PER_EUR: '45',
          ...REHEARSAL_EXPLICIT_SETTINGS,
        }
      : {
          SELFHOST_MODE: 'live',
          PUBLIC_BASE_DOMAIN: 'prometheusedu.com',
          EDGE_MODE: 'acme',
          EDGE_HTTPS_PORT: '443',
          EDGE_HTTP_PORT: '80',
          PUBLIC_PORT_SUFFIX: '',
          BREAKER_UAH_PER_EUR: '45',
        };
  return renderCompose({
    docker,
    project: 'prometheus-probe-p63-unit',
    mode,
    variables: { ...PLACEHOLDER_IMAGES, ...values },
    settingsKeys: Object.keys(values),
  });
};

interface RenderedService {
  readonly image?: string;
  readonly user?: string;
  readonly restart?: string;
  readonly entrypoint?: string[];
  readonly environment?: Record<string, string>;
  readonly volumes?: { source?: string; read_only?: boolean }[];
  readonly networks?: Record<string, unknown>;
  readonly depends_on?: Record<string, { condition: string }>;
  readonly configs?: { source: string; target: string }[];
}
const servicesOf = (config: Rendered): Record<string, RenderedService> =>
  config['services'] as Record<string, RenderedService>;

describe('[T8-P6-3] the rendered stack: minio-init is a one-shot of its own, and what waits for it waits for its success', () => {
  it.each(['rehearsal', 'live'] as const)(
    '%s: the service, its mounts, its user, its network and its image',
    async (mode) => {
      const services = servicesOf(await render(mode));
      const init = services['minio-init'];
      expect(init, 'minio-init is a service of the stack').toBeDefined();
      expect(init?.image).toBe(services['minio']?.image);
      expect(init?.user).toBe('65532:65532');
      expect(init?.restart).toBe('no');
      expect(init?.entrypoint).toEqual(['/usr/bin/bash', '/etc/minio-init/minio-init.sh']);
      expect(Object.keys(init?.networks ?? {})).toEqual(['data']);
      expect(init?.volumes?.map((v) => [v.source, v.read_only])).toEqual([
        ['secrets_minio_init', true],
        ['pki_public', true],
      ]);
      expect(init?.depends_on?.['minio']?.condition).toBe('service_healthy');
      expect(init?.configs?.map((c) => c.target).sort()).toEqual([
        '/etc/minio-init/minio-init.sh',
        '/etc/minio-init/minio-policy-app.json',
        '/etc/minio-init/minio-policy-curator.json',
        '/etc/minio-init/minio-policy-ops-read.json',
      ]);
      // names are settings; no value of the environment is a credential
      expect(Object.keys(init?.environment ?? {}).sort()).toEqual([
        'S3_APP_USER',
        'S3_CURATOR_USER',
        'S3_OPS_READ_USER',
      ]);
    },
  );

  it('the core and the ops-api start only after minio-init exited with 0, and every later service waits for the core, so none starts if it failed', async () => {
    const services = servicesOf(await render('rehearsal'));
    for (const name of ['core', 'ops-api'])
      expect(services[name]?.depends_on?.['minio-init']?.condition, name).toBe(
        'service_completed_successfully',
      );
    for (const name of ['web-ssr', 'edge'])
      expect(services[name]?.depends_on?.['core']?.condition, name).toBe('service_healthy');
  });

  it('no service except minio-init and the MinIO server mounts a MinIO secret volume or holds a root credential; core and ops-api have their own user', async () => {
    const services = servicesOf(await render('rehearsal'));
    for (const [name, service] of Object.entries(services)) {
      const mounts = (service.volumes ?? []).map((v) => v.source);
      const holdsMinio = mounts.some((m) => m === 'secrets_minio' || m === 'secrets_minio_init');
      expect(holdsMinio, name).toBe(['minio', 'minio-init'].includes(name));
      const env = JSON.stringify(service.environment ?? {});
      // the server reads the root credential from FILES (the variables hold paths); nobody else names it at all
      if (name === 'minio')
        expect(service.environment).toEqual({
          MINIO_BROWSER: 'off',
          MINIO_ROOT_USER_FILE: '/run/prometheus/secrets/root_user',
          MINIO_ROOT_PASSWORD_FILE: '/run/prometheus/secrets/root_password',
        });
      else expect(env, name).not.toMatch(/MINIO_ROOT|root_password|root_user/);
    }
    expect(services['core']?.environment?.['S3_ACCESS_KEY_ID']).toBe('prometheus-app');
  });

  it('the names the back office reads `clean-vault` with: the reader and the public endpoint are settings of the ops-api, the key is its own secret file; it has no internal way to the store (R2 ruling 3)', async () => {
    const services = servicesOf(await render('rehearsal'));
    expect(services['ops-api']?.environment).toMatchObject({
      S3_OPS_READ_USER: 'prometheus-ops-read',
    });
    expect(services['ops-api']?.environment?.['S3_ENDPOINT']).toMatch(/^https:\/\/blob[.]/);
    expect(services['ops-api']?.environment).not.toHaveProperty('S3_INTERNAL_ENDPOINT');
    expect(services['ops-api']?.environment).not.toHaveProperty('S3_CA_PATH');
    expect(read('minio-init.sh')).toContain('s3_ops_read_secret_access_key');
  });
});
