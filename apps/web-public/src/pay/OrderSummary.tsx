import { copyString, renderCopyString } from '@prometheus/copy/strings';
import type { OrderTotals } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { useState } from 'preact/hooks';
import { PAY_TEXT } from '../mockup/pay-founder-copy';
import type { PayOrder } from './api';
import { PAY_UI } from './copy';
import { eur, eurWhole } from './format';

/**
 * BLOCKS 2-4 of vault mockup/pay.html + pay.js @ 48798e0, ported 1:1: the personalised order card (kicker, heading, privacy note, the
 * itemised universities with their official-source pill and fee, the radical fee-separation ledger), the AZ_VAT_REGIME card and the
 * 4-point reassurance accordion (first row open, `+`/`−` chevrons). DATA instead of the mockup's sample CATALOG: every name, link and
 * amount is the server's `/pay/resolve` answer (ADR-S-T7-04, integer cents, no client maths); a discount or credit row appears only when
 * the server states one. TEXT: COPY-U1 for the regulated slots (title, subtitle, VAT notices); the mockup's own text elsewhere
 * (mockup/pay-copy.ts); the reassurance rows stay the reviewer-approved, legal-pending studio text (R3a MED-5: the mockup's rows promise
 * a 100% card refund for Scenario A/D, which conflicts with the FO-T6-1 ruling routed to legal). Only the student's name identifies the
 * order (SEC-02).
 */
export function OrderSummary({ order, locale }: { readonly order: PayOrder; readonly locale: UiLocale }) {
  const m = PAY_TEXT[locale];
  const ui = PAY_UI[locale];
  const t = order.totals;
  const deductions: readonly (readonly [string, keyof OrderTotals])[] = [
    [m.discount, 'tier1_discount_eur_cents'],
    [ui.promoDiscount, 'promo_discount_eur_cents'],
    [ui.swapCredit, 'swap_credit_used_eur_cents'],
    [ui.promoCredit, 'promo_credit_used_eur_cents'],
  ];
  // the mockup's kicker is the payment host and the intake season (sample `PAY.PROMETHEUS.APP · 2027-FALL`): here the real host and seasons
  const seasons = [...new Set(order.lines.map((line) => line.admission_season))].join(' · ');
  const kicker = `${location.hostname.toUpperCase()} · ${seasons}`;
  return (
    <>
      <section class="surface-card order-card" aria-labelledby="orderHeading">
        <p class="kicker-mono" id="orderKicker">
          {kicker}
        </p>
        <h1 class="order-heading" id="orderHeading">
          {renderCopyString(
            locale,
            'parent.pay.title',
            { student_full_name: order.student_full_name },
            { escape: 'none' },
          )}
        </h1>
        <p class="order-privacy-note" id="orderPrivacyNote">
          {copyString(locale, 'parent.pay.subtitle')}
        </p>

        <ul class="order-uni-list" id="orderUniList">
          {order.lines.map((line) => (
            <li key={`${line.program_id}/${line.admission_season}`} class="order-uni-row">
              <div>
                <div class="order-uni-name">{line.university_name || line.program_name}</div>
                {line.university_name !== '' && line.program_name !== '' && (
                  <div class="order-uni-sub">{line.program_name}</div>
                )}
                {line.source_url !== null && (
                  <a
                    class="official-pill-link"
                    href={line.source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {`${m.officialSource} (${new URL(line.source_url).hostname}) ↗`}
                    <span class="visually-hidden"> {ui.newTab}</span>
                  </a>
                )}
              </div>
              <span class="order-uni-fee">{eurWhole(line.unit_price_eur_cents)}</span>
            </li>
          ))}
        </ul>

        <div class="ledger-stone" id="payFeeLedger">
          <div class="ledger-row">
            <span>{`${m.subtotal} (${String(order.lines.length)})`}</span>
            <span class="mono-num">{eur(t.list_subtotal_eur_cents)}</span>
          </div>
          {deductions
            .filter(([, key]) => (t[key] as number) !== 0)
            .map(([label, key]) => (
              <div key={key} class="ledger-row">
                <span>{label}</span>
                <strong class="mono-num">{eur(-Math.abs(t[key] as number))}</strong>
              </div>
            ))}
          <div class="ledger-sep" />
          <div class="ledger-now-row">
            <span class="ledger-now-label">{m.paidNowLabel}</span>
            <div class="ledger-now-val">
              <span class="ledger-now-eur">{eur(t.gross_eur_cents)}</span>
              <span class="ledger-now-azn">≈ {String(t.approx_azn)} AZN*</span>
            </div>
          </div>
          <div class="ledger-later-row">
            <span>{m.paidLaterLabel}</span>
            <strong class="mono-num">{m.paidLaterVal}</strong>
          </div>
          <p class="ledger-anchor">{m.agencyAnchor}</p>
          {/* PORT: the mockup's `AZN*` has no footnote; the server's VAT share and the asterisk's meaning are stated here */}
          {t.vat_eur_cents !== 0 && (
            <p class="ledger-anchor">
              {ui.vatIncluded}: <span class="mono-num">{eur(t.vat_eur_cents)}</span>
            </p>
          )}
          <p class="ledger-anchor">* {ui.aznNote}</p>
        </div>
      </section>

      <VatCard state={order.vat_block_state} locale={locale} />

      <Reassurance locale={locale} />
    </>
  );
}

/**
 * BLOCK 3, FIN-UX-01: the server decides the state (`vat_block_state`), the text is COPY-U1 verbatim (one string per state; the mockup's
 * second line has no COPY-U1 key, UPSTREAM). The mockup's "Switch VAT mode (QA)" button is sample UI and is not built. `VAT_INCLUDED`
 * (a non-AZ order with VAT) has no COPY-U1 string, so no card is shown for it: the page never writes a VAT notice itself.
 */
function VatCard({
  state,
  locale,
}: {
  readonly state: PayOrder['vat_block_state'];
  readonly locale: UiLocale;
}) {
  if (state !== 'BETA_BANK_WITHHOLDING_NOTICE' && state !== 'VAT_18_INCLUDED_BADGE') return null;
  const included = state === 'VAT_18_INCLUDED_BADGE';
  return (
    <section
      class={`vat-card ${included ? 'is-emerald' : 'is-amber'}`}
      id="payVatCard"
      aria-label="Azerbaijan VAT notice"
    >
      <div class="vat-top-row">
        <span class="vat-title">
          <span aria-hidden="true">{included ? '✓ ' : '! '}</span>
          {copyString(locale, included ? 'checkout.vat.inclusive_badge' : 'checkout.vat.beta_notice')}
        </span>
      </div>
    </section>
  );
}

/** BLOCK 4: the mockup's accordion behaviour (one row open at a time, the first open on arrival; a second tap closes it). */
function Reassurance({ locale }: { readonly locale: UiLocale }) {
  const ui = PAY_UI[locale];
  const [open, setOpen] = useState(0);
  return (
    // studio text on a pre-contract surface: release-pending until legal issues COPY-U1 keys for it (R3a MED-5, copy.ts)
    <section
      class="surface-card accordion-card"
      aria-label="Institutional guarantees"
      data-legal-pending="reassurance"
    >
      <h2 class="block-heading" id="reassuranceTitle">
        {ui.reassuranceHeading}
      </h2>
      <div class="accordion-list" id="reassuranceAccordion">
        {ui.reassurance.map((item, idx) => (
          <div key={item.title} class="acc-item">
            <button
              type="button"
              class="acc-trigger"
              aria-expanded={open === idx}
              aria-controls={`payAccBody${String(idx)}`}
              onClick={() => setOpen(open === idx ? -1 : idx)}
            >
              <span>{item.title}</span>
              <span class="acc-chevron" aria-hidden="true">
                {open === idx ? '−' : '+'}
              </span>
            </button>
            <div class="acc-body" id={`payAccBody${String(idx)}`} hidden={open !== idx}>
              {item.body}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
