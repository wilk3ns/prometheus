import { z } from 'zod';
import { EdgeModeEnv, isLocalhostDomain, type EdgeMode } from './edge.js';
import { Refusals } from './errors.js';
import type { ProductionProfile } from './profile.js';

/**
 * ADR-S-T8-01 "Rehearsal definition" and its three blast-radius locks (A1 H-1): rehearsal is the same images with the environment of a founder's workstation
 * (replayed AI answers, a mail sink, no Turnstile, no card checkout). Everything that is only legal there asks ONE predicate, {@link rehearsalOnlyAllowed}.
 */
export type VendorMode = 'live' | 'rehearsal';

export interface DeploymentFacts {
  readonly profile: ProductionProfile;
  readonly vendorMode: VendorMode;
  /** `undefined` when the process does not read it (the ops-api and the curator need only the vendor mode). */
  readonly edgeMode: EdgeMode | undefined;
  /** `PUBLIC_BASE_DOMAIN`, lower-case, without a trailing dot; `undefined` when the process does not state one. A rehearsal is local only when this is `localhost` or `*.localhost` too. */
  readonly domain: string | undefined;
}

/**
 * THE rehearsal-only predicate. A toggle that is legal only in rehearsal (Turnstile off, replayed AI, a mail sink, local fakes) is allowed exactly when the vendor
 * mode is rehearsal, the profile is not `azure`, the edge is on localhost AND the public domain is `localhost` or `*.localhost` (R1 early read M-5: the edge mode is a label, the name a student
 * would type is the fact): a rehearsal flag cannot be smuggled onto a public edge or a public name by the vendor mode alone (conditions P1a).
 */
export function rehearsalOnlyAllowed(facts: DeploymentFacts): boolean {
  return (
    facts.profile !== 'azure' &&
    facts.vendorMode === 'rehearsal' &&
    facts.edgeMode === 'localhost' &&
    facts.domain !== undefined &&
    isLocalhostDomain(facts.domain)
  );
}

const VendorModeEnv = z.enum(['live', 'rehearsal']);
const LOOPBACK_BIND = '127.0.0.1';

/**
 * Reads VENDOR_MODE (default `live`: the safe direction), EDGE_MODE and EDGE_BIND_ADDRESS and applies the three locks that need no database:
 * (a) rehearsal on `azure` is refused, (b) rehearsal binds the edge to `127.0.0.1` only and needs `EDGE_MODE=localhost`.
 * (c) the banner and the response header belong to the edge and the web apps.
 */
export function loadDeployment(
  env: Readonly<Record<string, string | undefined>>,
  profile: ProductionProfile,
  refusals: Refusals,
  options: { readonly edgeModeRequired: boolean },
): DeploymentFacts {
  const rawMode = env['VENDOR_MODE'];
  const mode = VendorModeEnv.safeParse(rawMode === undefined || rawMode === '' ? 'live' : rawMode);
  if (!mode.success) refusals.addPlain("VENDOR_MODE: must be 'live' or 'rehearsal'");
  const vendorMode: VendorMode = mode.success ? mode.data : 'live';
  const rawEdge = env['EDGE_MODE'] === '' ? undefined : env['EDGE_MODE'];
  const edge = rawEdge === undefined ? undefined : EdgeModeEnv.safeParse(rawEdge);
  if (edge !== undefined && !edge.success)
    refusals.addPlain("EDGE_MODE: must be 'localhost', 'acme' or 'cloudflare'");
  if (edge === undefined && options.edgeModeRequired)
    refusals.addPlain(
      `EDGE_MODE: required when INFRA_PROFILE=${profile} ('localhost', 'acme' or 'cloudflare')`,
    );
  const edgeMode = edge?.success === true ? edge.data : undefined;
  const rawDomain = env['PUBLIC_BASE_DOMAIN']?.trim().toLowerCase().replace(/\.$/, '');
  const domain = rawDomain === undefined || rawDomain === '' ? undefined : rawDomain;
  if (vendorMode === 'rehearsal') {
    if (profile === 'azure')
      refusals.add(
        'REHEARSAL_FORBIDDEN_ON_AZURE',
        'VENDOR_MODE=rehearsal is refused when INFRA_PROFILE=azure',
      );
    if (edgeMode !== undefined && edgeMode !== 'localhost')
      refusals.add(
        'REHEARSAL_REQUIRES_LOCALHOST_EDGE',
        `VENDOR_MODE=rehearsal requires EDGE_MODE=localhost (got ${edgeMode})`,
      );
    // on a localhost edge the NAME must be local too; on any other edge the edge refusal above already says so
    if (edgeMode === 'localhost' && (domain === undefined || !isLocalhostDomain(domain)))
      refusals.add(
        'REHEARSAL_REQUIRES_LOCALHOST_DOMAIN',
        'VENDOR_MODE=rehearsal requires PUBLIC_BASE_DOMAIN to be localhost or a *.localhost name',
      );
    const bind = env['EDGE_BIND_ADDRESS'];
    if (bind !== undefined && bind !== '' && bind !== LOOPBACK_BIND)
      refusals.add(
        'REHEARSAL_PUBLIC_BIND_FORBIDDEN',
        `EDGE_BIND_ADDRESS: rehearsal binds ${LOOPBACK_BIND} only`,
      );
  }
  return { profile, vendorMode, edgeMode, domain };
}

/**
 * A1 H-2 and ruling P4/P5 section 2: the two-way deployment marker. `ops.deployment_marker.rehearsal_ever` (migration 0034) says whether this database ever held rehearsal data; the migrate
 * one-shot sets it before anything runs in rehearsal and nothing ever clears it. One check for every process that reads it (core, ops-api, the curator):
 *   - `live` over a true marker is `REHEARSAL_DATA_PRESENT` (rehearsal data must never become live data);
 *   - `rehearsal` over a false marker is `REHEARSAL_MARKER_MISSING` (the database is not one `migrate` prepared for a rehearsal, so it may be a live one: a rehearsal is never run on it).
 * The other two pairs (live/false, rehearsal/true) are the consistent ones. The marker is read at boot through `DeploymentMarkerPort`; this function is pure.
 */
export function assertDeploymentMarker(vendorMode: VendorMode, rehearsalEver: boolean): void {
  const refusals = new Refusals();
  if (vendorMode === 'live' && rehearsalEver)
    refusals.add(
      'REHEARSAL_DATA_PRESENT',
      'VENDOR_MODE=live but this database held rehearsal data (purge it or use a new project)',
    );
  if (vendorMode === 'rehearsal' && !rehearsalEver)
    refusals.add(
      'REHEARSAL_MARKER_MISSING',
      'VENDOR_MODE=rehearsal but this database carries no rehearsal marker (migrate sets it for a rehearsal stack; never run a rehearsal on a database that may be live)',
    );
  refusals.throwIfAny();
}
