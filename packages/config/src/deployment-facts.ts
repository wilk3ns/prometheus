import { EdgeModeEnv, type EdgeMode } from './edge.js';
import { ConfigError, Refusals } from './errors.js';
import type { VendorMode } from './rehearsal.js';

/**
 * Ruling P4/P5 section 2: the edge, the core and the ops-api each read the vendor mode, the edge mode and the public domain from their own environment. They must agree (vendor mode, edge mode, domain and the bind address): an edge that
 * thinks it is a rehearsal in front of a core that thinks it is live (or a different domain) is a stack nobody can reason about. Compose sets the four facts once in a shared block, so a
 * mismatch means an overlay changed one service. The CLI compares the three BEFORE `up` and refuses with `DEPLOYMENT_FACTS_MISMATCH`.
 */
export const DEPLOYMENT_PARTIES = ['edge', 'core', 'ops-api'] as const;
export type DeploymentParty = (typeof DEPLOYMENT_PARTIES)[number];

export interface PartyFacts {
  readonly vendorMode: VendorMode;
  readonly edgeMode: EdgeMode;
  /** The public base domain, lower-case and without a trailing dot. */
  readonly domain: string;
  /** `EDGE_BIND_ADDRESS` as stated (`''` when the party does not state it). The edge publishes the ports, so core and ops-api can only check what the shared compose block tells them; a party that differs is an overlay that changed one service (R1 early read M-5). */
  readonly bindAddress: string;
}

export type DeploymentFactName = keyof PartyFacts;

export interface DeploymentFactsMismatch {
  readonly fact: DeploymentFactName;
  /** What each party has: the values are modes and a domain, never secrets. */
  readonly values: Readonly<Record<DeploymentParty, string>>;
}

const FACTS: readonly DeploymentFactName[] = ['vendorMode', 'edgeMode', 'domain', 'bindAddress'];

/** Every fact on which the three parties do not all agree (empty = they agree). Pure. */
export function findDeploymentFactsMismatches(
  parties: Readonly<Record<DeploymentParty, PartyFacts>>,
): readonly DeploymentFactsMismatch[] {
  const out: DeploymentFactsMismatch[] = [];
  for (const fact of FACTS) {
    const values = {
      edge: parties.edge[fact],
      core: parties.core[fact],
      'ops-api': parties['ops-api'][fact],
    };
    if (new Set(Object.values(values)).size > 1) out.push({ fact, values });
  }
  return out;
}

/** `DEPLOYMENT_FACTS_MISMATCH`, naming each fact and what every party has. Pure. */
export function assertDeploymentFactsAgree(parties: Readonly<Record<DeploymentParty, PartyFacts>>): void {
  const refusals = new Refusals();
  for (const m of findDeploymentFactsMismatches(parties))
    refusals.add(
      'DEPLOYMENT_FACTS_MISMATCH',
      `${m.fact}: ${DEPLOYMENT_PARTIES.map((p) => `${p}=${m.values[p]}`).join(', ')}`,
    );
  refusals.throwIfAny();
}

/**
 * One party's facts from its own environment (what the CLI reads from the rendered compose service). The same defaults the loaders apply (`VENDOR_MODE` unset is `live`); `EDGE_MODE` and
 * `PUBLIC_BASE_DOMAIN` are required, because a party that does not state them cannot be compared and must not be assumed to agree.
 */
export function readPartyFacts(env: Readonly<Record<string, string | undefined>>): PartyFacts {
  const problems: string[] = [];
  const clean = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };
  const rawMode = clean('VENDOR_MODE') ?? 'live';
  const vendorMode = rawMode === 'live' || rawMode === 'rehearsal' ? rawMode : undefined;
  if (vendorMode === undefined) problems.push("VENDOR_MODE: must be 'live' or 'rehearsal'");
  const edge = EdgeModeEnv.safeParse(clean('EDGE_MODE'));
  if (!edge.success) problems.push("EDGE_MODE: required ('localhost', 'acme' or 'cloudflare')");
  const rawDomain = clean('PUBLIC_BASE_DOMAIN')?.toLowerCase().replace(/\.$/, '');
  if (rawDomain === undefined) problems.push('PUBLIC_BASE_DOMAIN: required');
  if (problems.length > 0 || vendorMode === undefined || !edge.success || rawDomain === undefined)
    throw new ConfigError(
      problems.length > 0 ? problems : ['unreachable: a problem is recorded whenever a fact is absent'],
    );
  return {
    vendorMode,
    edgeMode: edge.data,
    domain: rawDomain,
    bindAddress: clean('EDGE_BIND_ADDRESS') ?? '',
  };
}
