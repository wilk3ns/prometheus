import { Link } from '@tanstack/react-router';
import type { ComponentChildren } from 'preact';
import { useMe } from '../../caps';
import styles from '../../ui/ops.module.css';
import { Note } from '../../ui/states';
import { AREA_NOTE, areaOpen, M6_AREAS, type M6AreaId } from './areas';
import { Payouts, Promos, Settlement, Spend } from './Ledger';
import { AuditLog, Roles } from './Governance';
import { Orders } from './Orders';
import { Pricing } from './Pricing';
import { Refunds } from './Refunds';

/** The built sub-areas' screens. */
const SCREENS: Readonly<Partial<Record<M6AreaId, () => ComponentChildren>>> = {
  refunds: () => <Refunds />,
  orders: () => <Orders />,
  promos: () => <Promos />,
  settlement: () => <Settlement />,
  payouts: () => <Payouts />,
  spend: () => <Spend />,
  pricing: () => <Pricing />,
  audit: () => <AuditLog />,
  roles: () => <Roles />,
};

/**
 * Module 6 — Commercial Controls & Immutable Audit Log (docs/08 Module 6), designed in the mockup's language: the module head, the mockup's
 * inner tabs as the sub-area row (each a link, so a sub-area has its URL), and the sub-area's slabs. A tab shows only when the caller's role
 * may open it; a designed slot whose back-end does not exist yet (Campaigns) shows disabled with its note.
 */
export function Commercial({ area }: { readonly area: M6AreaId }) {
  const { caps } = useMe();
  const entry = M6_AREAS.find((a) => a.id === area);
  const tabs = M6_AREAS.filter((a) => areaOpen(a, caps) && (a.built || AREA_NOTE[a.id] !== undefined));
  const screen = entry !== undefined && entry.built && areaOpen(entry, caps) ? SCREENS[area] : undefined;
  return (
    <section
      class="module-view is-active"
      id="viewModule6"
      aria-label="Module 6: Commercial Controls and Audit Log"
    >
      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">
              MODULE 06 &middot; BILLING, PRICING &amp; IMMUTABLE AUDIT LOG
            </div>
            <h1 class="module-title">Commercial Controls</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono">EVERY CHANGE &middot; admin_audit_log</span>
          </div>
        </div>
        <nav class={`inner-tabs ${styles.tabs}`} aria-label="Commercial controls">
          {tabs.map((a) =>
            a.built ? (
              <Link
                key={a.id}
                to="/m6/$area"
                params={{ area: a.id }}
                className={`inner-tab${a.id === area ? ' is-active' : ''}`}
                aria-current={a.id === area ? 'page' : undefined}
              >
                {a.label}
              </Link>
            ) : (
              <button key={a.id} type="button" class="inner-tab" disabled title={AREA_NOTE[a.id]}>
                {a.label}
              </button>
            ),
          )}
        </nav>
        {screen === undefined ? (
          <Note testId="forbidden">
            {entry !== undefined && !entry.built
              ? (AREA_NOTE[entry.id] ?? 'This sub-area ships in a later part.')
              : 'This sub-area is not part of your role.'}
          </Note>
        ) : (
          screen()
        )}
      </div>
    </section>
  );
}
