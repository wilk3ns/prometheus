/**
 * Module 6 — Commercial Controls & Immutable Audit Log (docs/08 Module 6): its sub-areas in tab order, each with the capabilities that open it
 * (the ops-api re-checks every request; this only decides what is offered).
 */
export const M6_AREAS = [
  { id: 'refunds', label: 'Refund Approvals', opensWith: ['REFUND_LEDGER_READ'] },
  {
    id: 'orders',
    label: 'Order Actions',
    opensWith: ['MANUAL_REFUND_REQUEST', 'SIBLING_CARD_OVERRIDE', 'ORDER_PII_REDACT'],
  },
  { id: 'promos', label: 'Promo Codes', opensWith: ['REFUND_LEDGER_READ'] },
  { id: 'settlement', label: 'Settlement', opensWith: ['REFUND_LEDGER_READ'] },
  { id: 'payouts', label: 'Payouts', opensWith: ['REFUND_LEDGER_READ'] },
  { id: 'spend', label: 'Channel Spend', opensWith: ['REFUND_LEDGER_READ'] },
  { id: 'pricing', label: 'Pricing', opensWith: ['PRICE_CATALOG_READ'] },
  { id: 'campaigns', label: 'Campaigns', opensWith: ['CAMPAIGN_READ'] },
  { id: 'audit', label: 'Audit Log', opensWith: ['AUDIT_LOG_READ'] },
  { id: 'roles', label: 'Roles & Permissions', opensWith: ['ROLE_PERMISSIONS_READ'] },
] as const;

export type M6Area = (typeof M6_AREAS)[number];
export type M6AreaId = M6Area['id'];

export const isAreaId = (s: string): s is M6AreaId => M6_AREAS.some((a) => a.id === s);

export const areaOpen = (a: M6Area, caps: ReadonlySet<string>): boolean =>
  a.opensWith.some((c) => caps.has(c));

/** The areas a role sees in the tab row: the ones it may open. */
export const visibleAreas = (caps: ReadonlySet<string>): readonly M6Area[] =>
  M6_AREAS.filter((a) => areaOpen(a, caps));

/** The first area a role may open (where `/m6` lands). */
export const firstArea = (caps: ReadonlySet<string>): M6AreaId | null =>
  M6_AREAS.find((a) => areaOpen(a, caps))?.id ?? null;
