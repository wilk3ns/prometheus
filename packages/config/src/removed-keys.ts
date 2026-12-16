import type { Refusals } from './errors.js';

/** Removed variables: still present in a process environment means the operator's template is stale. */
const REMOVED_KEYS: ReadonlyArray<{ readonly key: string; readonly replacement: string }> = [
  { key: 'FOUNDING_BETA_ENABLED', replacement: 'CAMPAIGNS_ENABLED' },
];

/** Refuses a variable that no longer exists. Applies to every profile: a campaign switch must not depend on which name an environment still carries. */
export function removedKeyRefusals(
  env: Readonly<Record<string, string | undefined>>,
  refusals: Refusals,
): void {
  for (const { key, replacement } of REMOVED_KEYS)
    if (env[key] !== undefined)
      refusals.add(
        'CONFIG_KEY_REMOVED',
        `${key}: removed, use ${replacement} (campaigns follow ${replacement} only)`,
      );
}
