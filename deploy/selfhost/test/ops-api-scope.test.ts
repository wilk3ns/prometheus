import { describe, expect, it } from 'vitest';
import { OPS_API_SECRETS } from '../../../apps/core/src/composition/prod-secrets.js';
import {
  PROBE_BUCKETS,
  judgeAccess,
  judgeInventory,
  judgeMounts,
  parseScope,
  type ScopeAccessRow,
} from '../proof/ops-api-scope.mjs';
import { SERVICE_TABLE } from '../service-table.mjs';

/** [ENG-T8 P8b][ADR-S-T8-05/-06] the judges of the ops-api scope proof, each with the control that must turn it red. */
const clean = {
  files: [{ name: 's3_ops_read_secret_access_key', sha256: 'a' }],
  env: [{ name: 'S3_OPS_READ_USER', sha256: 'b', urlPassword: false }],
};
const judge = (inventory: typeof clean) =>
  judgeInventory({
    inventory,
    allowedFiles: OPS_API_SECRETS,
    requiredFiles: ['s3_ops_read_secret_access_key'],
    forbidden: [{ name: 's3_secret_access_key', sha256: 'APP' }],
  });
const file = (name: string, sha256: string) => ({ name, sha256 });
const variable = (name: string, sha256 = 'z', urlPassword = false) => ({ name, sha256, urlPassword });

describe('[ENG-T8 P8b] judgeInventory', () => {
  it('the row of the ops-api names no application, curator, root or app_core secret', () => {
    for (const name of [
      's3_secret_access_key',
      's3_app_secret_access_key',
      's3_curator_secret_access_key',
      'root_password',
      'app_core_db_password',
    ])
      expect(OPS_API_SECRETS).not.toContain(name);
  });
  it('is quiet on a clean inventory and on none at all is not', () => {
    expect(judge(clean)).toEqual([]);
    expect(
      judgeInventory({ inventory: undefined, allowedFiles: [], requiredFiles: [], forbidden: [] }),
    ).toHaveLength(1);
  });
  it('CONTROLS: a foreign file, a missing one, a forbidden value under an allowed name, in a variable, a foreign variable and a URL password', () => {
    expect(judge({ ...clean, files: [...clean.files, file('s3_secret_access_key', 'x')] })).toEqual([
      'secret file outside the row: s3_secret_access_key',
    ]);
    expect(judge({ ...clean, files: [] })).toEqual(['secret file missing: s3_ops_read_secret_access_key']);
    expect(judge({ ...clean, files: [...clean.files, file('valkey_password', 'APP')] })).toEqual([
      'file valkey_password holds the value of s3_secret_access_key',
    ]);
    expect(judge({ ...clean, env: [variable('INNOCENT', 'APP')] })).toEqual([
      'variable INNOCENT holds the value of s3_secret_access_key',
    ]);
    for (const name of ['S3_ACCESS_KEY_ID', 'MINIO_ROOT_USER', 'AWS_SECRET_ACCESS_KEY', 'S3_APP_USER'])
      expect(judge({ ...clean, env: [variable(name)] })).toEqual([
        `variable ${name} is not for this service`,
      ]);
    expect(judge({ ...clean, env: [variable('OPS_API_SERVER_DATABASE_URL', 'z', true)] })).toEqual([
      'variable OPS_API_SERVER_DATABASE_URL is a URL with a password',
    ]);
  });
});

describe('[ENG-T8 P8b] judgeMounts against the service table row', () => {
  const row = SERVICE_TABLE.find((service) => service.service === 'ops-api');
  if (row === undefined) throw new Error('no ops-api row');
  const mount = (Name: string, RW = false) => ({ Type: 'volume', Name, Destination: `/x/${Name}`, RW });
  const mounts = [mount('p_secrets_ops_api'), mount('p_pki_public')];
  const problems = (m: ReturnType<typeof mount>[]) => judgeMounts({ mounts: m, row, project: 'p' });

  it('the two volumes of the row, read-only, and nothing else', () => {
    expect(problems(mounts)).toEqual([]);
  });
  it('CONTROLS: another secret volume, a writable mount, a bind and a missing volume', () => {
    expect(problems([...mounts, mount('p_secrets_core')])[0]).toContain('outside the row');
    expect(problems([mounts[0]!, mount('p_pki_public', true)])).toEqual(['mount p_pki_public is writable']);
    expect(problems([...mounts, { Type: 'bind', Name: '', Destination: '/host', RW: false }])[0]).toContain(
      'bind',
    );
    expect(problems([mounts[0]!])).toEqual(['mount missing: p_pki_public']);
  });
});

describe('[ENG-T8 P8b] judgeAccess', () => {
  const rows = (over: (r: ScopeAccessRow) => ScopeAccessRow = (r) => r): ScopeAccessRow[] =>
    PROBE_BUCKETS.flatMap((bucket) =>
      (['get', 'list', 'put', 'delete'] as const).map((op) =>
        over({ bucket, op, allowed: bucket === 'clean-vault' && op === 'get', status: 403 }),
      ),
    );
  it('GET on clean-vault only', () => {
    expect(judgeAccess(rows())).toEqual([]);
  });
  it('CONTROLS: a write allowed, a read elsewhere, the link not serving, an unanswered row and a row not probed', () => {
    const change = (bucket: string, op: string, allowed: boolean | null) =>
      judgeAccess(rows((r) => (r.bucket === bucket && r.op === op ? { ...r, allowed } : r)));
    expect(change('clean-vault', 'put', true)).toHaveLength(1);
    expect(change('exports', 'get', true)).toHaveLength(1);
    expect(change('clean-vault', 'get', false)).toHaveLength(1);
    expect(change('wiki-snapshots', 'list', null)[0]).toContain('no answer');
    expect(judgeAccess(rows().slice(1))).toEqual(['quarantine get: not probed']);
  });
  it('parseScope reads the three kinds of line and ignores the rest', () => {
    const out = parseScope(
      'noise\nINVENTORY {"files":[],"env":[]}\nACCESS {"bucket":"exports","op":"get","allowed":false,"status":403}\nPUBLIC_LINK https://blob.x/y\n',
    );
    expect([out.inventory, out.access.length, out.publicLink]).toEqual([
      { files: [], env: [] },
      1,
      'https://blob.x/y',
    ]);
  });
});
