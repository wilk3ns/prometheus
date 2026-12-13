import { ApiError, WIKI_LAYERS } from '@prometheus/contracts';
import { z } from 'zod';
import type { PortalHealthReadPort, WikiStudioReadPort } from '../app/studio-ports.js';
import type { AdminHandlerPart } from './handler-kit.js';

export interface StudioHandlerDeps {
  readonly studio: WikiStudioReadPort;
  readonly portals: PortalHealthReadPort;
}

type StudioId =
  | 'WIKI_QUARANTINES_LIST'
  | 'WIKI_SCHEMA_PROPOSALS_LIST'
  | 'WIKI_NODES_LIST'
  | 'WIKI_NODE_GET'
  | 'PORTALS_HEALTH';

export const STUDIO_MAX_PAGE = 200;
const NODES_DEFAULT_PAGE = 50;
const NodesQuery = z.strictObject({
  layer: z.enum(WIKI_LAYERS).optional(),
  q: z.string().trim().min(2).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(STUDIO_MAX_PAGE).default(NODES_DEFAULT_PAGE),
  cursor: z.string().min(10).max(512).optional(),
});

/** Keyset cursor of the node list: `base64url(JSON{l: layer, k: node key})`; a forged one is a 400. */
function decodeNodeCursor(cursor: string): { readonly layer: string; readonly nodeKey: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      k?: unknown;
    };
    if (typeof parsed.l !== 'string' || typeof parsed.k !== 'string') throw new Error('shape');
    return { layer: parsed.l, nodeKey: parsed.k };
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'cursor is invalid');
  }
}

const PageQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(STUDIO_MAX_PAGE).default(100) });

/** M4/M5 reads (ENG-T6 section 6): the Wiki Studio's two lists and the portal health board. No audit row (nothing of a student is read). */
export function studioHandlers(d: StudioHandlerDeps): AdminHandlerPart<StudioId> {
  const page = (query: Readonly<Record<string, string>>): number => {
    const parsed = PageQuery.safeParse(query);
    if (!parsed.success) throw new ApiError('VALIDATION_FAILED');
    return parsed.data.limit;
  };
  return {
    WIKI_QUARANTINES_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: {
          quarantines: (await d.studio.quarantines(tx.scope, page(ctx.query))).map((q) => ({
            layer: q.layer,
            node_key: q.nodeKey,
            version: q.version,
            reason_code: q.reasonCode,
            actor: q.actor,
            quarantined_at: q.quarantinedAt,
          })),
        },
      }),
    },
    WIKI_SCHEMA_PROPOSALS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: {
          proposals: (await d.studio.schemaProposals(tx.scope, page(ctx.query))).map((p) => ({
            id: p.id,
            layer: p.layer,
            field_path: p.fieldPath,
            proposed_type: p.proposedType,
            proposed_enum: p.proposedEnum,
            occurrences: p.occurrences,
            evidence_count: p.evidenceCount,
            status: p.status,
            decided_at: p.decidedAt,
            created_at: p.createdAt,
          })),
        },
      }),
    },
    WIKI_NODES_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const parsed = NodesQuery.safeParse(ctx.query);
        if (!parsed.success) throw new ApiError('VALIDATION_FAILED');
        const q = parsed.data;
        const fetched = await d.studio.nodes(tx.scope, {
          layer: q.layer,
          q: q.q,
          fetch: q.limit + 1,
          after: q.cursor === undefined ? undefined : decodeNodeCursor(q.cursor),
        });
        const page = fetched.slice(0, q.limit);
        const last = page.at(-1);
        return {
          result: {
            nodes: page.map((n) => ({
              layer: n.layer,
              node_key: n.nodeKey,
              version: n.version,
              actor: n.actor,
              verification_depth: n.verificationDepth,
              updated_at: n.updatedAt,
            })),
            next_cursor:
              fetched.length > q.limit && last !== undefined
                ? Buffer.from(JSON.stringify({ l: last.layer, k: last.nodeKey })).toString('base64url')
                : null,
          },
        };
      },
    },
    WIKI_NODE_GET: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const layer = z.enum(WIKI_LAYERS).safeParse(ctx.pathParams['layer']);
        const nodeKey = ctx.pathParams['nodeKey'] ?? '';
        if (!layer.success || nodeKey.length === 0 || nodeKey.length > 200) throw new ApiError('NOT_FOUND');
        const node = await d.studio.node(tx.scope, layer.data, nodeKey);
        if (node === undefined) throw new ApiError('NOT_FOUND');
        return {
          result: {
            layer: node.layer,
            node_key: node.nodeKey,
            version: node.version,
            actor: node.actor,
            quarantine_reason_code: node.quarantineReasonCode,
            fields: node.fields,
            quarantine_evidence: node.quarantineEvidence,
            locked_field_paths: node.lockedFieldPaths,
            history: node.history.map((h) => ({
              version: h.version,
              actor: h.actor,
              reason: h.reason,
              quarantine_reason_code: h.quarantineReasonCode,
              created_at: h.createdAt,
            })),
            updated_at: node.updatedAt,
          },
        };
      },
    },
    PORTALS_HEALTH: {
      kind: 'READ',
      query: async (tx) => ({
        result: {
          portals: (await d.portals.portals(tx.scope)).map((p) => ({
            portal_type: p.portalType,
            universities: p.universities,
            active_applications: p.activeApplications,
            ready_to_submit: p.readyToSubmit,
            submitted: p.submitted,
            open_tickets: p.openTickets,
          })),
        },
      }),
    },
  };
}
