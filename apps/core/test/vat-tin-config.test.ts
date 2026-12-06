import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadCoreConfig } from '@prometheus/config';
import {
  VAT_RATE_BPS,
  marginFloorBps,
  priceCart,
  type WaterfallInput,
} from '../src/modules/commerce/index.js';
import { splitVat } from '../src/modules/commerce/domain/pricing.js';

const env = {
  INFRA_PROFILE: 'local',
  PG_HOST: 'localhost',
  PG_PORT: '5432',
  PG_DATABASE: 'p',
  SECRETS_DIR: resolve(tmpdir(), 'prometheus-secrets'),
  VALKEY_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY_ID: 'minio-dev',
  MOCK_OIDC_URL: 'http://localhost:9999',
  GOOGLE_OIDC_CLIENT_IDS: 'g',
  APPLE_OIDC_CLIENT_IDS: 'a',
};

/** [T4-G6][consult-2 Q1][M-5/B11] VAT TINs are typed config, rates are code constants, boot fails closed. */
describe('[Q1] VAT TIN configuration and rates', () => {
  it('boot refuses AZ_VAT_REGIME=POST_STS_INCLUSIVE without an AZ TIN (failing control: with it, boot succeeds)', () => {
    const inclusive = { ...env, AZ_VAT_REGIME: 'POST_STS_INCLUSIVE' };
    expect(() => loadCoreConfig(inclusive)).toThrow(ConfigError);
    expect(() => loadCoreConfig({ ...inclusive, VAT_REGISTRATIONS_JSON: '{"KZ":"KZ123456789012"}' })).toThrow(
      /AZ TIN/,
    );
    expect(
      loadCoreConfig({ ...inclusive, VAT_REGISTRATIONS_JSON: '{"AZ":"AZ1234567890"}' }).commerce.vatTin,
    ).toEqual({ AZ: 'AZ1234567890' });
  });

  it('the default PRE_STS_BETA boots without any TIN (a missing env var never breaks boot)', () => {
    expect(loadCoreConfig(env).commerce.vatTin).toEqual({});
  });

  it('rejects the old {tin, rate_bps} shape, unknown countries and TINs outside the HTML-safe charset', () => {
    for (const json of [
      '{"KZ":{"tin":"123456","rate_bps":1200}}',
      '{"XX":"ABC123"}',
      '{"AZ":"<script>1</script>"}',
      '{"AZ":"ab12345"}',
      '{"AZ":"A"}',
    ]) {
      expect(() => loadCoreConfig({ ...env, VAT_REGISTRATIONS_JSON: json }), json).toThrow(ConfigError);
    }
  });

  it('rates are the statutory constants and the spec formulas hold', () => {
    expect(VAT_RATE_BPS).toEqual({ AZ: 1800n, KZ: 1600n, GE: 1800n, UZ: 1200n, UA: 2000n });
    const g = 10_100n;
    const tin = { AZ: 'AZ1234567890', KZ: 'K1234', GE: 'G1234', UZ: 'U1234', UA: 'UA1234' };
    const vat = (j: string, regime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE' = 'POST_STS_INCLUSIVE') => {
      const r = splitVat(g, { jurisdiction: j, azVatRegime: regime, vatTin: tin });
      return r.ok ? r.vat : -1n;
    };
    expect(vat('AZ')).toBe((g * 18n + 59n) / 118n);
    expect(vat('KZ')).toBe((g * 16n + 58n) / 116n);
    expect(vat('GE')).toBe((g * 18n + 59n) / 118n);
    expect(vat('UZ')).toBe((g * 12n + 56n) / 112n);
    expect(vat('UA')).toBe((g * 20n + 60n) / 120n);
    expect(vat('AZ', 'PRE_STS_BETA')).toBe(0n);
  });

  it('UA is 0% without its TIN and 20% with it; KZ/GE/UZ without a TIN are refused', () => {
    const noTin = { azVatRegime: 'PRE_STS_BETA' as const, vatTin: {} };
    expect(splitVat(10_000n, { jurisdiction: 'UA', ...noTin })).toMatchObject({ ok: true, vat: 0n });
    expect(splitVat(12_000n, { jurisdiction: 'UA', ...noTin, vatTin: { UA: 'UA1234' } })).toMatchObject({
      ok: true,
      vat: 2_000n,
    });
    for (const j of ['KZ', 'GE', 'UZ'])
      expect(splitVat(10_000n, { jurisdiction: j, ...noTin })).toEqual({ ok: false });
  });

  it('the margin floor is 48.50% for UA sales with VAT and 49.00% otherwise', () => {
    expect(marginFloorBps('UA', true)).toBe(4850n);
    expect(marginFloorBps('UA', false)).toBe(4900n);
    expect(marginFloorBps('AZ', true)).toBe(4900n);
  });

  it('priceCart carries the UA VAT through the waterfall', () => {
    const base: WaterfallInput = {
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      prices: { T1: 4900n, T2: 7200n, T3: 9500n },
      lines: [
        { programId: 'a', admissionSeason: '2027-FALL', tier: 'T2' },
        { programId: 'b', admissionSeason: '2027-FALL', tier: 'T3' },
      ],
      applicantId: 'x',
      isAddOn: false,
      foundingBetaEnabled: false,
      paidBetaOrdersCount: 0,
      promo: undefined,
      promoUnknown: false,
      credits: [],
      tax: { jurisdiction: 'UA', azVatRegime: 'PRE_STS_BETA', vatTin: { UA: 'UA1234' } },
    };
    const r = priceCart(base);
    expect(r.ok && r.priced.totals.vat).toBeGreaterThan(0n);
  });
});

/** [T5-L] the vault object store is a LOCAL-profile concern: the Azure profile sets no S3 variable, and half a pair is refused. */
describe('[T5-L] S3 settings of the vault store are optional as a pair', () => {
  const noS3 = Object.fromEntries(
    Object.entries(env).filter(([k]) => k !== 'S3_ENDPOINT' && k !== 'S3_ACCESS_KEY_ID'),
  );
  it('boots without any S3 variable (vaultBlobs undefined); with both it carries the buckets', () => {
    expect(loadCoreConfig(noS3).vaultBlobs).toBeUndefined();
    expect(loadCoreConfig(env).vaultBlobs).toMatchObject({
      endpoint: 'http://localhost:9000',
      accessKeyId: 'minio-dev',
      quarantineBucket: 'quarantine',
      cleanVaultBucket: 'clean-vault',
    });
  });
  it('control: only one of the pair is a boot error', () => {
    expect(() => loadCoreConfig({ ...noS3, S3_ENDPOINT: 'http://localhost:9000' })).toThrow(ConfigError);
    expect(() => loadCoreConfig({ ...noS3, S3_ACCESS_KEY_ID: 'minio-dev' })).toThrow(ConfigError);
  });
});
