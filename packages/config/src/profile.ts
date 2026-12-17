import { z } from 'zod';

/**
 * ADR-S-T8-01: `dev-test` is the developer machine and the test harness (fakes, dev routes, plaintext allowed); `self-hosted` and `azure` are the two
 * production targets and refuse every convenience of the first.
 */
export const INFRA_PROFILES = ['dev-test', 'self-hosted', 'azure'] as const;
export type InfraProfile = (typeof INFRA_PROFILES)[number];
export type ProductionProfile = Exclude<InfraProfile, 'dev-test'>;

/**
 * `local` is the legacy name of `dev-test` and parses as it for one tranche, so the existing scripts and integration tests do not change (ADR-S-T8-01).
 * T8 P19 deletes it.
 */
export const LEGACY_LOCAL_PROFILE = 'local';

export const InfraProfileEnv = z
  .enum([...INFRA_PROFILES, LEGACY_LOCAL_PROFILE])
  .transform((v): InfraProfile => (v === LEGACY_LOCAL_PROFILE ? 'dev-test' : v));

export function isProduction(profile: InfraProfile): profile is ProductionProfile {
  return profile !== 'dev-test';
}

/** For the helpers that take the profile as text (they predate the enum): `dev-test` or its legacy name `local`. */
export function isDevTestProfile(profile: string): boolean {
  return profile === 'dev-test' || profile === LEGACY_LOCAL_PROFILE;
}
