import { apiPath, type ApiPath } from '@prometheus/api-client';
import { signal } from '@preact/signals';
import { infiniteQueryOptions, queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * Module 4 — Knowledge Wiki Studio reads and requests as the ops-api serves them (apps/core/src/modules/admin `http/routes-studio.ts`
 * WIKI_NODES_LIST / WIKI_NODE_GET / WIKI_QUARANTINES_LIST / WIKI_SCHEMA_PROPOSALS_LIST, `http/routes-control.ts` the request routes and the
 * crawler reads). Single-writer governance (docs/03, ADR-020): the back-office never writes the Wiki. Every change is a REQUEST carrying the
 * signed payload; the ops-api stores it (202 QUEUED) and the wiki-curator, the only writer, re-verifies the signature and decides. The UI
 * therefore says "queued", never "saved", and reads the curator's outcome back by request id.
 */

/** Copies of the contracts' closed lists (kept out of the bundle); `test/mc5.test.tsx` pins them equal. */
export const WIKI_LAYERS = [
  'COUNTRY',
  'CITY',
  'ORIGIN_EQUIVALENCY',
  'UNIVERSITY',
  'HOUSING',
  'PROGRAM_SPEC',
] as const;
export type WikiLayer = (typeof WIKI_LAYERS)[number];
export const DESTINATION_COUNTRIES = ['IT', 'DE', 'PL', 'HU', 'TR'] as const;
export const ORG_KINDS = [
  'UNIVERSITY',
  'MINISTRY_PORTAL',
  'RECOGNITION_BODY',
  'CITY_TRANSIT',
  'SCHOLARSHIP_BODY',
  'HOUSING',
] as const;
export const FETCH_MODES = ['HTTP_FIRST', 'JS_CATALOG'] as const;
export const LAYER_HINTS = [
  'COUNTRY',
  'CITY',
  'ORIGIN_EQUIVALENCY',
  'UNIVERSITY',
  'HOUSING',
  'PROGRAM',
] as const;
export const CRAWL_MODES = ['CRAWL_ONLY', 'BASELINE_EXTRACT', 'DEEP_VERIFY'] as const;

/** The shapes of the contracts (`admin-wiki-actions.ts`), so a doomed request is never signed. */
export const SEASON = /^[0-9]{4}-(FALL|SPRING)$/;
export const FIELD_PATH = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
export const HTTPS_URL = /^https:\/\/[^/@\s]+(\/\S*)?$/;
export const SEED_URL = /^https?:\/\/[^\s]+$/;
export const HOST = /^[a-z0-9.-]+$/;
export const TARGET_KEY = /^[a-z0-9-]+(:[A-Za-z0-9.-]+)+$/;
export const MAX_VALUE_BYTES = 16 * 1024;

export interface NodeRow {
  readonly layer: string;
  readonly node_key: string;
  readonly version: number;
  readonly actor: string;
  readonly verification_depth: string | null;
  readonly updated_at: string;
}

export interface NodeDetail {
  readonly layer: string;
  readonly node_key: string;
  readonly version: number;
  readonly actor: string;
  readonly quarantine_reason_code: string | null;
  readonly fields: unknown;
  readonly quarantine_evidence: unknown;
  readonly locked_field_paths: readonly string[];
  readonly history: readonly {
    readonly version: number;
    readonly actor: string;
    readonly reason: string;
    readonly quarantine_reason_code: string | null;
    readonly created_at: string;
  }[];
  readonly updated_at: string;
}

export interface QuarantineRow {
  readonly layer: string;
  readonly node_key: string;
  readonly version: number;
  readonly reason_code: string;
  readonly actor: string;
  readonly quarantined_at: string;
}

export interface SchemaProposal {
  readonly id: string;
  readonly layer: string;
  readonly field_path: string;
  readonly proposed_type: string;
  readonly proposed_enum: readonly string[] | null;
  readonly occurrences: number;
  readonly evidence_count: number;
  readonly status: string;
  readonly decided_at: string | null;
  readonly created_at: string;
}

export interface AllowlistHost {
  readonly host: string;
  readonly country_iso2: string;
  readonly org_kind: string;
  readonly allow_subdomains: boolean;
  readonly default_fetch_mode: string;
  readonly active: boolean;
  readonly notes: string | null;
  readonly updated_at: string;
}

export interface CrawlTarget {
  readonly target_key: string;
  readonly country_iso2: string;
  readonly layer_hint: string;
  readonly seed_urls: readonly string[];
  readonly max_depth: number;
  readonly max_pages: number;
  readonly active: boolean;
  readonly bound_layer: string | null;
  readonly bound_node_key: string | null;
  readonly season: string | null;
  readonly last_crawled_at: string | null;
  readonly updated_at: string;
  readonly latest_snapshot: {
    readonly fetched_at: string;
    readonly http_status: number | null;
    readonly error_code: string | null;
  } | null;
  readonly latest_run: {
    readonly status: string;
    readonly mode: string | null;
    readonly finished_at: string | null;
  } | null;
}

export interface CrawlRun {
  readonly id: string;
  readonly run_kind: string;
  readonly mode: string | null;
  readonly target_key: string | null;
  readonly country_iso2: string | null;
  readonly season: string | null;
  readonly status: string;
  readonly error_code: string | null;
  readonly counts: unknown;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly created_at: string;
}

/** What every Wiki request route answers (202): the request id the client minted and the curator's status of it. */
export interface RequestAnswer {
  readonly request_id: string;
  readonly status: string;
}

export interface RequestStatus {
  readonly request_id: string;
  /** `QUEUED` until the curator decides, then its outcome (APPLIED, NOOP_ALREADY, REJECTED_*). */
  readonly status: string;
  readonly detail_code: string | null;
}

export const M4_KEY = 'm4' as const;
export const NODE_PAGE = 50;

export type NodeFilter = { readonly layer: WikiLayer | 'ALL'; readonly q: string };

export function nodesPath(f: NodeFilter, cursor: string | null): ApiPath {
  const n = NODE_PAGE;
  const q = f.q.trim();
  if (f.layer === 'ALL') {
    if (q === '')
      return cursor === null
        ? apiPath`/api/v1/admin/wiki/nodes?limit=${n}`
        : apiPath`/api/v1/admin/wiki/nodes?limit=${n}&cursor=${cursor}`;
    return cursor === null
      ? apiPath`/api/v1/admin/wiki/nodes?limit=${n}&q=${q}`
      : apiPath`/api/v1/admin/wiki/nodes?limit=${n}&q=${q}&cursor=${cursor}`;
  }
  if (q === '')
    return cursor === null
      ? apiPath`/api/v1/admin/wiki/nodes?limit=${n}&layer=${f.layer}`
      : apiPath`/api/v1/admin/wiki/nodes?limit=${n}&layer=${f.layer}&cursor=${cursor}`;
  return cursor === null
    ? apiPath`/api/v1/admin/wiki/nodes?limit=${n}&layer=${f.layer}&q=${q}`
    : apiPath`/api/v1/admin/wiki/nodes?limit=${n}&layer=${f.layer}&q=${q}&cursor=${cursor}`;
}

export const nodesQuery = (f: NodeFilter) =>
  infiniteQueryOptions({
    queryKey: [M4_KEY, 'nodes', f] as const,
    queryFn: ({ signal: s, pageParam }) =>
      api.get<{ readonly nodes: readonly NodeRow[]; readonly next_cursor: string | null }>(
        nodesPath(f, pageParam),
        { signal: s },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });

export const nodeQuery = (layer: string, nodeKey: string) =>
  queryOptions({
    queryKey: [M4_KEY, 'node', layer, nodeKey] as const,
    queryFn: ({ signal: s }) =>
      api.get<NodeDetail>(apiPath`/api/v1/admin/wiki/nodes/${layer}/${nodeKey}`, { signal: s }),
  });

export const quarantinesQuery = queryOptions({
  queryKey: [M4_KEY, 'quarantines'] as const,
  queryFn: ({ signal: s }) =>
    api.get<{ readonly quarantines: readonly QuarantineRow[] }>(apiPath`/api/v1/admin/wiki/quarantines`, {
      signal: s,
    }),
});

export const proposalsQuery = queryOptions({
  queryKey: [M4_KEY, 'proposals'] as const,
  queryFn: ({ signal: s }) =>
    api.get<{ readonly proposals: readonly SchemaProposal[] }>(apiPath`/api/v1/admin/wiki/schema-proposals`, {
      signal: s,
    }),
});

export const allowlistQuery = queryOptions({
  queryKey: [M4_KEY, 'allowlist'] as const,
  queryFn: ({ signal: s }) =>
    api.get<{ readonly hosts: readonly AllowlistHost[] }>(apiPath`/api/v1/admin/wiki/allowlist`, {
      signal: s,
    }),
});

export const targetsQuery = queryOptions({
  queryKey: [M4_KEY, 'targets'] as const,
  queryFn: ({ signal: s }) =>
    api.get<{ readonly targets: readonly CrawlTarget[] }>(apiPath`/api/v1/admin/wiki/crawl-targets`, {
      signal: s,
    }),
});

export const runsQuery = queryOptions({
  queryKey: [M4_KEY, 'runs'] as const,
  queryFn: ({ signal: s }) =>
    api.get<{ readonly runs: readonly CrawlRun[] }>(apiPath`/api/v1/admin/wiki/crawl-runs`, { signal: s }),
});

export function requestStatus(requestId: string): Promise<RequestStatus> {
  return api.get<RequestStatus>(apiPath`/api/v1/admin/wiki/requests/${requestId}`);
}

/**
 * The requests this operator filed in this session (memory only, gone at sign-out: `resetM4`), so the curator's decision can be read back
 * by id. The ops-api has no list of requests (CONTRACT_GAP): a request filed in another session is found by its id in the audit log.
 */
export interface FiledRequest {
  readonly request_id: string;
  readonly kind: string;
  readonly subject: string;
  readonly filed_at: string;
  readonly status: string;
  readonly detail_code: string | null;
}
export const filedRequests = signal<readonly FiledRequest[]>([]);

export function fileRequest(r: RequestAnswer, kind: string, subject: string): void {
  filedRequests.value = [
    {
      request_id: r.request_id,
      kind,
      subject,
      filed_at: new Date().toISOString(),
      status: r.status,
      detail_code: null,
    },
    ...filedRequests.value.filter((x) => x.request_id !== r.request_id),
  ];
}

export function updateRequest(s: RequestStatus): void {
  filedRequests.value = filedRequests.value.map((x) =>
    x.request_id === s.request_id ? { ...x, status: s.status, detail_code: s.detail_code } : x,
  );
}

/**
 * R7 H-3: a Wiki request's `request_id` belongs to the DRAFTED request (its content), not to one opening of its dialog: a close and reopen
 * after a lost answer signs the same id again (the curator inbox answers the existing request). A new id only once the server acknowledged
 * the request or when the content differs. Memory only.
 */
const draftIds = new Map<string, string>();
export function draftRequestId(contentKey: string, fresh: string): string {
  const known = draftIds.get(contentKey);
  if (known !== undefined) return known;
  draftIds.set(contentKey, fresh);
  return fresh;
}
export function settleDraft(contentKey: string): void {
  draftIds.delete(contentKey);
}

export function resetM4(): void {
  filedRequests.value = [];
  draftIds.clear();
}

/** A typed JSON value for a field (the edit's `value`): parsed, at most 16 KB serialised, or the reason it is not one. */
export function parseFieldValue(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  if (text.trim() === '')
    return {
      ok: false,
      error: 'Type the new value as JSON (a string in quotes, a number, true/false, an object).',
    };
  try {
    const value: unknown = JSON.parse(text);
    // R7 N-2: the limit is in BYTES of the serialised value (a Cyrillic letter is two)
    if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_VALUE_BYTES)
      return { ok: false, error: 'The value is at most 16 KB.' };
    if (JSON.stringify(value).includes('\\u0000'))
      return { ok: false, error: 'The value cannot contain U+0000.' };
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'This is not valid JSON (a string needs double quotes).' };
  }
}

/** The contract's `Reason` (3..500, no U+0000). */
export function wikiReasonError(text: string): string | null {
  const t = text.trim();
  if (t.length < 3) return 'Please enter at least 3 characters of reason.';
  if (t.length > 500) return 'A reason is at most 500 characters.';
  if (t.includes('\u0000')) return 'A reason cannot contain U+0000.';
  return null;
}

/** The value at a dotted path of a node's fields (to show what an edit replaces), or `undefined`. */
export function valueAt(fields: unknown, path: string): unknown {
  let cur: unknown = fields;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
