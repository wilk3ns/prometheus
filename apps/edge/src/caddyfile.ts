import { renderCaddyfile } from '@prometheus/edge-render/render-caddyfile.mjs';
import type { EdgePlan } from './plan.js';
import type { PreparedRoots } from './web-root.js';
import type { CspPins } from './web-root.js';

/** The production Caddyfile of one start: the plan's inputs and the prepared roots, through the one renderer the dev edge uses too. */
export function renderEdgeCaddyfile(plan: EdgePlan, roots: PreparedRoots, pins: CspPins): string {
  return renderCaddyfile({
    profile: 'prod',
    domain: plan.domain,
    mode: plan.mode,
    publicPort: plan.publicPort,
    headers: plan.headers,
    upstreams: plan.upstreams,
    ...(plan.tls === undefined ? {} : { tls: plan.tls }),
    ...(plan.acmeEmail === undefined ? {} : { acmeEmail: plan.acmeEmail }),
    upstreamCa: plan.upstreamCa,
    trustedProxies: plan.trustedProxies,
    vendors: plan.vendors,
    vendorMode: plan.vendorMode,
    ...(plan.voiceRegion === undefined ? {} : { voiceRegion: plan.voiceRegion }),
    runtimeConfigRoot: roots.config,
    uploadMaxBytes: plan.uploadMaxBytes,
    blobStore: plan.blobStore,
    roots: { public: roots.public, pay: roots.public, app: roots.app, ops: roots.ops },
    hashes: { 'script-src': [...pins.pinned['script-src']], 'style-src': [...pins.pinned['style-src']] },
  });
}
