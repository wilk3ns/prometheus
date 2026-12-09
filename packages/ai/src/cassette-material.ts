import type { ModelTier } from '@prometheus/contracts';
import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import type { CassetteKeyMaterial, ImageInput } from './adapters/types.js';
import type { GenerateCall } from './call-types.js';
import { loadPrompt } from './prompts/registry.js';
import { ROUTES } from './routes.js';
import { sanitizeUntrusted, type UntrustedDocument } from './untrusted.js';

/** Hash of the caller-visible input: template variables + sanitised untrusted documents (nonce excluded). */
export function inputHashOf(
  vars: Readonly<Record<string, unknown>>,
  untrusted: readonly UntrustedDocument[],
  repair: string | null,
  images: readonly ImageInput[] = [],
): string {
  return sha256Hex(
    canonicalJson({
      vars,
      untrusted: untrusted.map((d) => ({ kind: d.kind, url: d.url, text: sanitizeUntrusted(d.text) })),
      repair,
      // only present when there are rasters, so every pre-vision cassette key is unchanged
      ...(images.length === 0 ? {} : { images: images.map((i) => i.sha256) }),
    }),
  );
}

/** Conservative input tokens of one page raster (a 200-DPI A4 JPEG tiles to well below this on both vendors). */
export const IMAGE_TOKENS_ESTIMATE = 2_000;

/** The cassette key material a call will use on `tier` (shared with cassette synthesis tooling). */
export function cassetteMaterialFor(
  call: Pick<GenerateCall<unknown>, 'route' | 'excludeFamily' | 'vars' | 'untrusted' | 'images'>,
  tier: ModelTier,
  repair: string | null = null,
): CassetteKeyMaterial {
  const route = ROUTES[call.route];
  if (route.promptId === undefined) throw new Error(`${call.route} has no prompt`);
  return {
    route: call.route,
    promptHash: loadPrompt(route.promptId).sha256,
    tier,
    excludeFamily: call.excludeFamily ?? null,
    inputHash: inputHashOf(call.vars, call.untrusted ?? [], repair, call.images ?? []),
  };
}
