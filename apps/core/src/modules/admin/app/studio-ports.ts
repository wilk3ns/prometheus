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

export interface WikiNodeListRow {
  readonly layer: string;
  readonly nodeKey: string;
  readonly version: number;
  readonly actor: string;
  /** `verification_depth` of the node's latest revision (`QUARANTINED` when the latest revision is a quarantine). */
  readonly verificationDepth: string | null;
  readonly updatedAt: string;
}

export interface WikiNodeRevisionRow {
  readonly version: number;
  readonly actor: string;
  readonly reason: string;
  readonly quarantineReasonCode: string | null;
  readonly createdAt: string;
}

export interface WikiNodeDetail {
  readonly layer: string;
  readonly nodeKey: string;
  /** The version a human edit must quote as `expected_version`. */
  readonly version: number;
  readonly actor: string;
  readonly quarantineReasonCode: string | null;
  /** The node's fields: the latest revision's `after_json`, or (when that revision is a quarantine) the fields it quarantined (`before_json`). */
  readonly fields: unknown;
  /** The quarantine evidence of the latest revision, when it is one. */
  readonly quarantineEvidence: unknown;
  /** Field paths pinned `LOCKED_BY_HUMAN` by a human edit (derived from the human-edit receipts). */
  readonly lockedFieldPaths: readonly string[];
  /** The newest revisions, newest first. */
  readonly history: readonly WikiNodeRevisionRow[];
  readonly updatedAt: string;
}

export interface WikiNodeListQuery {
  readonly layer: string | undefined;
  readonly q: string | undefined;
  /** Rows to return PLUS ONE (the handler uses the extra row to say whether a next page exists). */
  readonly fetch: number;
  readonly after: { readonly layer: string; readonly nodeKey: string } | undefined;
}

export interface WikiStudioReadPort {
  /** The Wiki nodes by (layer, key): the latest revision of each. */
  nodes(tx: TxScope, query: WikiNodeListQuery): Promise<readonly WikiNodeListRow[]>;
  /** One node as the editor needs it, or `undefined` when no revision of it exists. */
  node(tx: TxScope, layer: string, nodeKey: string): Promise<WikiNodeDetail | undefined>;
  /** The nodes whose latest revision is a quarantine, newest first. */
  quarantines(tx: TxScope, limit: number): Promise<readonly QuarantineRow[]>;
  /** `PROPOSED` first, then the decided, newest first. */
  schemaProposals(tx: TxScope, limit: number): Promise<readonly SchemaProposalRow[]>;
}

export interface PortalHealthReadPort {
  portals(tx: TxScope): Promise<readonly PortalHealthRow[]>;
}
