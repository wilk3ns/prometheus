import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import type { PortalHealthReadPort, WikiStudioReadPort } from '../app/studio-ports.js';
import type { AdminHandlerPart } from './handler-kit.js';

export interface StudioHandlerDeps {
  readonly studio: WikiStudioReadPort;
  readonly portals: PortalHealthReadPort;
}

type StudioId = 'WIKI_QUARANTINES_LIST' | 'WIKI_SCHEMA_PROPOSALS_LIST' | 'PORTALS_HEALTH';

export const STUDIO_MAX_PAGE = 200;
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
