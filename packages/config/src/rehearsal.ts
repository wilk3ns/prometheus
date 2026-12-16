import { z } from 'zod';
import { EdgeModeEnv, type EdgeMode } from './edge.js';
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
}

/**
 * THE rehearsal-only predicate. A toggle that is legal only in rehearsal (Turnstile off, replayed AI, a mail sink, local fakes) is allowed exactly when the vendor
 * mode is rehearsal, the profile is not `azure` AND the edge is on localhost: the edge check means a rehearsal flag cannot be smuggled onto a public edge by the
 * vendor mode alone (conditions P1a).
 */
export function rehearsalOnlyAllowed(facts: DeploymentFacts): boolean {
  return facts.profile !== 'azure' && facts.vendorMode === 'rehearsal' && facts.edgeMode === 'localhost';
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
    const bind = env['EDGE_BIND_ADDRESS'];
    if (bind !== undefined && bind !== '' && bind !== LOOPBACK_BIND)
      refusals.add(
        'REHEARSAL_PUBLIC_BIND_FORBIDDEN',
        `EDGE_BIND_ADDRESS: rehearsal binds ${LOOPBACK_BIND} only`,
      );
  }
  return { profile, vendorMode, edgeMode };
}

/**
 * A1 H-2: `VENDOR_MODE=live` while the database says a rehearsal ever ran in it is `REHEARSAL_DATA_PRESENT`. The marker itself is `ops.deployment_marker`
 * (migration 0034); core, ops-api and curator read it through `DeploymentMarkerPort` at boot and pass the fact here.
 */
export function assertNoRehearsalData(vendorMode: VendorMode, rehearsalEver: boolean): void {
  if (vendorMode === 'live' && rehearsalEver) {
    const refusals = new Refusals();
    refusals.add(
      'REHEARSAL_DATA_PRESENT',
      'VENDOR_MODE=live but this database held rehearsal data (purge it or use a new project)',
    );
    refusals.throwIfAny();
  }
}
