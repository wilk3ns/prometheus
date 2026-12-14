/**
 * The eight docs/08 modules (section 3) in the rail's order, each with the capabilities that open it. A module shows in the rail when the
 * caller's live capability set (`GET /me`) holds ANY of them; the ops-api stays the authority (every read re-checks the live
 * `ops.role_permission` row and answers 403), so this only decides what is worth offering. Capability names are the route capabilities of
 * `apps/core/src/modules/admin/domain/capabilities.ts` (ROUTE_CAPABILITIES).
 */
export type ModuleId = 'm1' | 'm2' | 'm3' | 'm4' | 'm5' | 'm6' | 'm7' | 'm8';

export interface ModuleEntry {
  readonly id: ModuleId;
  readonly num: string;
  /** The rail label (the mockup's words). */
  readonly label: string;
  readonly group: 'operations' | 'intelligence';
  readonly opensWith: readonly string[];
  /** Built in this web app (a rail item of a module not built yet is the mockup's context item, `rail-item--stub`). */
  readonly built: boolean;
}

export const MODULES: readonly ModuleEntry[] = [
  {
    id: 'm1',
    num: '01',
    label: 'Command Center',
    group: 'operations',
    opensWith: ['INBOX_READ'],
    built: false,
  },
  {
    id: 'm2',
    num: '02',
    label: 'AI Telemetry & Burn',
    group: 'operations',
    opensWith: ['TELEMETRY_READ'],
    built: false,
  },
  {
    id: 'm3',
    num: '03',
    label: 'Student 360°',
    group: 'operations',
    opensWith: ['APPLICANT_360_READ'],
    built: false,
  },
  {
    id: 'm4',
    num: '04',
    label: 'Wiki Studio',
    group: 'operations',
    opensWith: ['WIKI_STUDIO_READ', 'WIKI_CRAWLER_READ'],
    built: false,
  },
  {
    id: 'm5',
    num: '05',
    label: 'Portal Adapters',
    group: 'operations',
    opensWith: ['PORTALS_HEALTH_READ'],
    built: false,
  },
  {
    id: 'm6',
    num: '06',
    label: 'Billing & Audit',
    group: 'operations',
    opensWith: ['REFUND_LEDGER_READ', 'PRICE_CATALOG_READ', 'AUDIT_LOG_READ', 'ROLE_PERMISSIONS_READ'],
    built: false,
  },
  {
    id: 'm7',
    num: '07',
    label: 'Experience Looking Glass',
    group: 'intelligence',
    opensWith: ['LG_AGGREGATE_READ'],
    built: true,
  },
  {
    id: 'm8',
    num: '08',
    label: 'Attention Observatory',
    group: 'intelligence',
    opensWith: ['OBS_CORE_READ'],
    built: true,
  },
];

export const canOpen = (entry: ModuleEntry, capabilities: ReadonlySet<string>): boolean =>
  entry.opensWith.some((c) => capabilities.has(c));

/** The rail of one caller: only the modules its role may open. */
export const visibleModules = (capabilities: ReadonlySet<string>): readonly ModuleEntry[] =>
  MODULES.filter((m) => canOpen(m, capabilities));

/** Where `/` lands: the first BUILT module the caller may open (docs/08 makes M1 home once it is built), else nowhere. */
export function landingModule(capabilities: ReadonlySet<string>): ModuleId | null {
  return MODULES.find((m) => m.built && canOpen(m, capabilities))?.id ?? null;
}

export const moduleById = (id: ModuleId): ModuleEntry => {
  const entry = MODULES.find((m) => m.id === id);
  if (entry === undefined) throw new Error(`unknown module ${id}`);
  return entry;
};
