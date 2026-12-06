import type { ConversationFacts } from '@prometheus/infra-ports';

/**
 * Pure parser of an ElevenLabs conversation body (`GET /v1/convai/conversations/{id}`), shared by the prod adapter
 * and the local fake so both apply the same trust rules to vendor output (T3 cycle-2 HIGH):
 *  - the correlation is read ONLY from the server-set `metadata.participant_name` (set by our token mint). The
 *    client-settable SDK `user_id` is never read, so a client can neither re-attribute nor hide its call;
 *  - an unknown audio state counts as PRESENT (fail closed for the NO_AUDIO verification);
 *  - numbers outside their domain are dropped (untrusted vendor output);
 *  - only a known terminal `status` marks the call finished (A3); anything else is still running.
 * [ASSUMPTION] field paths, to be confirmed live in T8 (UPSTREAM-1).
 */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function bodyPath(root: unknown, ...keys: string[]): unknown {
  let node = root;
  for (const k of keys) {
    if (!isRecord(node)) return undefined;
    node = node[k];
  }
  return node;
}

export const CONVERSATION_NOT_FOUND: ConversationFacts = {
  found: false,
  hasAudio: false,
  llmCostUsd: undefined,
  correlationId: undefined,
  durationSeconds: undefined,
  terminal: false,
};

/** [ASSUMPTION] vendor conversation statuses that mean the call is over (T8 live verification). */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['done', 'failed']);

export function parseConversationFacts(body: unknown): ConversationFacts {
  const hasAudio = bodyPath(body, 'has_audio');
  const llm = bodyPath(body, 'metadata', 'charging', 'llm_price');
  const duration = bodyPath(body, 'metadata', 'call_duration_secs');
  const correlation = bodyPath(body, 'metadata', 'participant_name');
  const status = bodyPath(body, 'status');
  return {
    found: true,
    hasAudio: typeof hasAudio === 'boolean' ? hasAudio : true,
    llmCostUsd: typeof llm === 'number' && Number.isFinite(llm) && llm >= 0 ? llm : undefined,
    correlationId: typeof correlation === 'string' && correlation !== '' ? correlation : undefined,
    durationSeconds:
      typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : undefined,
    // unknown or missing status: not terminal (A3 fail-safe: never settle a call that may still run)
    terminal: typeof status === 'string' && TERMINAL_STATUSES.has(status),
  };
}
