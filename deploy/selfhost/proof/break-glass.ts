// [T8 R2 B6] One break-glass document view on the RUNNING rehearsal deployment `prometheus-selfhost`, through the edge: refused without a grant, a passkey step-up opens it, the link on blob.<domain>
// downloads as an attachment and is refused after its lifetime. It writes scratch rows and one administrator: a rehearsal only (any other deployment is refused before the first write). Afterwards remove the deployment: `pnpm selfhost:down --purge-data --no-erasures-export --confirm prometheus-selfhost`.
// Run from the repository root: node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/break-glass.ts
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SoftAuthenticator } from '../../../packages/infra-adapters/testing/webauthn-soft.js';
import { DockerCli } from '../cli/docker.js';
import { runHelper } from '../cli/helper.js';
import { pathsFor, postgresImage } from '../cli/layout.js';
import { main } from '../cli/main.js';
import { openStack } from '../cli/stack.js';
import { assertRehearsal } from './rehearsal-only.js';

const PROJECT = 'prometheus-selfhost';
const paths = pathsFor(PROJECT);
const stack = await openStack({ docker: new DockerCli(), project: PROJECT, paths, say: console.log });
assertRehearsal(stack.state);
const domain = stack.state.domain;
const suffix = stack.settings.get('PUBLIC_PORT_SUFFIX') ?? '';
const port = suffix === '' ? 443 : Number(suffix.slice(1));
const OPS = `ops.${domain}`;
const ORIGIN = `https://${OPS}${suffix}`;
// the CA as it is NOW (the copy in the generated folder is only what `trust` last exported)
const ca = (
  await runHelper(new DockerCli(), {
    project: PROJECT,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', 'cat /vol/pki_public/edge-ca.pem'],
    mounts: [{ volume: 'pki_public', readOnly: true }],
    writes: false,
  })
).stdout;

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
function call(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
  const at = new URL(url);
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        servername: at.hostname,
        ca,
        method: init.method ?? 'GET',
        path: `${at.pathname}${at.search}`,
        headers: {
          host: at.host,
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
          ...init.headers,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
  if (!ok) process.exitCode = 1;
};

// an administrator with a software key, through the founder's own commands
const auth = new SoftAuthenticator();
const email = `b6-${randomBytes(4).toString('hex')}@proof.example`;
const stateFile = join(tmpdir(), `prometheus-b6-state-${String(process.pid)}.json`);
const answerFile = join(tmpdir(), `prometheus-b6-answer-${String(process.pid)}.json`);
await main([
  'admin',
  'enroll',
  '--email',
  email,
  '--name',
  'B6 Proof',
  '--role',
  'SUPER_ADMIN',
  '--reason',
  'b6 proof',
  '--out',
  stateFile,
]);
const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { adminId: string; challenge: string };
writeFileSync(
  answerFile,
  JSON.stringify(
    auth.register(
      {
        rp: { id: OPS, name: 'Prometheus Ops' },
        user: { id: Buffer.from(state.adminId, 'utf8').toString('base64url'), name: email },
        challenge: state.challenge,
      } as never,
      ORIGIN,
    ),
  ),
);
await main(['admin', 'finish', '--state', stateFile, '--response', answerFile, '--reason', 'b6 proof']);
rmSync(stateFile, { force: true });
rmSync(answerFile, { force: true });

// one validated (not special-category) document with its file in clean-vault
const applicant = randomUUID();
const slot = randomUUID();
const doc = randomUUID();
const content = `%PDF-1.4 scratch b6 ${randomUUID()}`;
await stack.psql(
  `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${applicant}', 'b6-${applicant.slice(0, 8)}@proof.example', '${randomBytes(32).toString('hex')}', '${randomBytes(32).toString('hex')}');
INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${slot}', '${applicant}', 'PASSPORT');
INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, clean_blob, size_bytes, mime, validation_status) VALUES ('${doc}', '${applicant}', '${slot}', 'PASSPORT', 'doc/${doc}/c', ${String(content.length)}, 'application/pdf', 'VALIDATED');`,
);
await stack.compose([
  'run',
  '--rm',
  '--no-deps',
  '-T',
  '--entrypoint',
  'bash',
  'minio-init',
  '-c',
  `set -e; export MC_CONFIG_DIR=/tmp/mc; mkdir -p /tmp/mc/certs/CAs; cp /run/prometheus/pki/stack-ca.pem /tmp/mc/certs/CAs/; s=/run/prometheus/secrets; printf '%s\\n%s\\n' "$(cat $s/root_user)" "$(cat $s/root_password)" | mc alias set r https://minio:9000 >/dev/null; printf '%s' '${content}' > /tmp/scratch; mc cp -q /tmp/scratch r/clean-vault/doc/${doc}/c >/dev/null`,
]);

const origin = { origin: ORIGIN };
const json = (r: Reply): Record<string, unknown> =>
  JSON.parse(r.body.toString('utf8') || '{}') as Record<string, unknown>;
const options = await call(`${ORIGIN}/api/v1/admin/auth/login/options`, { method: 'POST', headers: origin });
const verify = await call(`${ORIGIN}/api/v1/admin/auth/login/verify`, {
  method: 'POST',
  headers: origin,
  body: { assertion: auth.assert(json(options) as never, ORIGIN) },
});
check('login through the edge', verify.status === 200, `${String(options.status)}/${String(verify.status)}`);
const cookie =
  (verify.headers['set-cookie'] as string[] | undefined)
    ?.find((c) => c.startsWith('__Host-ops_session='))
    ?.split(';')[0] ?? '';
const signedIn = { cookie, ...origin };
const view = `${ORIGIN}/api/v1/admin/documents/${doc}/break-glass`;
const before = await call(view, { headers: { cookie } });
check(
  'CONTROL: without a grant the view is refused',
  before.status === 403,
  `${String(before.status)} ${before.body.toString().slice(0, 120)}`,
);
const payload = { document_id: doc, reason: 'scratch proof of one break-glass view on the rehearsal stack' };
const stepUp = await call(`${ORIGIN}/api/v1/admin/step-up/options`, {
  method: 'POST',
  headers: signedIn,
  body: { action_type: 'BREAK_GLASS_DOCUMENT', payload },
});
const opened = await call(view, {
  method: 'POST',
  headers: signedIn,
  body: { payload, assertion: auth.assert(json(stepUp) as never, ORIGIN) },
});
check(
  'break glass opened',
  opened.status === 201,
  `${String(stepUp.status)}/${String(opened.status)} ${opened.body.toString().slice(0, 200)}`,
);
const seen = await call(view, { headers: { cookie } });
const url = String(json(seen)['download_url'] ?? 'https://none.invalid/');
check(
  'the view has a link on blob.<domain>',
  seen.status === 200 && new URL(url).hostname === `blob.${domain}`,
  `${String(seen.status)} ${new URL(url).host}`,
);
const ttl = Number(new URL(url).searchParams.get('X-Amz-Expires'));
const file = await call(url);
check(
  'the link downloads as an attachment',
  file.status === 200 &&
    String(file.headers['content-disposition']).startsWith('attachment') &&
    file.body.toString() === content,
  `${String(file.status)} disposition=${String(file.headers['content-disposition'])} ttl=${String(ttl)}s`,
);
await new Promise((r) => setTimeout(r, (ttl + 5) * 1000));
const late = await call(url);
check(
  'the link fails after its TTL',
  late.status === 403,
  `${String(late.status)} after ${String(ttl + 5)} s`,
);
