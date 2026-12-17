import { describe, expect, it } from 'vitest';
import {
  buildManifest,
  expectedPermissions,
  judgeManifest,
  parseInspect,
  reportExpiry,
} from '../cli/manifest.js';

const SECRET = 'secrets_core/app_core_db_password';
const inspectText = (mode = '400', owner = '10010:10010', hash = 'aaaaaaaaaaaaaaaa'): string =>
  [
    `D|secrets_core|500|10010:10010`,
    `F|${SECRET}|${mode}|${owner}|${hash}`,
    `F|secrets_core/http_tls_cert_pem|400|10010:10010|bbbbbbbbbbbbbbbb`,
    `C|secrets_core/http_tls_cert_pem|${String(Math.floor(Date.parse('2027-01-20T00:00:00Z') / 1000))}|core`,
    `F|pki_public/stack-ca.pem|444|0:0|cccccccccccccccc`,
    `F|init_state/pki/stack-ca.key|400|0:0|NOHASH`,
  ].join('\n');

describe('[T8-P5c] the manifest judges files by name, mode, owner and content, never by value', () => {
  const recorded = buildManifest(parseInspect(inspectText()));

  it('records secret files with their hash prefix and issued files (certificates, keys, authorities) without one', () => {
    expect(recorded[SECRET]).toBe('aaaaaaaaaaaaaaaa');
    expect(recorded['secrets_core/http_tls_cert_pem']).toBeNull();
    expect(recorded['pki_public/stack-ca.pem']).toBeNull();
    expect(recorded['init_state/pki/stack-ca.key']).toBeNull();
  });

  it('an untouched deployment has no finding', () => {
    expect(judgeManifest(recorded, parseInspect(inspectText()))).toEqual({
      missing: [],
      contentChanged: [],
      permissionsWrong: [],
      unexpected: [],
    });
  });

  it('control: a tampered file MODE is a finding (0444 instead of 0400)', () => {
    const findings = judgeManifest(recorded, parseInspect(inspectText('444')));
    expect(findings.permissionsWrong).toEqual([SECRET]);
    expect(findings.contentChanged).toEqual([]);
  });

  it('control: a tampered OWNER is a finding', () => {
    expect(judgeManifest(recorded, parseInspect(inspectText('400', '0:0'))).permissionsWrong).toEqual([
      SECRET,
    ]);
  });

  it('control: changed content is a finding, and so is a missing file', () => {
    expect(
      judgeManifest(recorded, parseInspect(inspectText('400', '10010:10010', 'ffffffffffffffff')))
        .contentChanged,
    ).toEqual([SECRET]);
    expect(judgeManifest(recorded, parseInspect('D|secrets_core|500|10010:10010')).missing).toContain(SECRET);
  });

  it('control: a directory that is not 0500 is a finding', () => {
    const findings = judgeManifest(
      recorded,
      parseInspect(inspectText().replace('D|secrets_core|500', 'D|secrets_core|755')),
    );
    expect(findings.permissionsWrong).toEqual(['secrets_core/']);
  });

  it('the expected owner of each service volume is the uid of its image; the public certificates are 0444 root', () => {
    expect(expectedPermissions('secrets_ops_api/x')).toEqual({ mode: '400', owner: '10011:10011' });
    expect(expectedPermissions('secrets_valkey/x')).toEqual({ mode: '400', owner: '999:1000' });
    expect(expectedPermissions('pki_public/edge-ca.pem')).toEqual({ mode: '444', owner: '0:0' });
    expect(expectedPermissions('pg_data/PG_VERSION')).toBeUndefined();
  });
});

describe('[T8-P5c] certificate expiry: warning at 30 days, expired is a refusal upstream', () => {
  const at = (iso: string): number => Date.parse(iso);
  const seen = parseInspect(inspectText());

  it('a certificate with more than 30 days left raises nothing', () => {
    const report = reportExpiry(seen, at('2026-12-01T00:00:00Z'));
    expect(report.expired).toEqual([]);
    expect(report.expiring).toEqual([]);
  });

  it('control: with 20 days left it is reported as expiring; with a negative count, expired', () => {
    expect(reportExpiry(seen, at('2026-12-31T00:00:00Z')).expiring.map((e) => e.days)).toEqual([20]);
    expect(reportExpiry(seen, at('2027-02-01T00:00:00Z')).expired).toEqual([
      'secrets_core/http_tls_cert_pem',
    ]);
  });
});
