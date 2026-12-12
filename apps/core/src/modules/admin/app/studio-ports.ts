import type { TxScope } from '@prometheus/db';

/**
 * The read ports of the Wiki Studio lists and the portal health board (ENG-T6 section 6 M4/M5). Reads only, on the ops-api pool (`ops_api` holds SELECT on the
 * Wiki tables since 0021 and on `apps.application` through `app_core`). None of it holds a student's name, address or document: a quarantine is a node, a schema
 * proposal is a field of the Wiki, a portal row is a count.
 */
export interface QuarantineRow {
  readonly layer: string;
  readonly nodeKey: string;
  readonly version: number;
  readonly reasonCode: string;
  readonly actor: string;
  readonly quarantinedAt: string;
}

export interface SchemaProposalRow {
  readonly id: string;
  readonly layer: string;
  readonly fieldPath: string;
  readonly proposedType: string;
  readonly proposedEnum: readonly string[] | null;
  readonly occurrences: number;
  readonly evidenceCount: number;
  readonly status: string;
  readonly decidedAt: string | null;
  readonly createdAt: string;
}

export interface PortalHealthRow {
  readonly portalType: string;
  readonly universities: number;
  /** Applications the portal is working on now: collecting documents, ready to submit, submitted. */
  readonly activeApplications: number;
  readonly readyToSubmit: number;
  readonly submitted: number;
  /** Open P0 / P1 tickets that name this portal's applications (counts only). */
  readonly openTickets: number;
}

export interface WikiStudioReadPort {
  /** The nodes whose latest revision is a quarantine, newest first. */
  quarantines(tx: TxScope, limit: number): Promise<readonly QuarantineRow[]>;
  /** `PROPOSED` first, then the decided, newest first. */
  schemaProposals(tx: TxScope, limit: number): Promise<readonly SchemaProposalRow[]>;
}

export interface PortalHealthReadPort {
  portals(tx: TxScope): Promise<readonly PortalHealthRow[]>;
}
