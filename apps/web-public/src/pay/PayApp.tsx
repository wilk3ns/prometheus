import { ApiProblemError, failureView, priceChangeOf, type ApiClient } from '@prometheus/api-client';
import { ENTRIES, copyString, renderCopyString, type CopyKey } from '@prometheus/copy/strings';
import type { Attestation, Guardian } from '@prometheus/contracts';
import { parentPulseApi } from '@prometheus/feedback-whisper/pulse-core';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { problemMessage, type FailureLike } from '@prometheus/ui-tokens/problem';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { SUPPORT_EMAIL } from './site';
import { PAY_TEXT } from './pay-founder-copy';
import type { PayApi, PayOrder } from './api';
import { parseTotals } from './api';
import type { PayCapability } from './capability';
import { PAY_UI } from './copy';
import { clock, eur, eurAmount, secondsLeft } from './format';
import { OrderSummary } from './OrderSummary';
import { PayHeader } from './PayHeader';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from '@prometheus/ui-tokens/payment-ui';
import { Pulse } from './Pulse';

/**
 * The parent payment page (UX-01, ux/01 §2), a 1:1 port of vault mockup/pay.html + pay.css + pay.js @ 48798e0 (founder directive
 * 2026-12-14): the mockup's markup, class names and ids, its stylesheet (mockup/pay.css) and its scripted behaviour (language pill, TTL
 * countdown, accordion, the calm amber pulse that points at the first missing confirmation, the decline bottom sheet, the paid view and
 * the Pulse), over the approved logic: capability scrub-first entry, server cents only (ADR-S-T7-04), un-prechecked COPY-U1 attestations
 * bound to the text shown, `PaymentUiPort` (ADR-S-T7-12/21), the outcome union, new-tab legal links, telemetry.
 *
 * PORT changes, each named where it happens: real data instead of the sample CATALOG; the Stripe Payment Element (or the local stand-in)
 * mounts where the mockup draws its sample card fields; the mockup's fake Apple/Google Pay buttons, the "(QA)" decline and VAT switches
 * and the sample WhatsApp number are not built (wallets live inside the Payment Element; the concierge button is the support email);
 * states the mockup does not show (loading, missing, gone, already paid, failed, processing, payment notices) are designed in its
 * language. A changed order (409) re-renders the server's totals and every confirmation is asked again (the boxes remount unticked).
 */
export interface PayAppProps {
  readonly capability: PayCapability;
  readonly api: PayApi;
  readonly client: ApiClient;
  readonly token: () => string;
  readonly payments: () => Promise<PaymentUiPort>;
  /** `checkout_started` (funnel step 6) through telemetry-core, flushed at once; the server ignores it without a live parent nonce. */
  readonly onCheckoutStarted: (locale: UiLocale) => void;
  readonly onLocale: (locale: UiLocale) => void;
  /** The order resolved (the link is live): boot mints the parent telemetry nonce then, never for a dead link. */
  readonly onResolved: () => void;
  /** Absolute links of the public site (terms, privacy, refund policy, the landing) per locale. */
  readonly legalHref: (locale: UiLocale, page: 'terms' | 'privacy' | 'refundPolicy' | 'home') => string;
  readonly initialLocale: UiLocale;
  /** The paid-status poll's waits in ms (tests shorten them); the default backs off from 4 s to 30 s within the 10/min/IP pay limit. */
  readonly statusBackoffMs?: readonly number[];
}

type Done = 'succeeded' | 'processing';

type Screen =
  | { readonly kind: 'loading' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'gone' }
  /** 410 LINK_GONE with detail `PAID` (contracts PAY_LINK_GONE_REASONS): the order this link paid is settled. */
  | { readonly kind: 'already-paid' }
  | { readonly kind: 'failed'; readonly failure: FailureLike }
  | { readonly kind: 'ready'; readonly order: PayOrder; readonly changed: boolean }
  | {
      readonly kind: 'done';
      readonly outcome: Done;
      /** Absent after a redirect return: the page no longer holds the order (or the token). */
      readonly order: PayOrder | null;
    }
  /** The bank redirect came back failed, or the processing payment ended without settling (`/pay/status` EXPIRED). */
  | { readonly kind: 'not-completed' };

/** The boxes of GR-LEG-005 (apps/core commerce copy-bound.ts): both waivers always, the guardian authorisation for a minor. */
const WAIVERS = ['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const;
const GUARDIAN: CopyKey = 'checkout.guardian.checkbox';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** 4, 6, 9, 14, 21, 30 s, then every 30 s: at most 6 reads in the first minute (pay routes allow 10/min/IP); stops after ~15 min. */
const STATUS_BACKOFF_MS: readonly number[] = [
  4000,
  6000,
  9000,
  14_000,
  21_000,
  ...Array<number>(29).fill(30_000),
];

type Ticks = Readonly<Record<string, boolean>>;

/** The attestations to send: each ticked key with the SHA-256 of the exact `locale` text shown (the server re-derives and compares). */
export function attestationsFor(locale: UiLocale, keys: readonly CopyKey[]): Attestation[] {
  return keys.map((key) => {
    const entry = ENTRIES[key];
    if (entry === undefined) throw new Error(`unknown copy key ${key}`);
    return { copy_key: key, copy_sha256: entry.sha256[locale] };
  });
}

/** A 410 LINK_GONE: `paid` when the problem's detail says the link's order is settled (T7 M-0.2a), else the link is simply dead. */
export function goneReason(error: unknown): 'paid' | 'expired' | null {
  if (!(error instanceof ApiProblemError) || (error.status !== 410 && error.code !== 'LINK_GONE'))
    return null;
  return error.problem.detail === 'PAID' ? 'paid' : 'expired';
}

/**
 * core PayService.checkoutOnce refuses a second checkout while the order's PaymentIntent is processing or has succeeded: the stable
 * problem code `PAYMENT_IN_PROGRESS` (409, contracts errors.ts; T7 M-0.2a). The bank is settling, so it is the processing state, never
 * "the order changed".
 */
export const isPaymentInProgress = (error: unknown): boolean =>
  error instanceof ApiProblemError && error.code === 'PAYMENT_IN_PROGRESS';

export function PayApp(props: PayAppProps) {
  const [locale, setLocale] = useState<UiLocale>(props.initialLocale);
  const [screen, setScreen] = useState<Screen>(() => initialScreen(props.capability));
  // R3a NIT: once a confirmation has been sent in this page session, no line may say "nothing has been charged"
  const confirmSent = useRef(false);
  const ui = PAY_UI[locale];

  const onError = (error: unknown): void => {
    const gone = goneReason(error);
    if (gone === 'paid') setScreen({ kind: 'already-paid' });
    else if (gone === 'expired') setScreen({ kind: 'gone' });
    else setScreen({ kind: 'failed', failure: failureView(error) });
  };

  const resolve = (changed: boolean): void => {
    props.api.resolve().then((order) => setScreen({ kind: 'ready', order, changed }), onError);
  };

  useEffect(() => {
    if (props.capability.kind !== 'token') return;
    props.api.resolve().then((order) => {
      if (order.locale_default !== null) switchLocale(order.locale_default);
      props.onResolved();
      setScreen({ kind: 'ready', order, changed: false });
    }, onError);
    // the capability never changes for the life of the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function switchLocale(next: UiLocale): void {
    setLocale(next);
    props.onLocale(next);
  }

  useEffect(() => {
    document.title = PAY_TEXT[locale].pageTitle;
  }, [locale]);

  return (
    <>
      <PayHeader
        locale={locale}
        homeHref={props.legalHref(locale, 'home')}
        onLocale={switchLocale}
        ttl={
          screen.kind === 'ready' && (
            <TtlPill
              expiresAt={screen.order.expires_at}
              locale={locale}
              onExpired={() => setScreen({ kind: 'gone' })}
            />
          )
        }
      />
      <main class="pay-main" id="payMain" tabIndex={-1}>
        {screen.kind === 'loading' && (
          <section class="surface-card order-card" aria-busy="true">
            <p class="kicker-mono" role="status">
              {ui.loading}
            </p>
          </section>
        )}
        {screen.kind === 'missing' && <StateCard title={ui.missingTitle}>{ui.missingBody}</StateCard>}
        {screen.kind === 'gone' && (
          <StateCard title={ui.goneTitle}>{copyString(locale, 'parent.pay.expired')}</StateCard>
        )}
        {screen.kind === 'not-completed' && (
          <StateCard title={ui.failedTitle}>{copyString(locale, 'parent.pay.expired')}</StateCard>
        )}
        {screen.kind === 'failed' && (
          <FailedCard failure={screen.failure} locale={locale} onRetry={() => resolve(false)} />
        )}
        {screen.kind === 'already-paid' && (
          <PaidView
            tone="paid"
            title={ui.alreadyPaidTitle}
            sub={ui.alreadyPaidBody}
            order={null}
            locale={locale}
          />
        )}
        {screen.kind === 'ready' && (
          <Checkout
            key={screen.order.priced_sha256}
            order={screen.order}
            changed={screen.changed}
            locale={locale}
            props={props}
            confirmSent={confirmSent}
            onChanged={() => resolve(true)}
            onGone={onError}
            onDone={(outcome) => setScreen({ kind: 'done', outcome, order: screen.order })}
          />
        )}
        {screen.kind === 'done' && (
          <Settled
            outcome={screen.outcome}
            order={screen.order}
            locale={locale}
            api={props.api}
            client={props.client}
            token={props.capability.kind === 'token' ? props.token : null}
            backoffMs={props.statusBackoffMs ?? STATUS_BACKOFF_MS}
            onNotCompleted={() => setScreen({ kind: 'not-completed' })}
          />
        )}

        {/* PORT (legal/01 §3.5, R3a MED-6): the mockup has no legal links; terms, privacy and refund policy open in a NEW TAB (pay. holds
            the order and every tick in memory only), and the COPY-U1 disclaimer closes the page, as on the landing */}
        <nav class="pay-legal" aria-label={ui.legalNav}>
          <ul class="pay-legal-links">
            {(['terms', 'privacy', 'refundPolicy'] as const).map((page) => (
              <li key={page}>
                <a href={props.legalHref(locale, page)} target="_blank" rel="noopener noreferrer">
                  {ui[page]}
                  <span class="visually-hidden"> {ui.newTab}</span>
                </a>
              </li>
            ))}
          </ul>
          <p class="pay-legal-disclaimer">{copyString(locale, 'footer.legal.disclaimer')}</p>
        </nav>
      </main>
    </>
  );
}

function initialScreen(capability: PayCapability): Screen {
  switch (capability.kind) {
    case 'token':
      return { kind: 'loading' };
    case 'missing':
      return { kind: 'missing' };
    case 'invalid':
      return { kind: 'gone' };
    case 'returned':
      // `redirect_status` is a query parameter anyone can forge (R3a NIT): it never shows "payment received". The return carries no token
      // (nothing may be stored across the bank redirect, G5), so the page cannot ask the server; it shows the processing state, and the
      // receipt email is the confirmation.
      return capability.status === 'failed'
        ? { kind: 'not-completed' }
        : { kind: 'done', outcome: 'processing', order: null };
  }
}

/** A state the mockup does not draw, in its order-card grammar: the heading, one paragraph, an optional charcoal action. */
function StateCard(props: {
  readonly title: string;
  readonly children: ComponentChildren;
  readonly action?: { readonly label: string; readonly onClick: () => void };
  readonly alert?: boolean;
}) {
  return (
    <section
      class="surface-card order-card"
      aria-labelledby="payStateTitle"
      role={props.alert ? 'alert' : undefined}
    >
      <h1 class="order-heading" id="payStateTitle">
        {props.title}
      </h1>
      <p class="order-privacy-note pay-state-body">{props.children}</p>
      {props.action !== undefined && (
        <button type="button" class="btn-charcoal-48" onClick={props.action.onClick}>
          {props.action.label}
        </button>
      )}
    </section>
  );
}

function FailedCard(props: {
  readonly failure: FailureLike;
  readonly locale: UiLocale;
  readonly onRetry: () => void;
}) {
  const message = problemMessage(props.failure, props.locale);
  if (message === null) return null;
  const retry = (message.action === 'retry' || message.action === 'refresh') && message.actionLabel !== null;
  const title =
    message.copyKeys?.title === undefined
      ? message.title
      : copyString(props.locale, message.copyKeys.title as CopyKey);
  const body =
    message.copyKeys === null ? message.body : copyString(props.locale, message.copyKeys.body as CopyKey);
  return (
    <StateCard
      title={title}
      alert
      {...(retry ? { action: { label: message.actionLabel ?? '', onClick: props.onRetry } } : {})}
    >
      {body}
    </StateCard>
  );
}

/**
 * ADR-S-T8-04: the shell without a valid `/runtime-config.js` knows no API origin rules, payment key or legal links, so it never boots;
 * its main shows the transport-failure card (the shared network message), whose retry reloads the page and fetches the file again.
 */
export function PayUnconfigured(props: { readonly locale: UiLocale }) {
  return <FailedCard failure={{ kind: 'network' }} locale={props.locale} onRetry={() => location.reload()} />;
}

/** The calm 24 h link countdown (mockup `.ttl-pill-calm`, ux/01 Block 1): mono, never red, never announced (aria-live off). */
function TtlPill(props: {
  readonly expiresAt: string;
  readonly locale: UiLocale;
  readonly onExpired: () => void;
}) {
  const [left, setLeft] = useState(() => secondsLeft(props.expiresAt, Date.now()));
  const expired = useRef(props.onExpired);
  expired.current = props.onExpired;
  useEffect(() => {
    const timer = setInterval(() => {
      const next = secondsLeft(props.expiresAt, Date.now());
      setLeft(next);
      if (next === 0) {
        clearInterval(timer);
        expired.current();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [props.expiresAt]);
  const ui = PAY_UI[props.locale];
  return (
    <span class="ttl-pill-calm" id="payTtlPill" aria-live="off" title={ui.ttlHint}>
      <span class="visually-hidden">{ui.ttlLabel} </span>
      <span aria-hidden="true">{'⏱\u00a0'}</span>
      <time dateTime={`PT${String(left)}S`}>{clock(left)}</time>
    </span>
  );
}

type PayPhase = 'idle' | 'working' | 'confirming';
/** The calm amber lines in the payment card: a changed order, or a payment outcome that is not the decline sheet (R3a MED-2). */
type Notice = 'changed' | 'incomplete' | 'refused' | 'unconfirmed';

/** A payment outcome that is not settled and not the decline sheet, as the line the parent reads (never Stripe's own message). */
function noticeOf(
  outcome: Exclude<PaymentOutcome, { kind: 'succeeded' | 'processing' | 'declined' }>,
): Notice {
  if (outcome.kind === 'unconfirmed') return 'unconfirmed';
  return outcome.reason === 'authentication' || outcome.reason === 'validation' ? 'incomplete' : 'refused';
}

/** The mockup's `pulseAmber`: the helper line, a smooth scroll to the row (instant under reduced motion), and the 600 ms amber ring. */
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

function Checkout(p: {
  readonly order: PayOrder;
  readonly changed: boolean;
  readonly locale: UiLocale;
  readonly props: PayAppProps;
  readonly confirmSent: { current: boolean };
  readonly onChanged: () => void;
  readonly onGone: (error: unknown) => void;
  readonly onDone: (outcome: Done) => void;
}) {
  const { order, locale, props } = p;
  const m = PAY_TEXT[locale];
  const ui = PAY_UI[locale];
  const [order0, setOrder] = useState(order);
  const [ticks, setTicks] = useState<Ticks>({});
  const [generation, setGeneration] = useState(0);
  const [guardianName, setGuardianName] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [helper, setHelper] = useState<string | null>(null);
  const [phase, setPhase] = useState<PayPhase>('idle');
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [notice, setNotice] = useState<Notice | null>(p.changed ? 'changed' : null);
  const [decline, setDecline] = useState(false);
  const [paymentUi, setPaymentUi] = useState<'mounting' | 'ready' | 'unavailable'>('mounting');
  const slot = useRef<HTMLDivElement>(null);
  const payButton = useRef<HTMLButtonElement>(null);
  const session = useRef<PaymentUiSession | null>(null);
  const started = useRef(false);

  const keys: readonly CopyKey[] = order0.requires_guardian ? [...WAIVERS, GUARDIAN] : WAIVERS;
  const nameOk = guardianName.trim().length >= 2;
  const emailOk = EMAIL.test(guardianEmail.trim());

  // the confirmations bind the text in the language shown: a language switch asks for them again (the boxes remount unticked)
  const boxKey = `${locale}:${String(generation)}`;
  useEffect(() => {
    setTicks({});
  }, [locale]);

  useEffect(() => {
    let live = true;
    const target = slot.current;
    if (target === null) return;
    props
      .payments()
      .then((port) => port.mount(target, { locale, amountCents: order0.totals.gross_eur_cents }))
      .then(
        (mounted) => {
          if (!live) {
            mounted.destroy();
            return;
          }
          session.current = mounted;
          setPaymentUi('ready');
        },
        () => {
          if (live) setPaymentUi('unavailable');
        },
      );
    return () => {
      live = false;
      session.current?.destroy();
      session.current = null;
    };
    // mounted once per order; the language is passed on through setLocale below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    session.current?.setLocale(locale);
  }, [locale]);

  /** The mockup's `attemptParentPayment` order: box 1, box 2, then (a minor) name, email, the guardian box. */
  const firstMissing = (): {
    readonly row: string;
    readonly focus: string;
    readonly message: string;
  } | null => {
    for (const [i, key] of WAIVERS.entries())
      if (ticks[key] !== true)
        return { row: `payConsentRow${String(i + 1)}`, focus: boxId(key), message: ui.helper };
    if (order0.requires_guardian) {
      if (!nameOk)
        return { row: 'payGuardianCard', focus: 'pay-guardian-name', message: m.helperGuardianName };
      if (!emailOk)
        return { row: 'payGuardianCard', focus: 'pay-guardian-email', message: m.helperGuardianEmail };
      if (ticks[GUARDIAN] !== true)
        return { row: 'payGuardianCard', focus: boxId(GUARDIAN), message: m.helperGuardianBox };
    }
    return null;
  };

  const pay = async (): Promise<void> => {
    if (phase !== 'idle') return;
    setHelper(null);
    const missing = firstMissing();
    if (missing !== null) {
      setHelper(missing.message);
      pulseAmber(document.getElementById(missing.row));
      document.getElementById(missing.focus)?.focus({ preventScroll: true });
      return;
    }
    const payment = session.current;
    if (payment === null) return;
    setFailure(null);
    setNotice(null);
    setPhase('working');
    try {
      const valid = await payment.validate();
      if (!valid.ok) {
        setPhase('idle');
        return;
      }
      if (!started.current) {
        started.current = true;
        props.onCheckoutStarted(locale);
      }
      const guardian: Guardian | undefined = order0.requires_guardian
        ? { name: guardianName.trim(), email: guardianEmail.trim() }
        : undefined;
      const result = await props.api.checkout({
        locale,
        priced_sha256: order0.priced_sha256,
        attestations: attestationsFor(locale, keys),
        ...(guardian === undefined ? {} : { guardian }),
        idempotency_key: crypto.randomUUID(),
      });
      if (result.payment_intent_client_secret === null) throw new Error('no client secret');
      setPhase('confirming');
      p.confirmSent.current = true;
      const outcome = await payment.confirm(result.payment_intent_client_secret);
      if (outcome.kind === 'succeeded' || outcome.kind === 'processing') {
        p.onDone(outcome.kind);
        return;
      }
      setPhase('idle');
      if (outcome.kind === 'declined') setDecline(true);
      else setNotice(noticeOf(outcome));
    } catch (error) {
      setPhase('idle');
      if (goneReason(error) !== null) {
        p.onGone(error);
        return;
      }
      if (isPaymentInProgress(error)) {
        p.onDone('processing');
        return;
      }
      const change = priceChangeOf(error);
      if (change !== null) {
        // a re-validated offer: render the server's new totals and ask for every confirmation again
        setOrder({ ...order0, totals: parseTotals(change.newTotals), priced_sha256: change.newPricedSha256 });
        setGeneration((g) => g + 1);
        setTicks({});
        setNotice('changed');
        return;
      }
      if (error instanceof ApiProblemError && error.code === 'STATE_CONFLICT') {
        p.onChanged();
        return;
      }
      setFailure(failureView(error));
    }
  };

  const message = failure === null ? null : problemMessage(failure, locale);
  const busy = phase !== 'idle';
  const tick = (key: CopyKey) => (checked: boolean) => {
    setTicks((current) => ({ ...current, [key]: checked }));
    if (checked) setHelper(null);
  };
  const lines: readonly (readonly [string, string])[] = [
    ...(notice === 'incomplete' ? [[ui.failedTitle, ui.failedBody] as const] : []),
    ...(notice === 'refused' ? [[ui.refusedTitle, ui.refusedBody] as const] : []),
    ...(notice === 'unconfirmed' ? [[ui.unconfirmedTitle, ui.unconfirmedBody] as const] : []),
    ...(paymentUi === 'unavailable'
      ? [[ui.unavailableTitle, p.confirmSent.current ? ui.unavailableBodyRetry : ui.unavailableBody] as const]
      : []),
    ...(message === null
      ? []
      : [
          [
            message.copyKeys?.title === undefined
              ? message.title
              : copyString(locale, message.copyKeys.title as CopyKey),
            message.copyKeys === null ? message.body : copyString(locale, message.copyKeys.body as CopyKey),
          ] as const,
        ]),
  ];

  return (
    <div id="payPreCheckoutFlow">
      <OrderSummary order={order0} locale={locale} />

      {/* BLOCK 5: the mandatory un-prechecked confirmations (48 px tap targets, charcoal) */}
      <section class="consent-section" aria-label="Legal confirmations">
        <h2 class="block-heading" id="consentSectionTitle">
          {m.consentTitle}
        </h2>
        {notice === 'changed' && (
          <div class="forgiving-alert" role="status">
            {ui.orderChanged}
          </div>
        )}
        {WAIVERS.map((key, i) => (
          <ConsentCard
            key={`${boxKey}:${key}`}
            rowId={`payConsentRow${String(i + 1)}`}
            id={boxId(key)}
            variant={i === 1 ? 'tinted' : 'plain'}
            onChange={tick(key)}
          >
            {copyString(locale, key)}
          </ConsentCard>
        ))}
        {order0.requires_guardian && (
          <div class="guardian-card" id="payGuardianCard">
            <div class="guardian-card-head">
              <span class="mono-tag-amber">{m.guardianTag}</span>
              <span class="guardian-law-mono">{m.guardianLaw}</span>
            </div>
            <div class="field-stack">
              <div class="field-group">
                <label class="field-label" for="pay-guardian-name" id="payGuardianNameLabel">
                  {copyString(locale, 'checkout.guardian.name_label')}
                </label>
                <input
                  type="text"
                  class="field-input"
                  id="pay-guardian-name"
                  autoComplete="name"
                  placeholder={m.guardianNamePh}
                  maxLength={200}
                  value={guardianName}
                  aria-invalid={helper === m.helperGuardianName ? true : undefined}
                  aria-describedby="payForgivingHelper"
                  onInput={(e) => setGuardianName(e.currentTarget.value)}
                />
              </div>
              <div class="field-group">
                <label class="field-label" for="pay-guardian-email" id="payGuardianEmailLabel">
                  {copyString(locale, 'checkout.guardian.email_label')}
                </label>
                <input
                  type="email"
                  class="field-input"
                  id="pay-guardian-email"
                  autoComplete="email"
                  placeholder={m.guardianEmailPh}
                  maxLength={254}
                  value={guardianEmail}
                  aria-invalid={helper === m.helperGuardianEmail ? true : undefined}
                  aria-describedby="payForgivingHelper"
                  onInput={(e) => setGuardianEmail(e.currentTarget.value)}
                />
              </div>
            </div>
            <ConsentCard
              key={`${boxKey}:${GUARDIAN}`}
              rowId="payConsentRow3"
              id={boxId(GUARDIAN)}
              variant="embedded"
              onChange={tick(GUARDIAN)}
            >
              {renderCopyString(
                locale,
                GUARDIAN,
                { student_full_name: order0.student_full_name },
                { escape: 'none' },
              )}
            </ConsentCard>
          </div>
        )}
      </section>

      {/* Calm forgiving helper (always in the DOM, so the live region announces the line when it appears) */}
      <div class="forgiving-alert" id="payForgivingHelper" role="status" hidden={helper === null}>
        {helper}
      </div>

      {/* BLOCK 6: payment execution. PORT: the Payment Element (Stripe, or the local stand-in) takes the place of the mockup's sample
          card fields; the mockup's sample Apple/Google Pay buttons and their divider are not built (wallets are inside the Element) */}
      <section class="surface-card payment-card" aria-label={ui.paymentHeading}>
        <div ref={slot} class="pay-element-slot" aria-busy={paymentUi === 'mounting' ? true : undefined} />
        {lines.map(([title, body]) => (
          <div key={title} class="forgiving-alert pay-notice" role="alert">
            <strong class="pay-notice-title">{title}</strong> {body}
          </div>
        ))}

        {/* SOLE ACCESSIBLE EMBER CTA */}
        <button
          ref={payButton}
          type="button"
          class="btn-ember-pay"
          id="paySubmitBtn"
          data-cta="primary"
          aria-busy={busy ? true : undefined}
          aria-disabled={paymentUi !== 'ready' ? true : undefined}
          aria-describedby="payForgivingHelper"
          onClick={() => void pay()}
        >
          <span id="paySubmitLabel">
            {phase === 'confirming'
              ? ui.confirming
              : renderCopyString(
                  locale,
                  'parent.pay.cta',
                  {
                    total_eur: eurAmount(order0.totals.gross_eur_cents),
                    approx_azn: order0.totals.approx_azn,
                  },
                  { escape: 'none' },
                )}
          </span>
        </button>

        <div class="pay-card-foot">
          <span class="pay-stripe-note" id="payStripeNote">
            {m.stripeNote}
          </span>
        </div>
      </section>

      {/* Bottom concierge card. PORT: the mockup's WhatsApp number is sample data (WhatsApp is dropped scope, flagged): the button is
          the real support email */}
      <footer class="concierge-card">
        <div>
          <strong class="concierge-title" id="conciergeTitle">
            {m.conciergeTitle}
          </strong>
          <p class="concierge-desc" id="conciergeDesc">
            {m.conciergeDesc}
          </p>
        </div>
        <a href={`mailto:${SUPPORT_EMAIL}`} class="btn-outline-48" id="conciergeWhatsappBtn">
          {SUPPORT_EMAIL}
        </a>
      </footer>

      {decline && (
        <DeclineSheet
          locale={locale}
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
            session.current?.reset();
            setDecline(false);
            slot.current?.scrollIntoView({ block: 'center' });
            (slot.current?.querySelector<HTMLElement>('input, iframe') ?? payButton.current)?.focus({
              preventScroll: true,
            });
          }}
        />
      )}
    </div>
  );
}

const boxId = (key: string): string => `pay-${key.replaceAll('.', '-')}`;

/**
 * The mockup's consent card (`label.consent-card` > 48 px tap span > hidden native checkbox + drawn box, then the text), with the
 * invariants of ui-tokens `ConsentCheckbox` (ENG-T7 1.1 item 2, legal/01 VÕS § 53(4) p 7¹): it owns its state, which starts `false` on
 * every mount and no prop can set; `autocomplete="off"` keeps the browser from restoring a tick; `data-consent` is what the first-paint
 * check (tests/e2e-web/support/consent.ts) watches. Re-consent = remount with a new `key`.
 */
function ConsentCard(props: {
  readonly rowId: string;
  readonly id: string;
  readonly variant: 'plain' | 'tinted' | 'embedded';
  readonly onChange: (checked: boolean) => void;
  readonly children: ComponentChildren;
}) {
  const [checked, setChecked] = useState(false);
  // H-5 (same contract as web-app ConsentRow): the answer dies with the box instance; every mount reports `false` before the first paint
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
  useLayoutEffect(() => props.onChange(false), []);
  const variant =
    props.variant === 'tinted'
      ? ' consent-card-tinted'
      : props.variant === 'embedded'
        ? ' consent-card-embedded'
        : '';
  return (
    <label class={`consent-card${variant}`} id={props.rowId}>
      <span class="consent-tap-48">
        <input
          type="checkbox"
          class="consent-input"
          id={props.id}
          data-consent=""
          autoComplete="off"
          checked={checked}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            setChecked(next);
            props.onChange(next);
          }}
        />
        <span class="consent-box" aria-hidden="true" />
      </span>
      <span class="consent-text">{props.children}</span>
    </label>
  );
}

/**
 * The AZ bank soft-decline bottom sheet (mockup `.sheet-backdrop`), opened by a `declined` outcome on the six ux/01 codes. TEXT: the
 * title and tips are COPY-U1 verbatim (one tips string; the mockup's two titled checks have no COPY-U1 keys, so the string fills the
 * first check), the tag, intro and actions are the mockup's. Behaviour as the mockup's (Escape, backdrop tap, close button), plus the
 * a11y the mockup lacks: focus moves into the sheet, Tab stays inside it, and focus returns to the Pay button on close.
 */
function DeclineSheet(props: {
  readonly locale: UiLocale;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly onOtherCard: () => void;
}) {
  const m = PAY_TEXT[props.locale];
  const ui = PAY_UI[props.locale];
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;

  useLayoutEffect(() => {
    close.current?.focus();
    const keydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose.current();
        return;
      }
      if (event.key !== 'Tab' || panel.current === null) return;
      const focusable = [...panel.current.querySelectorAll<HTMLElement>('button, a[href]')];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    // R3b N-6: the page behind the sheet does not scroll while it is open (CSSOM, not a style attribute: CSP style-src 'self')
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', keydown);
      document.body.style.overflow = overflow;
    };
  }, []);

  return (
    <div
      class="sheet-backdrop"
      id="payDeclineSheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="declineSheetTitle"
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div class="sheet-panel" ref={panel}>
        <div class="sheet-amber-head">
          <div>
            <span class="mono-tag-amber" id="declineSheetTag">
              {m.declineTag}
            </span>
            <h2 class="sheet-title" id="declineSheetTitle">
              {copyString(props.locale, 'parent.pay.decline_title')}
            </h2>
          </div>
          <button
            ref={close}
            type="button"
            class="sheet-close-btn"
            aria-label={ui.close}
            onClick={props.onClose}
          >
            ✕
          </button>
        </div>
        <div class="sheet-body">
          <p class="sheet-intro" id="declineSheetIntro">
            {m.declineIntro}
          </p>
          <ul class="sheet-checks">
            <li>
              <span>{copyString(props.locale, 'parent.pay.decline_tips')}</span>
            </li>
          </ul>
          <div class="sheet-actions">
            <button type="button" class="btn-charcoal-48" id="declineRetryBtn" onClick={props.onRetry}>
              {m.declineRetry}
            </button>
            <button type="button" class="btn-outline-48" id="declineOtherCardBtn" onClick={props.onOtherCard}>
              {m.declineOther}
            </button>
            <a href={`mailto:${SUPPORT_EMAIL}`} class="btn-ghost-48" id="declineWhatsappBtn">
              {SUPPORT_EMAIL}
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The mockup's paid view (`.paid-view`): the emerald hero, the receipt card, then (once the server says PAID) the Parent Pulse. */
function PaidView(props: {
  readonly tone: 'paid' | 'processing';
  readonly title: string;
  readonly sub: string;
  readonly order: PayOrder | null;
  readonly locale: UiLocale;
  readonly children?: ComponentChildren;
}) {
  const m = PAY_TEXT[props.locale];
  const ui = PAY_UI[props.locale];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const processing = props.tone === 'processing';
  return (
    <section class="paid-view" id="payOrderPaidView" aria-labelledby="paidTitle">
      {/* PORT: the processing state (no mockup) is the same hero in the mockup's amber */}
      <div class={processing ? 'paid-hero-emerald paid-hero-amber' : 'paid-hero-emerald'}>
        <span class="paid-check-circle" aria-hidden="true">
          {processing ? '…' : '✓'}
        </span>
        <div>
          <h1 class="paid-title" id="paidTitle" ref={heading} tabIndex={-1}>
            {props.title}
          </h1>
          <p class="paid-sub" id="paidSub" role={processing ? 'status' : undefined}>
            {props.sub}
          </p>
        </div>
      </div>

      {props.order !== null && (
        <div class="surface-card paid-summary-card" id="paidReceiptBox">
          <div class="ledger-row">
            <span>{ui.receiptOrder}</span>
            <strong class="mono-num">{props.order.order_ref}</strong>
          </div>
          <div class="ledger-row">
            <span>{m.studentRow}</span>
            <strong>{props.order.student_full_name}</strong>
          </div>
          <div class="ledger-row">
            <span>{m.amountRow}</span>
            <strong class="mono-num">
              {eur(props.order.totals.gross_eur_cents)} (≈ {String(props.order.totals.approx_azn)} AZN)
            </strong>
          </div>
        </div>
      )}
      {props.children}
    </section>
  );
}

/**
 * ORDER_PAID or a bank still confirming. With the token in memory the page reads `POST /pay/status` (T7 M-0.2a) with backoff: PAID
 * turns a processing screen into the paid one and opens the Parent Pulse (only once the server has settled the order: the Pulse's
 * single-use cookie is minted for a paid order); EXPIRED means the payment never settled. A redirect return holds no token: it stays on
 * the processing screen and the receipt email confirms.
 */
function Settled(props: {
  readonly outcome: Done;
  readonly order: PayOrder | null;
  readonly locale: UiLocale;
  readonly api: PayApi;
  readonly client: ApiClient;
  readonly token: (() => string) | null;
  readonly backoffMs: readonly number[];
  readonly onNotCompleted: () => void;
}) {
  const m = PAY_TEXT[props.locale];
  const ui = PAY_UI[props.locale];
  const [serverPaid, setServerPaid] = useState(false);
  const notCompleted = useRef(props.onNotCompleted);
  notCompleted.current = props.onNotCompleted;
  const [pulse] = useState(() => (props.token === null ? null : parentPulseApi(props.client, props.token)));

  useEffect(() => {
    if (props.token === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (attempt: number): void => {
      const wait = props.backoffMs[attempt];
      if (wait === undefined) return; // the bank is slow: the screen stays as it is, the receipt email follows
      timer = setTimeout(() => {
        props.api.status().then(
          (status) => {
            if (!live) return;
            if (status.state === 'PAID') setServerPaid(true);
            else if (status.state === 'EXPIRED') notCompleted.current();
            else poll(attempt + 1);
          },
          (error: unknown) => {
            if (!live) return;
            // a 410 / 404 here would be the same dead link; anything else (rate limit, network) waits for the next, longer step
            if (goneReason(error) === 'paid') setServerPaid(true);
            else poll(attempt + 1);
          },
        );
      }, wait);
    };
    poll(0);
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
    // one poll loop per settled screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const paid = props.outcome === 'succeeded' || serverPaid;
  return (
    <PaidView
      key={paid ? 'paid' : 'processing'}
      tone={paid ? 'paid' : 'processing'}
      title={paid ? m.paidTitle : ui.processingTitle}
      sub={paid ? ui.paidBody : ui.processingBody}
      order={props.order}
      locale={props.locale}
    >
      {serverPaid && pulse !== null && <Pulse api={pulse} locale={props.locale} />}
    </PaidView>
  );
}
