import { isAbsolute } from 'node:path';
import { hostAllowed, parseHostPatterns } from '@prometheus/kernel';
import { z } from 'zod';
import { ConfigError, type Refusals } from './errors.js';
import { rehearsalOnlyAllowed, type DeploymentFacts } from './rehearsal.js';

/**
 * Model-router configuration (ENG-T2 §3.4, ENG-T3 §0.1 item 4). `AI_MODE=replay` is the default and needs ZERO
 * keys: every call is served from committed cassettes. `AI_MODE=live` reads provider keys through SecretsPort
 * (`openai_api_key`, `gemini_api_key`), never from the environment.
 *
 * APPLICANT_PII approval is bound to the ENDPOINT HOST, never a boolean flag:
 *  - OpenAI: the effective host (OPENAI_BASE_URL, default `api.openai.com`) must match OPENAI_PII_ALLOWED_HOSTS
 *    (default `*.openai.azure.com,*.cognitiveservices.azure.com`; `api.openai.com` only when listed explicitly;
 *    an explicitly empty value denies everything);
 *  - Gemini: only Vertex AI hosts matching VERTEX_PII_ALLOWED_HOSTS (default
 *    `*-aiplatform.googleapis.com,aiplatform.googleapis.com`); the consumer Gemini API
 *    (`generativelanguage.googleapis.com`) is unconditionally refused for APPLICANT_PII (ADR-010 rule 6) and can
 *    never be listed.
 */
const AbsolutePath = z.string().refine((p) => isAbsolute(p), { message: 'must be an absolute path' });

export const DEFAULT_OPENAI_PII_ALLOWED_HOSTS = '*.openai.azure.com,*.cognitiveservices.azure.com';
export const DEFAULT_VERTEX_PII_ALLOWED_HOSTS = '*-aiplatform.googleapis.com,aiplatform.googleapis.com';
/** Consumer Gemini API host: hard-refused for APPLICANT_PII whatever the configuration says. */
export const GEMINI_CONSUMER_HOST = 'generativelanguage.googleapis.com';
const OPENAI_DEFAULT_HOST = 'api.openai.com';

const AiEnv = z.discriminatedUnion('AI_MODE', [
  z.object({
    AI_MODE: z.literal('replay'),
    AI_CASSETTE_DIR: AbsolutePath,
  }),
  z.object({
    AI_MODE: z.literal('live'),
    OPENAI_BASE_URL: z.url({ protocol: /^https$/ }).optional(),
    OPENAI_PII_ALLOWED_HOSTS: z.string().optional(),
    GEMINI_MODE: z.enum(['direct', 'vertex']).default('direct'),
    VERTEX_PROJECT: z.string().min(1).optional(),
    VERTEX_LOCATION: z
      .string()
      .regex(/^(global|[a-z]+-[a-z]+\d+)$/)
      .default('europe-west3'),
    VERTEX_PII_ALLOWED_HOSTS: z.string().optional(),
  }),
]);

export type AiConfig =
  | { readonly mode: 'replay'; readonly cassetteDir: string }
  | {
      readonly mode: 'live';
      readonly openai: { readonly baseURL: string | undefined; readonly piiApproved: boolean };
      readonly gemini:
        | { readonly mode: 'direct'; readonly piiApproved: false }
        | {
            readonly mode: 'vertex';
            readonly project: string;
            readonly location: string;
            readonly piiApproved: boolean;
          };
    };

/** Vertex AI regional endpoint host (`global` uses the un-prefixed host). */
export function vertexHost(location: string): string {
  return location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
}

export function loadAiConfig(env: Readonly<Record<string, string | undefined>>): AiConfig {
  // empty strings are significant for the allowlists (explicitly empty = deny), so only those keep ''
  const parsed = AiEnv.safeParse({ AI_MODE: 'replay', ...stripEmpty(env), ...allowlists(env) });
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'AI_MODE'}: ${i.message}`));
  }
  const e = parsed.data;
  if (e.AI_MODE === 'replay') return { mode: 'replay', cassetteDir: e.AI_CASSETTE_DIR };
  if (e.GEMINI_MODE === 'vertex' && e.VERTEX_PROJECT === undefined) {
    throw new ConfigError(['VERTEX_PROJECT: required when GEMINI_MODE=vertex']);
  }
  const openaiPatterns = parseHostPatterns(e.OPENAI_PII_ALLOWED_HOSTS ?? DEFAULT_OPENAI_PII_ALLOWED_HOSTS);
  const vertexPatterns = parseHostPatterns(e.VERTEX_PII_ALLOWED_HOSTS ?? DEFAULT_VERTEX_PII_ALLOWED_HOSTS);
  if (
    hostAllowed(GEMINI_CONSUMER_HOST, vertexPatterns) ||
    hostAllowed(GEMINI_CONSUMER_HOST, openaiPatterns)
  ) {
    throw new ConfigError([
      `VERTEX_PII_ALLOWED_HOSTS: ${GEMINI_CONSUMER_HOST} (consumer Gemini API) can never carry applicant data`,
    ]);
  }
  const openaiHost =
    e.OPENAI_BASE_URL === undefined ? OPENAI_DEFAULT_HOST : new URL(e.OPENAI_BASE_URL).hostname.toLowerCase();
  return {
    mode: 'live',
    openai: { baseURL: e.OPENAI_BASE_URL, piiApproved: hostAllowed(openaiHost, openaiPatterns) },
    gemini:
      e.GEMINI_MODE === 'vertex' && e.VERTEX_PROJECT !== undefined
        ? {
            mode: 'vertex',
            project: e.VERTEX_PROJECT,
            location: e.VERTEX_LOCATION,
            piiApproved: hostAllowed(vertexHost(e.VERTEX_LOCATION), vertexPatterns),
          }
        : { mode: 'direct', piiApproved: false },
  };
}

function allowlists(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['OPENAI_PII_ALLOWED_HOSTS', 'VERTEX_PII_ALLOWED_HOSTS']) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function stripEmpty(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') out[k] = v;
  return out;
}

/** The only domains a PII allowlist entry may sit under (a wildcard may replace the leading label, or on Vertex the region prefix, and nothing broader). */
const OPENAI_VENDOR_SUFFIXES = ['openai.azure.com', 'cognitiveservices.azure.com', OPENAI_DEFAULT_HOST];
const VERTEX_VENDOR_SUFFIXES = ['aiplatform.googleapis.com'];

function entryWithinVendor(entry: string, suffixes: readonly string[], regionPrefix: boolean): boolean {
  const p = entry.trim().toLowerCase();
  if (p.includes('*')) {
    // a wildcard is the leading label only (`*.suffix`) or, on Vertex, the region prefix (`*-suffix`)
    if (!p.startsWith('*.') && !(regionPrefix && p.startsWith('*-'))) return false;
    const rest = p.slice(2);
    return !rest.includes('*') && suffixes.includes(rest);
  }
  return suffixes.some((s) => p === s || p.endsWith(`.${s}`) || (regionPrefix && p.endsWith(`-${s}`)));
}

function pinnedPiiHosts(
  env: Readonly<Record<string, string | undefined>>,
  name: 'OPENAI_PII_ALLOWED_HOSTS' | 'VERTEX_PII_ALLOWED_HOSTS',
  suffixes: readonly string[],
  regionPrefix: boolean,
  refusals: Refusals,
): void {
  const raw = env[name];
  const entries = (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '');
  if (entries.length === 0) {
    refusals.add(
      'PII_HOSTS_UNPINNED',
      `${name}: must be set explicitly (the default list is not accepted in production)`,
    );
    return;
  }
  if (entries.some((e) => !entryWithinVendor(e, suffixes, regionPrefix)))
    refusals.add(
      'PII_HOSTS_UNPINNED',
      `${name}: every entry must be an exact host or a one-label wildcard under ${suffixes.join(' / ')}`,
    );
}

/**
 * The model-router configuration of a production profile (ADR-S-T8-01, A1 H-3): `AI_MODE=replay` serves recorded answers and is legal only where the
 * rehearsal predicate holds; `AI_MODE=live` must pin the two applicant-data allowlists (no defaults, no wildcard broader than the vendor's own domain).
 */
export function loadDeploymentAiConfig(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): AiConfig | undefined {
  // the pin is judged on the raw allowlists first, so a wildcard the library would also refuse is still reported under its own code
  const mode = env['AI_MODE'] === undefined || env['AI_MODE'] === '' ? 'replay' : env['AI_MODE'];
  if (mode === 'live') {
    pinnedPiiHosts(env, 'OPENAI_PII_ALLOWED_HOSTS', OPENAI_VENDOR_SUFFIXES, false, refusals);
    pinnedPiiHosts(env, 'VERTEX_PII_ALLOWED_HOSTS', VERTEX_VENDOR_SUFFIXES, true, refusals);
  }
  let config: AiConfig;
  try {
    config = loadAiConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const issue of error.issues) refusals.addPlain(issue);
    return undefined;
  }
  if (config.mode === 'replay' && !rehearsalOnlyAllowed(deployment))
    refusals.add(
      'AI_REPLAY_FORBIDDEN',
      'AI_MODE=replay is legal only with VENDOR_MODE=rehearsal on a localhost edge (set AI_MODE=live)',
    );
  return config;
}
