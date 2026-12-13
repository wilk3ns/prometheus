import { copyString, renderCopyString } from '@prometheus/copy/strings';
import type { OrderTotals } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import type { PayOrder } from './api';
import { PAY_UI } from './copy';
import { eur } from './format';
import styles from './pay.module.css';

/**
 * ux/01 §2.2 Blocks 2-4: the personalised order card with the radical fee-separation ledger, the AZ VAT block and the reassurance rows.
 * Every amount is the server's (`/pay/resolve` lines and totals); a discount or credit row is shown only when the server states one.
 * Only the student's name identifies the order (SEC-02: no DOB, phone, email or passport on this page).
 */
export function OrderSummary({ order, locale }: { readonly order: PayOrder; readonly locale: UiLocale }) {
  const ui = PAY_UI[locale];
  const t = order.totals;
  const deductions: readonly (readonly [string, keyof OrderTotals])[] = [
    [ui.bundleDiscount, 'tier1_discount_eur_cents'],
    [ui.promoDiscount, 'promo_discount_eur_cents'],
    [ui.swapCredit, 'swap_credit_used_eur_cents'],
    [ui.promoCredit, 'promo_credit_used_eur_cents'],
  ];
  return (
    <>
      <section class={styles['card']} aria-labelledby="pay-order-title">
        <p class={styles['kicker']}>{order.order_ref}</p>
        <h1 id="pay-order-title" class={styles['title']}>
          {renderCopyString(
            locale,
            'parent.pay.title',
            { student_full_name: order.student_full_name },
            { escape: 'none' },
          )}
        </h1>
        <p class={styles['lead']}>{copyString(locale, 'parent.pay.subtitle')}</p>

        <h2 class={styles['subheading']}>{ui.linesHeading}</h2>
        <ul class={styles['lines']} role="list">
          {order.lines.map((line) => (
            <li key={`${line.program_id}/${line.admission_season}`} class={styles['line']}>
              <div class={styles['lineText']}>
                <span class={styles['program']}>{line.program_id}</span>
                <span class={styles['lineMeta']}>
                  {line.admission_season}
                  {line.pricing_tier !== null && ` · ${ui.tier} ${line.pricing_tier}`}
                </span>
              </div>
              <span class={styles['money']}>{eur(line.unit_price_eur_cents)}</span>
            </li>
          ))}
        </ul>

        <div class={styles['ledger']}>
          <dl class={styles['ledgerRows']}>
            <div class={styles['ledgerRow']}>
              <dt>{ui.subtotal}</dt>
              <dd class={styles['money']}>{eur(t.list_subtotal_eur_cents)}</dd>
            </div>
            {deductions
              .filter(([, key]) => (t[key] as number) !== 0)
              .map(([label, key]) => (
                <div key={key} class={styles['ledgerRow']}>
                  <dt>{label}</dt>
                  <dd class={styles['money']}>{eur(-Math.abs(t[key] as number))}</dd>
                </div>
              ))}
          </dl>
          <div class={styles['now']}>
            <span class={styles['nowLabel']}>{ui.paidNow}</span>
            <span class={styles['nowValue']}>
              <span class={styles['nowEur']}>{eur(t.gross_eur_cents)}</span>
              <span class={styles['nowAzn']}>≈ {String(t.approx_azn)} AZN*</span>
            </span>
          </div>
          {t.vat_eur_cents !== 0 && (
            <p class={styles['ledgerNote']}>
              {ui.vatIncluded}: <span class={styles['money']}>{eur(t.vat_eur_cents)}</span>
            </p>
          )}
          <p class={styles['ledgerNote']}>* {ui.aznNote}</p>
          <div class={styles['later']}>
            <span>{ui.paidLater}</span>
            <span class={styles['laterValue']}>{ui.paidLaterValue}</span>
          </div>
        </div>
      </section>

      <VatBlock state={order.vat_block_state} locale={locale} />

      {/* studio text on a pre-contract surface: release-pending until legal issues COPY-U1 keys for it (R3a MED-5, copy.ts) */}
      <section class={styles['card']} aria-labelledby="pay-reassurance" data-legal-pending="reassurance">
        <h2 id="pay-reassurance" class={styles['subheading']}>
          {ui.reassuranceHeading}
        </h2>
        <div class={styles['accordion']}>
          {ui.reassurance.map((row) => (
            <details key={row.title} class={styles['row']}>
              <summary class={styles['summary']}>{row.title}</summary>
              <p class={styles['rowBody']}>{row.body}</p>
            </details>
          ))}
        </div>
      </section>
    </>
  );
}

/**
 * FIN-UX-01 (ux/01 §2.2 Block 3): the server decides the state (`vat_block_state`); the text is COPY-U1 verbatim. `VAT_INCLUDED` (a
 * non-AZ order with VAT) has no COPY-U1 string, so nothing is shown for it (UPSTREAM flag): the page never writes a VAT notice itself.
 */
function VatBlock({
  state,
  locale,
}: {
  readonly state: PayOrder['vat_block_state'];
  readonly locale: UiLocale;
}) {
  if (state === 'BETA_BANK_WITHHOLDING_NOTICE')
    return (
      <section class={`${styles['vat']} ${styles['vatBeta']}`} aria-labelledby="pay-vat">
        <p id="pay-vat" class={styles['vatText']}>
          {copyString(locale, 'checkout.vat.beta_notice')}
        </p>
      </section>
    );
  if (state === 'VAT_18_INCLUDED_BADGE')
    return (
      <section class={`${styles['vat']} ${styles['vatIncluded']}`} aria-labelledby="pay-vat">
        <p id="pay-vat" class={styles['vatText']}>
          <span aria-hidden="true">✓ </span>
          {copyString(locale, 'checkout.vat.inclusive_badge')}
        </p>
      </section>
    );
  return null;
}
