/**
 * Module 6 — Commercial Controls & Immutable Audit Log (docs/08 Module 6): its sub-areas in tab order, each with the capabilities that open it
 * (the ops-api re-checks every request; this only decides what is offered). `built: false` is a designed slot whose server side does not exist
 * yet: it shows, disabled, with its note.
 */
export const M6_AREAS = [
  { id: 'refunds', label: 'Refund Approvals', opensWith: ['REFUND_LEDGER_READ'], built: true },
  {
    id: 'orders',
    label: 'Order Actions',
    opensWith: ['MANUAL_REFUND_REQUEST', 'SIBLING_CARD_OVERRIDE', 'ORDER_PII_REDACT'],
    built: true,
  },
  { id: 'promos', label: 'Promo Codes', opensWith: ['REFUND_LEDGER_READ'], built: false },
  { id: 'settlement', label: 'Settlement', opensWith: ['REFUND_LEDGER_READ'], built: false },
  { id: 'payouts', label: 'Payouts', opensWith: ['REFUND_LEDGER_READ'], built: false },
  { id: 'spend', label: 'Channel Spend', opensWith: ['REFUND_LEDGER_READ'], built: false },
  { id: 'pricing', label: 'Pricing', opensWith: ['PRICE_CATALOG_READ'], built: false },
  { id: 'campaigns', label: 'Campaigns', opensWith: ['PRICE_CATALOG_READ'], built: false },
  { id: 'audit', label: 'Audit Log', opensWith: ['AUDIT_LOG_READ'], built: false },
  { id: 'roles', label: 'Roles & Permissions', opensWith: ['ROLE_PERMISSIONS_READ'], built: false },
] as const;

export type M6Area = (typeof M6_AREAS)[number];
export type M6AreaId = M6Area['id'];

/** Why a designed slot is disabled, when it is shown before its server side exists. */
export const AREA_NOTE: Readonly<Partial<Record<M6AreaId, string>>> = {
  campaigns: 'Campaigns ship once the campaign back-end exists (not built yet).',
};

export const isAreaId = (s: string): s is M6AreaId => M6_AREAS.some((a) => a.id === s);

export const areaOpen = (a: M6Area, caps: ReadonlySet<string>): boolean =>
  a.opensWith.some((c) => caps.has(c));

/** The areas a role sees in the tab row: the ones it may open, plus the designed Campaigns slot (disabled) when it may read prices. */
export const visibleAreas = (caps: ReadonlySet<string>): readonly M6Area[] =>
  M6_AREAS.filter((a) => areaOpen(a, caps));

/** The first built area a role may open (where `/m6` lands). */
export const firstArea = (caps: ReadonlySet<string>): M6AreaId | null =>
  M6_AREAS.find((a) => a.built && areaOpen(a, caps))?.id ?? null;
