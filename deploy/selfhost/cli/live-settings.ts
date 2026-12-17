import { readFileSync } from 'node:fs';
import { COMPOSE_BASE, COMPOSE_REHEARSAL } from './layout.js';
import { liveConfigProblems } from './compose.js';
import type { Settings } from './settings.js';

/** Image variables are pinned by `up` itself and are never the founder's to supply. */
const PINNED_BY_UP = /^PROMETHEUS_[A-Z_]+_IMAGE$/;

/** The variables the compose files REQUIRE (`${NAME:?...}`). */
export function composeRequiredNames(): string[] {
  const names = new Set<string>();
  for (const file of [COMPOSE_BASE, COMPOSE_REHEARSAL])
    for (const match of readFileSync(file, 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g))
      names.add(match[1] ?? '');
  return [...names].filter((name) => !PINNED_BY_UP.test(name));
}

/**
 * Everything a LIVE deployment still lacks, as ONE list: the values Compose requires, and every refusal the core's own configuration loader reports for the environment Compose would give it (it
 * collects its refusals, so nothing is discovered one start at a time). Pure given the rendered core environment.
 */
export function liveSettingsMissing(settings: Settings, coreEnv: Readonly<Record<string, string>>): string[] {
  const required = composeRequiredNames()
    .filter((name) => (settings.get(name) ?? '') === '')
    .map((name) => `${name}: required (no default exists for a live deployment)`);
  return [...required, ...liveConfigProblems(coreEnv)];
}
