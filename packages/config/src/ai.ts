import { isAbsolute } from 'node:path';
import { hostAllowed, parseHostPatterns } from '@prometheus/kernel';
import { z } from 'zod';
import { ConfigError } from './env.js';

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
