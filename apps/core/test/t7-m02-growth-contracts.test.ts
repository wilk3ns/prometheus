import { describe, expect, it } from 'vitest';
import {
  CHANNEL_SPEND_MAX_USD_MICROS,
  ChannelSpendInput,
  EXPERIMENT_PROTECTED_FRAGMENTS,
  EXPERIMENT_SAFE_SLOT_PREFIXES,
  ExperimentCreateInput,
  ExperimentPatchInput,
  isSafeExperimentSlot,
} from '@prometheus/contracts';
import { auditState, cleanAudit } from '../src/modules/admin/domain/audit.js';

/**
 * [T7-M-0.2][U-4, CB-03] the pure rules behind the growth routes: the safe-slot predicate (the twin of `chk_experiment_safe_slot_prefix`, proved against the database in t7-m02-growth.it.ts), the
 * channel-spend bounds, and that the audit state of both routes passes the zero-PII allowlist at its extremes.
 */
describe('[T7-M-0.2] isSafeExperimentSlot', () => {
  it.each(EXPERIMENT_SAFE_SLOT_PREFIXES)(
    'accepts %s.<name> and refuses the bare prefix, an empty name and an upper-case name',
    (prefix) => {
      expect(isSafeExperimentSlot(`${prefix}.hero_cta_2`)).toBe(true);
      expect(isSafeExperimentSlot(prefix)).toBe(false);
      expect(isSafeExperimentSlot(`${prefix}.`)).toBe(false);
      expect(isSafeExperimentSlot(`${prefix}.Hero`)).toBe(false);
    },
  );

  it.each(EXPERIMENT_PROTECTED_FRAGMENTS)(
    'refuses a safe prefix whose name carries %s (CONTROL: the same slot without it is safe)',
    (fragment) => {
      expect(isSafeExperimentSlot(`landing.${fragment}_block`)).toBe(false);
      expect(isSafeExperimentSlot('landing.hero_block')).toBe(true);
    },
  );

  it('refuses a prefix that merely resembles a safe one and a slot with a second dot', () => {
    for (const slot of [
      'landing2.hero',
      'xlanding.hero',
      'landing.hero.sub',
      'LANDING.hero',
      ' landing.hero',
    ])
      expect(isSafeExperimentSlot(slot), slot).toBe(false);
  });
});

describe('[T7-M-0.2] growth route inputs', () => {
  const create = { experiment_key: 'hero_copy_test', slot_key: 'landing.hero_cta', variants: ['a', 'b'] };

  it('an experiment defaults to 0 % traffic and takes 2 to 4 distinct variants', () => {
    expect(ExperimentCreateInput.parse(create).traffic_pct).toBe(0);
    for (const variants of [['a'], ['a', 'a'], ['a', 'b', 'c', 'd', 'e'], ['A', 'b'], ['a b', 'c']])
      expect(ExperimentCreateInput.safeParse({ ...create, variants }).success, JSON.stringify(variants)).toBe(
        false,
      );
  });

  it('a patch names a status or a traffic share and nothing else', () => {
    const reason = 'a justification of enough length';
    expect(ExperimentPatchInput.safeParse({ status: 'RUNNING', reason }).success).toBe(true);
    expect(ExperimentPatchInput.safeParse({ traffic_pct: 0, reason }).success).toBe(true);
    for (const bad of [
      {},
      { reason },
      { status: 'RUNNING' },
      { status: 'RUNNING', reason: 'short' },
      { status: 'DRAFT', reason },
      { status: 'PAUSED', reason },
      { traffic_pct: 1.5, reason },
      { slot_key: 'landing.x', reason },
    ])
      expect(ExperimentPatchInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('a spend of exactly the cap is accepted, one micro more is not, and the cap in cents fits the audit allowlist', () => {
    const cell = { day: '2026-12-13', channel: 'google_cpc', utm_source: 'brand' };
    expect(
      ChannelSpendInput.safeParse({ ...cell, spend_usd_micros: CHANNEL_SPEND_MAX_USD_MICROS }).success,
    ).toBe(true);
    expect(
      ChannelSpendInput.safeParse({ ...cell, spend_usd_micros: CHANNEL_SPEND_MAX_USD_MICROS + 1 }).success,
    ).toBe(false);
    const maxTarget = `CHANNEL_SPEND:2026-12-13.${'c'.repeat(16)}.${'u'.repeat(32)}`;
    expect(() =>
      cleanAudit({
        action: 'CHANNEL_SPEND_SET',
        targetType: 'CHANNEL_SPEND',
        targetId: maxTarget,
        before: auditState({ spend_cents: CHANNEL_SPEND_MAX_USD_MICROS / 10_000 }),
        after: auditState({ spend_cents: 0 }),
        reason: 'daily channel spend corrected',
      }),
    ).not.toThrow();
  });

  it('the audit allowlist takes the new keys (a share up to 100) and still refuses 101 and a free-text channel', () => {
    const ok = (state: Parameters<typeof auditState>[0]) =>
      cleanAudit({
        action: 'EXPERIMENT_UPDATED',
        targetType: 'EXPERIMENT',
        targetId: 'EXPERIMENT:hero_copy_test',
        after: auditState(state),
        reason: 'experiment traffic changed',
      });
    expect(() => ok({ traffic_pct: 100, experiment_status: 'RUNNING' })).not.toThrow();
    expect(() => ok({ traffic_pct: 101 })).toThrow();
    expect(() =>
      cleanAudit({
        action: 'CHANNEL_SPEND_SET',
        targetType: 'CHANNEL_SPEND',
        targetId: 'CHANNEL_SPEND:2026-12-13.an applicant@example.test.x',
        reason: 'daily channel spend entered',
      }),
    ).toThrow();
  });
});
