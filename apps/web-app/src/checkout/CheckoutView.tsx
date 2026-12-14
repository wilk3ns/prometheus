import { ApiProblemError, failureView, priceChangeOf } from '@prometheus/api-client';
import { renderCopyString, type CopyKey } from '@prometheus/copy/strings';
import type { Guardian } from '@prometheus/contracts';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from '@prometheus/ui-tokens/payment-ui';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'preact/hooks';
import { paymentUi } from '../adapters/payment';
import { ageOn } from '../age';
import { SITE_ORIGIN } from '../config';
import { profileQuery } from '../data';
import { m } from '../i18n';
import { locale } from '../locale';
import { MATCHES_KEY, listMatches, setShortlisted, type MatchList, type MatchRow } from '../matches/api';
import { MATCHES_COPY } from '../matches/copy';
import { eur } from '../matches/format';
import { NO_ACTIVE } from '../portal/link';
import { failureText, regulated } from '../regulated';
import { session } from '../session/app-session';
import { trackCheckoutStarted } from '../telemetry';
import { showToast } from '../toast';
import {
  createOrder,
  createParentLink,
  quoteFor,
  readOrder,
  readReferrals,
  regenerateLink,
  type CartQuote,
  type OrderRead,
  type ParentLink,
} from './api';
import { attestationsFor, ConsentRow } from './ConsentRow';
import { CHECKOUT_COPY } from './copy';
import { DeclineModal } from './DeclineModal';

/**
 * Stage 3 Shortlist & Pay (`/checkout`), a PORT of vault mockup/dashboard.html `#viewCheckout` + its dashboard.js `renderCheckout`,
 * `attemptCheckoutPayment`, payer switch, parent-link copy and paid receipt (founder directive 2026-12-14: the mockup's markup, ids and
 * classes; mockup/dashboard.css already carries every rule). Over the approved logic:
 *  - the cart is the server's shortlist (`GET /matches` `is_shortlisted`); remove = `POST /matches/:id/shortlist` (with the mockup's
 *    Undo toast); every figure is a field of `POST /cart/quote` (lines, campaign/bundle discount, promo, credits, gross, VAT block state,
 *    approx AZN), never client arithmetic; a refusal (MIN_CART, deadline buffer, ...) is the server's own text;
 *  - Pay Myself: un-prechecked COPY-U1 confirmations bound by hash (`POST /orders` attestations), the <18 guardian card when the profile
 *    says minor (or the server answers GUARDIAN_REQUIRED), the shared `PaymentUiPort` (ADR-S-T7-21), the outcome union, the AZ decline
 *    modal, `checkout_started` once; then the order is read (`GET /orders/:id`) until the server says PAID — the paid panel is the
 *    server's answer, never the card form's;
 *  - Parent pays: `POST /orders/parent-link` mints the 24 h link (once per quote), copy / Web Share / Telegram share, the TTL from the
 *    server's `expires_at`, a replacement link (`POST /orders/:id/share-link/regenerate`), and the order is read until the parent pays;
 *  - 409 PRICE_CHANGED / QUOTE_EXPIRED: a fresh quote, its figures shown, every confirmation asked again (rows keyed by language + quote).
 * PORT changes (each named where it happens): real data; the mockup's sample Apple/Google Pay buttons, divider and "Simulate AZ bank
 * decline (QA)" link are not built (wallets live inside the Payment Element; the drawer opens on a real decline); the VAT block shows the
 * COPY-U1 string of the server's state (no QA switch); WhatsApp lines are Telegram-only studio text; no-mockup states in its language.
 */

type Payer = 'self' | 'parent';
type Phase = 'idle' | 'working' | 'confirming';
type Notice = 'changed' | 'failed' | 'refused' | 'unconfirmed';

const WAIVERS = ['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const;
const GUARDIAN: CopyKey = 'checkout.guardian.checkbox';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The order read after a payment / while a parent link is open: quick at first, then every 30 s (the webhook settles it). */
const WATCH_MS: readonly number[] = [2000, 3000, 5000, 8000, 13_000, 20_000];
const watchDelay = (reads: number): number => WATCH_MS[reads] ?? 30_000;
const SETTLED: ReadonlySet<string> = new Set([
  'PAID',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
]);

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';

/** The mockup's `formatTtl`. */
export function formatTtl(seconds: number): string {
  const s = Math.max(0, seconds);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `⏱ ${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** The bundle-pill / discount-row label of the server's offer kind (a label per kind, never a computed percentage). */
export function offerPct(kind: CartQuote['tier1_kind']): 10 | 15 | null {
  return kind === 'BUNDLE_10' ? 10 : kind === 'BUNDLE_15' ? 15 : null;
}

/** Order reads for one order id, while it is open (`enabled`). */
function useOrderWatch(orderId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [owner(), 'order', orderId],
    enabled: orderId !== null && enabled,
    queryFn: ({ signal }) => readOrder(orderId ?? '', signal),
    retry: false,
    refetchInterval: (query) =>
      query.state.data !== undefined && SETTLED.has(query.state.data.status)
        ? false
        : watchDelay(query.state.dataUpdateCount),
    refetchIntervalInBackground: false,
  });
}

export function CheckoutView() {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const queryClient = useQueryClient();
  const [payer, setPayer] = useState<Payer>('self');
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [paid, setPaid] = useState<{ readonly orderId: string; readonly by: Payer } | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  const matches = useQuery({ queryKey: MATCHES_KEY, queryFn: listMatches, retry: false });
  const profile = useQuery(profileQuery());
  const rows = matches.data?.matches ?? [];
  const shortlisted = rows.filter((r) => r.is_shortlisted);
  const cartKey = shortlisted.map((r) => r.program_id).sort();
  const quote = useQuery({
    queryKey: [owner(), 'checkout-quote', ...cartKey, version],
    queryFn: () => quoteFor(shortlisted),
    enabled: shortlisted.length > 0 && paid === null,
    retry: false,
    // one quote per visit and cart (its quote_id is what the order binds); a fresh one only on a cart change or a re-quote
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const q = quote.data;
  const refusal = quote.error === null ? null : failureText(failureView(quote.error));
  const dob = profile.data?.dob ?? null;
  const age = dob === null ? null : ageOn(dob);
  const minor = age !== null && age < 18;
  const requote = (why: Notice): void => {
    setNotice(why);
    setVersion((v) => v + 1);
  };

  async function remove(row: MatchRow, undoable = true): Promise<void> {
    if (busy.has(row.match_id)) return;
    setBusy((s) => new Set(s).add(row.match_id));
    try {
      const answer = await setShortlisted(row.match_id, !row.is_shortlisted);
      queryClient.setQueryData<MatchList>(MATCHES_KEY, (list) =>
        list === undefined
          ? list
          : {
              ...list,
              matches: list.matches.map((r) =>
                r.match_id === answer.match_id ? { ...r, is_shortlisted: answer.is_shortlisted } : r,
              ),
            },
      );
      const after = { ...row, is_shortlisted: answer.is_shortlisted };
      const words = MATCHES_COPY[shown];
      showToast(
        answer.is_shortlisted ? words.added(row.university_name_en) : words.removed(row.university_name_en),
        undoable && !answer.is_shortlisted ? () => void remove(after, false) : undefined,
      );
    } catch (failure) {
      const text = failureText(failureView(failure));
      if (text !== null) showToast(text.body);
      void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
    } finally {
      setBusy((s) => {
        const next = new Set(s);
        next.delete(row.match_id);
        return next;
      });
    }
  }

  const header = (
    <header class="view-header">
      <p class="view-kicker">{mock['checkout.kicker']}</p>
      <h1 class="view-title" id="viewCheckoutTitle">
        {mock['checkout.title']}
      </h1>
      <p class="view-sub">{mock['checkout.sub']}</p>
    </header>
  );

  if (paid !== null)
    return (
      <section class="view-pane view-checkout" id="viewCheckout" aria-labelledby="viewCheckoutTitle">
        {header}
        <div class="checkout-flow" id="checkoutActiveBody">
          <PaidPanel orderId={paid.orderId} by={paid.by} rows={rows} />
        </div>
      </section>
    );

  const empty = matches.isSuccess && shortlisted.length === 0;
  return (
    <section class="view-pane view-checkout" id="viewCheckout" aria-labelledby="viewCheckoutTitle">
      {header}

      {(matches.isPending || (shortlisted.length > 0 && quote.isPending)) && (
        <div class="empty-surface" role="status" data-copy-pending="checkout-state">
          <p>{copy.loading}</p>
        </div>
      )}

      {matches.isError && (
        <div class="empty-surface" role="alert" data-copy-pending="checkout-state">
          <h2>{copy.failed}</h2>
          <button type="button" class="btn-charcoal-md" onClick={() => void matches.refetch()}>
            {copy.retry}
          </button>
        </div>
      )}

      {/* the mockup's own empty shortlist state */}
      <div class="empty-surface" id="checkoutEmptyState" hidden={!empty}>
        <h2>{mock['checkout.emptyTitle']}</h2>
        <p>{mock['checkout.emptyDesc']}</p>
        <Link to="/" className="btn-charcoal-md" id="emptyBackToMatchesBtn" activeProps={NO_ACTIVE}>
          {mock['checkout.backToMatches']}
        </Link>
      </div>

      {shortlisted.length > 0 && (quote.isSuccess || quote.isError) && (
        <div class="checkout-flow" id="checkoutActiveBody">
          <div id="prePayContainer">
            {/* Itemized shortlist */}
            <div class="surface-card checkout-items-card">
              <div class="card-section-head">
                <h2 class="section-label">{mock['checkout.selectedTitle']}</h2>
                <OfferPill quote={q} />
              </div>
              <ul class="checkout-item-list" id="checkoutItemList">
                {shortlisted.map((row) => {
                  const line = q?.lines.find((l) => l.program_id === row.program_id);
                  const fee = line?.official_portal_fee_eur_cents;
                  return (
                    <li class="checkout-item-row" key={row.match_id}>
                      <div class="checkout-item-main">
                        <div class="checkout-item-name">{`${row.university_name_en} — ${row.program_name_en}`}</div>
                        <div class="checkout-item-sub">
                          {`${row.country_iso2} · ${line?.pricing_tier ?? row.pricing_tier_code} · ${mock['checkout.paidLaterLabel']}: ${
                            fee === null || fee === undefined ? '—' : eur(fee)
                          }`}
                        </div>
                      </div>
                      <div class="checkout-item-right">
                        <span class="checkout-item-price mono-num">
                          {line === undefined ? '' : eur(line.unit_price_eur_cents)}
                        </span>
                        <button
                          type="button"
                          class="remove-item-btn"
                          aria-label={copy.removeItem(row.university_name_en)}
                          aria-busy={busy.has(row.match_id) ? true : undefined}
                          onClick={() => void remove(row)}
                        >
                          ✕
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            {refusal !== null && (
              // the server's refusal of this cart (e.g. MIN_CART_2_APPS_115_EUR), in its own words; studio heading
              <div class="forgiving-helper" role="alert" id="checkoutRefusal">
                <strong data-copy-pending="checkout-state">{copy.refusedTitle}</strong> {refusal.body}
              </div>
            )}

            {q !== undefined && (
              <>
                {/* Who is paying? */}
                <div class="payer-prompt-block">
                  <h2 class="section-label" id="checkoutWhoPays">
                    {mock['checkout.whoPays']}
                  </h2>
                  <div class="payer-grid" role="group" aria-labelledby="checkoutWhoPays">
                    <button
                      type="button"
                      class={`payer-card${payer === 'self' ? ' is-selected' : ''}`}
                      id="payerSelfBtn"
                      data-payer="self"
                      aria-pressed={payer === 'self'}
                      onClick={() => setPayer('self')}
                    >
                      <span class="payer-card-title">{mock['checkout.payerSelf']}</span>
                      <span class="payer-card-desc">{mock['checkout.payerSelfDesc']}</span>
                    </button>
                    <button
                      type="button"
                      class={`payer-card${payer === 'parent' ? ' is-selected' : ''}`}
                      id="payerParentBtn"
                      data-payer="parent"
                      aria-pressed={payer === 'parent'}
                      onClick={() => setPayer('parent')}
                    >
                      <div class="payer-card-head">
                        <span class="payer-card-title">{mock['checkout.payerParent']}</span>
                        <span class="minor-rec-tag" id="parentRecTag" hidden={!minor}>
                          {mock['checkout.recommendedMinor']}
                        </span>
                      </div>
                      <span class="payer-card-desc" data-copy-pending="telegram-only">
                        {copy.payerParentDesc}
                      </span>
                    </button>
                  </div>
                </div>

                <div id="checkoutPathA" hidden={payer !== 'self'}>
                  <Ledger quote={q} />
                  <VatBlock quote={q} />
                  {payer === 'self' && (
                    <SelfPay
                      key={q.quote_id}
                      quote={q}
                      minor={minor}
                      fullName={profile.data?.full_name_latin ?? ''}
                      notice={notice}
                      onNotice={setNotice}
                      onRequote={requote}
                      onPaid={(orderId) => {
                        setPaid({ orderId, by: 'self' });
                        void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
                      }}
                    />
                  )}
                </div>

                {payer === 'parent' && (
                  <ParentPath
                    quote={q}
                    onPaid={(orderId) => {
                      setPaid({ orderId, by: 'parent' });
                      void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
                    }}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function OfferPill(props: { readonly quote: CartQuote | undefined }) {
  const mock = m.value;
  const kind = props.quote?.tier1_kind;
  if (kind === undefined || kind === 'NONE')
    return <span class="bundle-pill-mono" id="checkoutBundlePill" hidden />;
  if (kind === 'FOUNDING_BETA')
    return (
      <span class="bundle-pill-mono" id="checkoutBundlePill" data-copy-pending="offer-founding-beta">
        {MATCHES_COPY[locale.value].foundingBeta}
      </span>
    );
  return (
    <span class="bundle-pill-mono" id="checkoutBundlePill">
      {kind === 'BUNDLE_15' ? mock['cart.bundle15'] : mock['cart.bundle10']}
    </span>
  );
}

/** The mockup's "radical fee separation" ledger, every figure a field of the server's quote. */
function Ledger(props: { readonly quote: CartQuote }) {
  const mock = m.value;
  const copy = CHECKOUT_COPY[locale.value];
  const q = props.quote;
  const pct = offerPct(q.tier1_kind);
  const minus = (cents: number): string => `-${eur(cents)}`;
  return (
    <div class="ledger-recessed" id="checkoutFeeLedger">
      <div class="ledger-line">
        <span>{`${mock['checkout.subtotal']} (${String(q.lines.length)})`}</span>
        <span class="mono-num">{eur(q.list_subtotal_eur_cents)}</span>
      </div>
      {q.tier1_discount_eur_cents > 0 && (
        <div class="ledger-line">
          {pct === null ? (
            <span data-copy-pending="offer-founding-beta">{copy.foundingBeta}</span>
          ) : (
            <span>{copy.bundleDiscount(pct)}</span>
          )}
          <strong class="mono-num">{minus(q.tier1_discount_eur_cents)}</strong>
        </div>
      )}
      {q.promo_discount_eur_cents > 0 && (
        <div class="ledger-line">
          <span data-copy-pending="checkout-ledger">{copy.promoDiscount}</span>
          <strong class="mono-num">{minus(q.promo_discount_eur_cents)}</strong>
        </div>
      )}
      {q.swap_credit_used_eur_cents > 0 && (
        <div class="ledger-line">
          <span data-copy-pending="checkout-ledger">{copy.swapCredit}</span>
          <strong class="mono-num">{minus(q.swap_credit_used_eur_cents)}</strong>
        </div>
      )}
      {q.promo_credit_used_eur_cents > 0 && (
        <div class="ledger-line">
          <span data-copy-pending="checkout-ledger">{copy.promoCredit}</span>
          <strong class="mono-num">{minus(q.promo_credit_used_eur_cents)}</strong>
        </div>
      )}
      <div class="ledger-divider" />
      <div class="ledger-total-row">
        <span class="ledger-total-label">{mock['checkout.paidNowLabel']}</span>
        <div class="ledger-total-amount">
          <span class="ledger-total-eur" id="checkoutTotalEur">
            {eur(q.gross_eur_cents)}
          </span>
          <span class="ledger-total-azn" id="checkoutTotalAzn">{`≈ ${String(q.approx_azn)} AZN*`}</span>
        </div>
      </div>
      <div class="ledger-later-box">
        <span>{mock['checkout.paidLaterLabel']}</span>
        <strong class="mono-num">{mock['checkout.paidLaterVal']}</strong>
      </div>
      <p class="ledger-anchor-note">{mock['checkout.agencyAnchor']}</p>
      {/* PORT: the mockup's `AZN*` has no footnote; its meaning is stated (studio) */}
      <p class="ledger-anchor-note" data-copy-pending="checkout-ledger">
        {copy.aznNote}
      </p>
    </div>
  );
}

/**
 * The 2-phase AZ VAT block: the server decides the state (`vat_block_state`), the text is COPY-U1 verbatim (one string per state; the
 * mockup's second line has no COPY-U1 key, UPSTREAM as on pay.). `VAT_INCLUDED` (non-AZ with VAT) has no COPY-U1 string: no block.
 */
function VatBlock(props: { readonly quote: CartQuote }) {
  const state = props.quote.vat_block_state;
  if (state !== 'BETA_BANK_WITHHOLDING_NOTICE' && state !== 'VAT_18_INCLUDED_BADGE') return null;
  const included = state === 'VAT_18_INCLUDED_BADGE';
  return (
    <div class={`vat-trust-block ${included ? 'is-emerald' : 'is-amber'}`} id="checkoutVatBlock">
      <div class="vat-head-row">
        <span class="vat-title">
          {included ? '✓ ' : '! '}
          {regulated(included ? 'checkout.vat.inclusive_badge' : 'checkout.vat.beta_notice')}
        </span>
      </div>
    </div>
  );
}

/** The mockup's calm amber pulse on the first missing confirmation (`pulseAmberTarget`). */
function pulseAmber(node: HTMLElement | null): void {
  if (node === null) return;
  node.scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    block: 'center',
  });
  node.classList.remove('is-amber-pulse');
  void node.offsetWidth;
  node.classList.add('is-amber-pulse');
  setTimeout(() => node.classList.remove('is-amber-pulse'), 650);
}

/** A payment that did not go through: card-data errors are "card not accepted", an abandoned authentication or form "not completed". */
export function noticeOf(
  outcome: Exclude<PaymentOutcome, { kind: 'succeeded' | 'processing' | 'declined' }>,
): Notice {
  if (outcome.kind === 'unconfirmed') return 'unconfirmed';
  return outcome.reason.startsWith('card_') ? 'refused' : 'failed';
}

const boxId = (key: string): string => `checkout-${key.replaceAll('.', '-')}`;

function SelfPay(props: {
  readonly quote: CartQuote;
  readonly minor: boolean;
  readonly fullName: string;
  readonly notice: Notice | null;
  readonly onNotice: (notice: Notice | null) => void;
  readonly onRequote: (why: Notice) => void;
  readonly onPaid: (orderId: string) => void;
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const q = props.quote;
  const [ticks, setTicks] = useState<Readonly<Record<string, boolean>>>({});
  const [guardianName, setGuardianName] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [needGuardian, setNeedGuardian] = useState(false);
  const [helper, setHelper] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [decline, setDecline] = useState(false);
  const [paymentUiState, setPaymentUiState] = useState<'mounting' | 'ready' | 'unavailable'>('mounting');
  const [settling, setSettling] = useState<string | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const payButton = useRef<HTMLButtonElement>(null);
  const payment = useRef<PaymentUiSession | null>(null);
  const confirmSent = useRef(false);
  const started = useRef(false);
  const guardian = props.minor || needGuardian;
  const keys: readonly CopyKey[] = guardian ? [...WAIVERS, GUARDIAN] : WAIVERS;
  const nameOk = guardianName.trim().length >= 2;
  const emailOk = EMAIL.test(guardianEmail.trim());

  // the confirmations bind the text in the language shown: a language switch asks for them again (the rows remount unticked)
  useEffect(() => {
    setTicks({});
  }, [shown]);

  useEffect(() => {
    let live = true;
    const target = slot.current;
    if (target === null) return;
    paymentUi()
      .then((port: PaymentUiPort) => port.mount(target, { locale: shown, amountCents: q.gross_eur_cents }))
      .then(
        (mounted) => {
          if (!live) {
            mounted.destroy();
            return;
          }
          payment.current = mounted;
          setPaymentUiState('ready');
        },
        () => {
          if (live) setPaymentUiState('unavailable');
        },
      );
    return () => {
      live = false;
      payment.current?.destroy();
      payment.current = null;
    };
    // mounted once per quote (this component is keyed by it); the language is passed on through setLocale below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    payment.current?.setLocale(shown);
  }, [shown]);

  const watch = useOrderWatch(settling, settling !== null);
  useEffect(() => {
    const status = watch.data?.status;
    if (status === 'PAID' && watch.data !== undefined) props.onPaid(watch.data.order_id);
    else if (status === 'FAILED' || status === 'CANCELLED') {
      // the server closed the order without a payment (the bank refused after all, or it was superseded): the form is usable again
      setSettling(null);
      props.onNotice('failed');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the server's status only
  }, [watch.data?.status]);

  /** The mockup's `attemptCheckoutPayment` order: box 1, box 2, then (a minor) name, email, the guardian box. */
  const firstMissing = (): {
    readonly row: string;
    readonly focus: string;
    readonly message: string;
  } | null => {
    if (ticks[WAIVERS[0]] !== true)
      return { row: 'consentRow1', focus: boxId(WAIVERS[0]), message: mock['checkout.helperTerms'] };
    if (ticks[WAIVERS[1]] !== true)
      return { row: 'consentRow2', focus: boxId(WAIVERS[1]), message: mock['checkout.helperWaiver'] };
    if (guardian) {
      if (!nameOk)
        return {
          row: 'guardianGateCard',
          focus: 'guardianNameInput',
          message: mock['checkout.helperGuardianName'],
        };
      if (!emailOk)
        return {
          row: 'guardianGateCard',
          focus: 'guardianEmailInput',
          message: mock['checkout.helperGuardianEmail'],
        };
      if (ticks[GUARDIAN] !== true)
        return {
          row: 'guardianGateCard',
          focus: boxId(GUARDIAN),
          message: mock['checkout.helperGuardianBox'],
        };
    }
    return null;
  };

  const pay = async (): Promise<void> => {
    if (phase !== 'idle' || settling !== null) return;
    setHelper(null);
    const missing = firstMissing();
    if (missing !== null) {
      setHelper(missing.message);
      pulseAmber(document.getElementById(missing.row));
      document.getElementById(missing.focus)?.focus({ preventScroll: true });
      return;
    }
    const form = payment.current;
    if (form === null) return;
    setFailure(null);
    props.onNotice(null);
    setPhase('working');
    try {
      if (!(await form.validate()).ok) {
        setPhase('idle');
        return;
      }
      if (!started.current) {
        started.current = true;
        trackCheckoutStarted();
      }
      const guardianBody: Guardian | undefined = guardian
        ? { name: guardianName.trim(), email: guardianEmail.trim() }
        : undefined;
      const order = await createOrder(
        {
          quote_id: q.quote_id,
          locale: shown,
          attestations: attestationsFor(shown, keys),
          ...(guardianBody === undefined ? {} : { guardian: guardianBody }),
        },
        crypto.randomUUID(),
      );
      if (order.payment_intent_client_secret === null) {
        // a 100% credit order: settled server-side; the paid panel follows the server's status
        setSettling(order.order_id);
        setPhase('idle');
        return;
      }
      setPhase('confirming');
      confirmSent.current = true;
      const outcome: PaymentOutcome = await form.confirm(order.payment_intent_client_secret);
      setPhase('idle');
      if (outcome.kind === 'succeeded' || outcome.kind === 'processing') {
        setSettling(order.order_id);
        return;
      }
      if (outcome.kind === 'declined') setDecline(true);
      else props.onNotice(noticeOf(outcome));
    } catch (error) {
      setPhase('idle');
      if (
        priceChangeOf(error) !== null ||
        (error instanceof ApiProblemError && error.code === 'QUOTE_EXPIRED')
      ) {
        // a re-validated offer: a fresh quote, its figures shown, every confirmation asked again
        props.onRequote('changed');
        return;
      }
      if (error instanceof ApiProblemError && error.code === 'GUARDIAN_REQUIRED') setNeedGuardian(true);
      setFailure(failureView(error));
    }
  };

  const text = failure === null ? null : failureText(failure);
  const lines: readonly (readonly [string, string])[] = [
    ...(props.notice === 'failed' ? [[copy.payFailedTitle, copy.payFailedBody] as const] : []),
    ...(props.notice === 'refused' ? [[copy.cardRefusedTitle, copy.cardRefusedBody] as const] : []),
    ...(props.notice === 'unconfirmed' ? [[copy.unconfirmedTitle, copy.unconfirmedBody] as const] : []),
    ...(paymentUiState === 'unavailable'
      ? [
          [
            copy.unavailableTitle,
            confirmSent.current ? copy.unavailableBodyRetry : copy.unavailableBody,
          ] as const,
        ]
      : []),
    ...(text === null ? [] : [[text.title, text.body] as const]),
  ];
  const tick = (key: CopyKey) => (checked: boolean) => {
    setTicks((current) => ({ ...current, [key]: checked }));
    if (checked) setHelper(null);
  };
  const rowKey = (key: string): string => `${shown}:${q.quote_id}:${key}`;
  const busy = phase !== 'idle' || settling !== null;

  return (
    <>
      {/* Mandatory un-prechecked legal checkboxes (COPY-U1 verbatim, bound by hash) */}
      <div class="legal-consent-stack" id="checkoutLegalStack">
        {props.notice === 'changed' && (
          <div class="forgiving-helper" role="status" data-copy-pending="checkout-state">
            {copy.priceChanged}
          </div>
        )}
        <ConsentRow
          key={rowKey(WAIVERS[0])}
          rowId="consentRow1"
          id={boxId(WAIVERS[0])}
          variant="plain"
          onChange={tick(WAIVERS[0])}
        >
          {regulated(WAIVERS[0])}
        </ConsentRow>
        <ConsentRow
          key={rowKey(WAIVERS[1])}
          rowId="consentRow2"
          id={boxId(WAIVERS[1])}
          variant="tinted"
          onChange={tick(WAIVERS[1])}
        >
          {regulated(WAIVERS[1])}
        </ConsentRow>
        <div class="guardian-gate-card" id="guardianGateCard" hidden={!guardian}>
          <div class="guardian-gate-head">
            <span class="mono-tag-amber" data-copy-pending="checkout-static">
              {copy.guardianTag}
            </span>
            <span class="guardian-law-note" data-legal-pending="guardian-law">
              {copy.guardianLaw}
            </span>
          </div>
          {guardian && (
            <>
              <div class="guardian-inputs-grid">
                <div class="field-group">
                  <label class="field-label" for="guardianNameInput">
                    {regulated('checkout.guardian.name_label')}
                  </label>
                  <input
                    type="text"
                    class="field-input"
                    id="guardianNameInput"
                    autoComplete="off"
                    maxLength={200}
                    value={guardianName}
                    aria-invalid={helper === mock['checkout.helperGuardianName'] ? true : undefined}
                    aria-describedby="checkoutForgivingHelper"
                    onInput={(e) => setGuardianName(e.currentTarget.value)}
                  />
                </div>
                <div class="field-group">
                  <label class="field-label" for="guardianEmailInput">
                    {regulated('checkout.guardian.email_label')}
                  </label>
                  <input
                    type="email"
                    class="field-input"
                    id="guardianEmailInput"
                    autoComplete="off"
                    maxLength={254}
                    value={guardianEmail}
                    aria-invalid={helper === mock['checkout.helperGuardianEmail'] ? true : undefined}
                    aria-describedby="checkoutForgivingHelper"
                    onInput={(e) => setGuardianEmail(e.currentTarget.value)}
                  />
                </div>
              </div>
              <ConsentRow
                key={rowKey(GUARDIAN)}
                rowId="consentRow3"
                id={boxId(GUARDIAN)}
                variant="inner"
                onChange={tick(GUARDIAN)}
              >
                {renderCopyString(shown, GUARDIAN, { student_full_name: props.fullName }, { escape: 'none' })}
              </ConsentRow>
            </>
          )}
        </div>
      </div>

      {/* Calm forgiving helper (always in the DOM, so the live region announces the line when it appears) */}
      <div class="forgiving-helper" id="checkoutForgivingHelper" role="status" hidden={helper === null}>
        {helper}
      </div>

      {settling !== null && watch.data?.status !== 'PAID' && (
        <div class="forgiving-helper" role="status" id="checkoutSettling" data-copy-pending="checkout-state">
          <strong>{copy.settlingTitle}</strong> {copy.settlingBody}
        </div>
      )}

      {/* Payment execution. PORT: the Payment Element (Stripe, or the local stand-in drawing the mockup's card fields) takes the place
          of the mockup's sample card fields; its sample Apple/Google Pay buttons and divider are not built (wallets are in the Element) */}
      <div class="surface-card payment-exec-card">
        <div ref={slot} aria-busy={paymentUiState === 'mounting' ? true : undefined} />
        {lines.map(([title, body]) => (
          <div key={title} class="forgiving-helper" role="alert" data-copy-pending="checkout-state">
            <strong>{title}</strong> {body}
          </div>
        ))}

        {/* SOLE ACCESSIBLE EMBER CTA */}
        <button
          ref={payButton}
          type="button"
          class="btn-ember-primary checkout-pay-btn"
          id="paySecurelyBtn"
          data-cta="primary"
          aria-busy={busy ? true : undefined}
          aria-disabled={paymentUiState !== 'ready' || busy ? true : undefined}
          aria-describedby="checkoutForgivingHelper"
          onClick={() => void pay()}
        >
          <span id="paySecurelyLabel">
            {phase === 'confirming' ? copy.confirming : copy.payBtn(eur(q.gross_eur_cents), q.approx_azn)}
          </span>
        </button>

        <div class="checkout-trust-foot">
          <span class="trust-foot-note">{mock['checkout.stripeNote']}</span>
        </div>
      </div>

      {decline && (
        <DeclineModal
          onClose={() => {
            setDecline(false);
            payButton.current?.focus();
          }}
          onRetry={() => {
            setDecline(false);
            slot.current?.scrollIntoView({ block: 'center' });
            payButton.current?.focus({ preventScroll: true });
          }}
          onOtherCard={() => {
            payment.current?.reset();
            setDecline(false);
            slot.current?.scrollIntoView({ block: 'center' });
            (slot.current?.querySelector<HTMLElement>('input, iframe') ?? payButton.current)?.focus({
              preventScroll: true,
            });
          }}
        />
      )}
    </>
  );
}

/** Path B: the parent payment link (mockup `#checkoutPathB` `.parent-link-card`). One link per quote; minted when the path opens. */
function ParentPath(props: { readonly quote: CartQuote; readonly onPaid: (orderId: string) => void }) {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const [link, setLink] = useState<ParentLink | null>(null);
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const minting = useRef<string | null>(null);

  const mint = (): void => {
    if (minting.current === props.quote.quote_id) return;
    minting.current = props.quote.quote_id;
    setFailure(null);
    // one Idempotency-Key per quote: a double render or a retry of the same quote can never mint a second order
    createParentLink({ quote_id: props.quote.quote_id, locale: shown }, keyFor(props.quote.quote_id)).then(
      setLink,
      (error: unknown) => {
        minting.current = null;
        setFailure(failureView(error));
      },
    );
  };

  useEffect(() => {
    mint();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per quote
  }, [props.quote.quote_id]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const watch = useOrderWatch(link?.order_id ?? null, link !== null);
  useEffect(() => {
    if (watch.data?.status === 'PAID') props.onPaid(watch.data.order_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the server's status only
  }, [watch.data?.status]);

  const left = link === null ? 0 : Math.floor((Date.parse(link.expires_at) - now) / 1000);
  const expired = link !== null && left <= 0;
  const text = failure === null ? null : failureText(failure);
  const host = link === null ? '' : new URL(link.share_url).host.toUpperCase();
  const shareText = link === null ? '' : `Prometheus: ${link.share_url}`;

  const copyLink = (): void => {
    if (link === null) return;
    void navigator.clipboard?.writeText(link.share_url).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const replace = (): void => {
    if (link === null) return;
    regenerateLink(link.order_id).then(
      (next) => {
        setLink({ ...link, ...next });
        showToast(copy.linkReplaced);
      },
      (error: unknown) => setFailure(failureView(error)),
    );
  };

  return (
    <div class="surface-card parent-link-card" id="checkoutPathB">
      <div class="parent-link-head">
        <div>
          <p class="view-kicker">{host}</p>
          <h2 class="section-heading">{mock['checkout.parentLinkTitle']}</h2>
        </div>
        {link !== null && (
          <span class="ttl-pill-mono" id="parentLinkTtl" role="timer" aria-label={copy.ttlLabel}>
            {formatTtl(left)}
          </span>
        )}
      </div>
      <p class="parent-link-desc">{mock['checkout.parentLinkDesc']}</p>

      {link === null && failure === null && (
        <p class="parent-link-desc" role="status" data-copy-pending="checkout-state">
          {copy.linkMinting}
        </p>
      )}
      {text !== null && (
        <div class="forgiving-helper" role="alert" data-copy-pending="checkout-state">
          <strong>{copy.linkFailed}</strong> {text.body}{' '}
          {link === null && (
            <button type="button" class="text-action-btn" onClick={mint}>
              {copy.retry}
            </button>
          )}
        </div>
      )}

      {link !== null && (
        <>
          <div class="parent-url-box">
            <code class="parent-url-code" id="parentLinkDisplay">
              {link.share_url}
            </code>
            <button
              type="button"
              class="btn-charcoal-sm"
              id="copyParentLinkBtn"
              disabled={expired}
              onClick={copyLink}
            >
              {copied ? mock['checkout.copied'] : mock['checkout.copyLink']}
            </button>
          </div>

          <div class="parent-share-row">
            {/* TELEGRAM-ONLY: the mockup's "Share on WhatsApp" slot is the device's own share sheet (Web Share), where there is one */}
            {typeof navigator.share === 'function' && (
              <button
                type="button"
                class="btn-outline-sm"
                id="shareParentNative"
                data-copy-pending="telegram-only"
                disabled={expired}
                onClick={() => void navigator.share({ url: link.share_url }).catch(() => undefined)}
              >
                {copy.shareLink}
              </button>
            )}
            <a
              href={`https://t.me/share/url?url=${encodeURIComponent(link.share_url)}&text=${encodeURIComponent(shareText)}`}
              class="btn-outline-sm"
              id="shareParentTelegram"
              target="_blank"
              rel="noopener noreferrer"
            >
              {mock['checkout.shareTelegram']}
            </a>
            <a
              href={link.share_url}
              class="btn-charcoal-sm"
              id="previewParentPageLink"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{mock['checkout.previewParent']}</span>
              <span aria-hidden="true">↗</span>
            </a>
          </div>

          <div
            class="forgiving-helper"
            role="status"
            id="parentLinkStatus"
            data-copy-pending="checkout-state"
          >
            {expired ? copy.linkExpired : copy.linkWaiting}
          </div>
          <button
            type="button"
            class="text-action-btn"
            id="replaceParentLinkBtn"
            data-copy-pending="checkout-state"
            onClick={replace}
          >
            {copy.linkReplace}
          </button>
        </>
      )}
    </div>
  );
}

const keys = new Map<string, string>();
function keyFor(quoteId: string): string {
  let key = keys.get(quoteId);
  if (key === undefined) {
    key = crypto.randomUUID();
    keys.set(quoteId, key);
  }
  return key;
}

/** The mockup's `#orderPaidPanel`: the emerald banner, the receipt (the server's order), Stage 4, the post-pay referral card. */
function PaidPanel(props: {
  readonly orderId: string;
  readonly by: Payer;
  readonly rows: readonly MatchRow[];
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const navigate = useNavigate();
  const heading = useRef<HTMLElement>(null);
  const order = useQuery({
    queryKey: [owner(), 'order', props.orderId],
    queryFn: ({ signal }) => readOrder(props.orderId, signal),
    retry: false,
  });
  const referrals = useQuery({
    queryKey: [owner(), 'referrals'],
    queryFn: ({ signal }) => readReferrals(signal),
    retry: false,
  });
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const o: OrderRead | undefined = order.data;
  const names =
    o === undefined ? [] : [...new Set(o.items.map((item) => universityOf(props.rows, item.program_id)))];
  // CONTRACT_GAP: the ledger has the student's code but no invite URL; the code itself is what is shared and copied
  const code = referrals.data?.code ?? null;

  return (
    <div class="order-paid-panel" id="orderPaidPanel">
      <div class="paid-banner-emerald">
        <span class="paid-check-badge" aria-hidden="true">
          ✓
        </span>
        <div>
          <strong id="paidTitle" ref={heading} tabIndex={-1}>
            {mock['checkout.paidTitle']}
          </strong>
          <p id="paidSub">{mock['checkout.paidSub']}</p>
        </div>
      </div>

      <div class="receipt-card" id="paidReceiptSummary">
        {o !== undefined && (
          <>
            <div class="ledger-line">
              <span>{mock['checkout.invoiceId']}</span>
              <strong class="mono-num">{o.order_ref}</strong>
            </div>
            <div class="ledger-line">
              <span>
                {props.by === 'parent' ? (
                  <span data-copy-pending="checkout-state">{copy.paidByParent}</span>
                ) : (
                  mock['checkout.paidAmount']
                )}
              </span>
              <strong class="mono-num">{`${eur(o.gross_eur_cents)} (≈ ${String(o.approx_azn)} AZN)`}</strong>
            </div>
            <div class="ledger-line">
              <span>{mock['checkout.selectedTitle']}</span>
              <strong>{names.join(', ')}</strong>
            </div>
          </>
        )}
      </div>

      <div class="paid-cta-wrap">
        <button
          type="button"
          class="btn-ember-primary"
          id="openStage4Btn"
          data-cta="primary"
          onClick={() => void navigate({ to: '/applications' })}
        >
          <span>{mock['checkout.openStage4']}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>

      <div class="postpay-referral-card">
        <div class="postpay-ref-top">
          <span class="mono-tag-stone" data-copy-pending="checkout-static">
            {copy.referTag}
          </span>
          <strong>{mock['checkout.refTitle']}</strong>
        </div>
        <p class="postpay-ref-copy" data-copy-pending="telegram-only">
          {copy.refCopy}
        </p>
        <div class="postpay-ref-actions">
          {code !== null && (
            <a
              href={`https://t.me/share/url?url=${encodeURIComponent(`${SITE_ORIGIN}/`)}&text=${encodeURIComponent(code ?? '')}`}
              class="btn-charcoal-sm"
              id="postpayTelegramRefBtn"
              target="_blank"
              rel="noopener noreferrer"
              data-copy-pending="telegram-only"
            >
              {copy.referShareTelegram}
            </a>
          )}
          <button
            type="button"
            class="btn-outline-sm"
            id="postpayCopyRefBtn"
            disabled={code === null}
            onClick={() => {
              if (code === null) return;
              void navigator.clipboard?.writeText(code).catch(() => undefined);
              showToast(copy.referCopied);
            }}
          >
            {mock['refer.copyLink']}
          </button>
        </div>
      </div>
    </div>
  );
}

function universityOf(rows: readonly MatchRow[], programId: string): string {
  return rows.find((r) => r.program_id === programId)?.university_name_en ?? '';
}
