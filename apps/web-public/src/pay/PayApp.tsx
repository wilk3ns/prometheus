import { ApiProblemError, failureView, priceChangeOf, type ApiClient } from '@prometheus/api-client';
import { ENTRIES, copyString, renderCopyString, type CopyKey } from '@prometheus/copy/strings';
import type { Attestation, Guardian } from '@prometheus/contracts';
import { ParentPulse, parentPulseApi } from '@prometheus/feedback-whisper';
import {
  Button,
  ConsentCheckbox,
  Dialog,
  ErrorState,
  InlineStatus,
  LanguageSwitch,
  TextField,
  type UiLocale,
} from '@prometheus/ui-tokens/primitives';
import { problemMessage, type FailureLike } from '@prometheus/ui-tokens/problem';
import wordmark from '@prometheus/ui-tokens/logos/prometheus-wordmark-light.svg?url';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PayApi, PayOrder } from './api';
import { parseTotals } from './api';
import type { PayCapability } from './capability';
import { PAY_UI } from './copy';
import { clock, eurAmount, eur, secondsLeft } from './format';
import { OrderSummary } from './OrderSummary';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from './payment-ui-port';
import styles from './pay.module.css';

/**
 * The parent payment page (UX-01, ux/01 §2): resolve the capability, show the server's order, take the un-prechecked confirmations, pay
 * through the `PaymentUiPort`, then the ORDER_PAID confirmation with the Parent Pulse. The money on screen is always the server's
 * (ADR-S-T7-04); a changed order (409) is re-resolved and every confirmation must be given again (the boxes remount unticked, R2 NIT-C).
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
  /** Absolute links of the public site (terms, privacy, refund policy) per locale. */
  readonly legalHref: (locale: UiLocale, page: 'terms' | 'privacy' | 'refundPolicy') => string;
  readonly initialLocale: UiLocale;
}

type Screen =
  | { readonly kind: 'loading' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'failed'; readonly failure: FailureLike }
  | { readonly kind: 'ready'; readonly order: PayOrder; readonly changed: boolean }
  | {
      readonly kind: 'done';
      readonly outcome: 'succeeded' | 'processing';
      /** Absent after a redirect return: the page no longer holds the order (or the token). */
      readonly order: PayOrder | null;
    }
  | { readonly kind: 'returned-failed' };

/** The boxes of GR-LEG-005 (apps/core commerce copy-bound.ts): both waivers always, the guardian authorisation for a minor. */
const WAIVERS = ['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const;
const GUARDIAN: CopyKey = 'checkout.guardian.checkbox';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Ticks = Readonly<Record<string, boolean>>;

/** The attestations to send: each ticked key with the SHA-256 of the exact `locale` text shown (the server re-derives and compares). */
export function attestationsFor(locale: UiLocale, keys: readonly CopyKey[]): Attestation[] {
  return keys.map((key) => {
    const entry = ENTRIES[key];
    if (entry === undefined) throw new Error(`unknown copy key ${key}`);
    return { copy_key: key, copy_sha256: entry.sha256[locale] };
  });
}

export function PayApp(props: PayAppProps) {
  const [locale, setLocale] = useState<UiLocale>(props.initialLocale);
  const [screen, setScreen] = useState<Screen>(() => initialScreen(props.capability));
  const ui = PAY_UI[locale];

  const resolve = (changed: boolean): void => {
    props.api.resolve().then(
      (order) => {
        setScreen({ kind: 'ready', order, changed });
      },
      (error: unknown) => {
        if (isGone(error)) setScreen({ kind: 'gone' });
        else setScreen({ kind: 'failed', failure: failureView(error) });
      },
    );
  };

  useEffect(() => {
    if (props.capability.kind !== 'token') return;
    props.api.resolve().then(
      (order) => {
        if (order.locale_default !== null) switchLocale(order.locale_default);
        props.onResolved();
        setScreen({ kind: 'ready', order, changed: false });
      },
      (error: unknown) => {
        setScreen(isGone(error) ? { kind: 'gone' } : { kind: 'failed', failure: failureView(error) });
      },
    );
    // the capability never changes for the life of the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function switchLocale(next: UiLocale): void {
    setLocale(next);
    props.onLocale(next);
  }

  useEffect(() => {
    document.title = PAY_UI[locale].pageTitle;
  }, [locale]);

  return (
    <>
      <a class={styles['skip']} href="#pay-main">
        {ui.skip}
      </a>
      <header class={styles['header']}>
        <div class={styles['headerInner']}>
          <img class={styles['wordmark']} src={wordmark} alt="Prometheus" width="118" height="25" />
          <LanguageSwitch current={locale} onSelect={switchLocale} />
        </div>
        <div class={styles['subbar']}>
          <div class={styles['subbarInner']}>
            <span class={styles['entity']}>{ui.entity}</span>
            {screen.kind === 'ready' && (
              <TtlPill
                expiresAt={screen.order.expires_at}
                locale={locale}
                onExpired={() => setScreen({ kind: 'gone' })}
              />
            )}
          </div>
        </div>
      </header>
      <main id="pay-main" tabIndex={-1} class={styles['main']}>
        {screen.kind === 'loading' && (
          <p class={styles['loading']} role="status">
            {ui.loading}
          </p>
        )}
        {screen.kind === 'missing' && (
          <section class={styles['card']}>
            <h1 class={styles['title']}>{ui.missingTitle}</h1>
            <p class={styles['lead']}>{ui.missingBody}</p>
          </section>
        )}
        {screen.kind === 'gone' && (
          <section class={styles['card']}>
            <h1 class={styles['title']}>{ui.goneTitle}</h1>
            <p class={styles['lead']}>{copyString(locale, 'parent.pay.expired')}</p>
          </section>
        )}
        {screen.kind === 'failed' && (
          <FailedScreen failure={screen.failure} locale={locale} onRetry={() => resolve(false)} />
        )}
        {screen.kind === 'returned-failed' && (
          <section class={styles['card']}>
            <h1 class={styles['title']}>{ui.failedTitle}</h1>
            <p class={styles['lead']}>{ui.missingBody}</p>
          </section>
        )}
        {screen.kind === 'ready' && (
          <Checkout
            key={screen.order.priced_sha256}
            order={screen.order}
            changed={screen.changed}
            locale={locale}
            props={props}
            onChanged={() => resolve(true)}
            onGone={() => setScreen({ kind: 'gone' })}
            onDone={(outcome) => setScreen({ kind: 'done', outcome, order: screen.order })}
          />
        )}
        {screen.kind === 'done' && (
          <Done
            outcome={screen.outcome}
            order={screen.order}
            locale={locale}
            client={props.client}
            token={props.capability.kind === 'token' ? props.token : null}
          />
        )}
        <footer class={styles['footer']}>
          <nav aria-label={ui.legalNav}>
            <ul class={styles['legalLinks']} role="list">
              {(['terms', 'privacy', 'refundPolicy'] as const).map((page) => (
                <li key={page}>
                  {/* a new tab (R3a MED-6): pay. is no-store and holds the token only in memory, so leaving the tab would lose the order and every tick */}
                  <a
                    class={styles['legalLink']}
                    href={props.legalHref(locale, page)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {ui[page]}
                    <span class={styles['visuallyHidden']}> {ui.newTab}</span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <p class={styles['disclaimer']}>{copyString(locale, 'footer.legal.disclaimer')}</p>
        </footer>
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
        ? { kind: 'returned-failed' }
        : { kind: 'done', outcome: 'processing', order: null };
  }
}

const isGone = (error: unknown): boolean =>
  error instanceof ApiProblemError && (error.status === 410 || error.code === 'LINK_GONE');

/**
 * core PayService.checkoutOnce refuses a second checkout while the order's PaymentIntent is processing or has succeeded (409
 * STATE_CONFLICT, detail `PAYMENT_IN_PROGRESS: ...`): the bank is settling, so it is the processing state, not "the order changed" (R3a MED-2).
 * [ASSUMPTION] the detail prefix is the signal until core states it as a contract field (UPSTREAM to builder).
 */
export const isPaymentInProgress = (error: unknown): boolean =>
  error instanceof ApiProblemError &&
  error.code === 'STATE_CONFLICT' &&
  (error.problem.detail?.startsWith('PAYMENT_IN_PROGRESS') ?? false);

function FailedScreen(props: {
  readonly failure: FailureLike;
  readonly locale: UiLocale;
  readonly onRetry: () => void;
}) {
  const message = problemMessage(props.failure, props.locale);
  if (message === null) return null;
  const retry = message.action === 'retry' || message.action === 'refresh';
  const regulatedTitle = message.copyKeys?.title;
  return (
    <ErrorState
      message={message}
      {...(retry ? { onAction: props.onRetry } : {})}
      {...(regulatedTitle === undefined
        ? {}
        : { title: copyString(props.locale, regulatedTitle as CopyKey) })}
    >
      {message.copyKeys === null ? message.body : copyString(props.locale, message.copyKeys.body as CopyKey)}
    </ErrorState>
  );
}

/** The calm 24 h link countdown (ux/01 Block 1): mono, Stone-100, never red, never announced. */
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
    <span class={styles['ttl']} title={ui.ttlHint}>
      <span class={styles['visuallyHidden']}>{ui.ttlLabel} </span>
      <span aria-hidden="true">⏱ </span>
      <time dateTime={`PT${String(left)}S`}>{clock(left)}</time>
    </span>
  );
}

type PayPhase = 'idle' | 'working' | 'confirming';
/** The inline lines above the Pay button: a changed order, or a payment outcome that is not the decline drawer (R3a MED-2). */
type Notice = 'changed' | 'incomplete' | 'refused' | 'unconfirmed';

/** A payment outcome that is not settled and not the decline drawer, as the line the parent reads (never Stripe's own message). */
function noticeOf(
  outcome: Exclude<PaymentOutcome, { kind: 'succeeded' | 'processing' | 'declined' }>,
): Notice {
  if (outcome.kind === 'unconfirmed') return 'unconfirmed';
  return outcome.reason === 'authentication' || outcome.reason === 'validation' ? 'incomplete' : 'refused';
}

function Checkout(p: {
  readonly order: PayOrder;
  readonly changed: boolean;
  readonly locale: UiLocale;
  readonly props: PayAppProps;
  readonly onChanged: () => void;
  readonly onGone: () => void;
  readonly onDone: (outcome: 'succeeded' | 'processing') => void;
}) {
  const { order, locale, props } = p;
  const ui = PAY_UI[locale];
  const [order0, setOrder] = useState(order);
  const [ticks, setTicks] = useState<Ticks>({});
  const [generation, setGeneration] = useState(0);
  const [guardianName, setGuardianName] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const [nudge, setNudge] = useState<string | null>(null);
  const [phase, setPhase] = useState<PayPhase>('idle');
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [notice, setNotice] = useState<Notice | null>(p.changed ? 'changed' : null);
  const [decline, setDecline] = useState(false);
  const [paymentUi, setPaymentUi] = useState<'mounting' | 'ready' | 'unavailable'>('mounting');
  const slot = useRef<HTMLDivElement>(null);
  const session = useRef<PaymentUiSession | null>(null);
  const started = useRef(false);

  const keys: readonly CopyKey[] = order0.requires_guardian ? [...WAIVERS, GUARDIAN] : WAIVERS;
  const nameOk = guardianName.trim().length >= 2;
  const emailOk = EMAIL.test(guardianEmail.trim());
  const ready =
    keys.every((key) => ticks[key] === true) && (!order0.requires_guardian || (nameOk && emailOk));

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

  const firstMissing = (): string | null => {
    for (const key of keys.filter((k) => k !== GUARDIAN)) if (ticks[key] !== true) return boxId(key);
    if (order0.requires_guardian) {
      if (!nameOk) return 'pay-guardian-name';
      if (!emailOk) return 'pay-guardian-email';
      if (ticks[GUARDIAN] !== true) return boxId(GUARDIAN);
    }
    return null;
  };

  const pay = async (): Promise<void> => {
    if (phase !== 'idle') return;
    const missing = firstMissing();
    if (missing !== null) {
      setShowFieldErrors(true);
      setNudge(missing);
      const field = document.getElementById(missing);
      field?.scrollIntoView({
        block: 'center',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      });
      field?.focus({ preventScroll: true });
      return;
    }
    const payment = session.current;
    if (payment === null) return;
    setNudge(null);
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
      if (isGone(error)) {
        p.onGone();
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
    if (checked && nudge === boxId(key)) setNudge(null);
  };

  return (
    <>
      <OrderSummary order={order0} locale={locale} />

      <section class={styles['consents']} aria-labelledby="pay-consents">
        <h2 id="pay-consents" class={styles['sectionHeading']}>
          {ui.consentHeading}
        </h2>
        {notice === 'changed' && <InlineStatus tone="warning">{ui.orderChanged}</InlineStatus>}
        {WAIVERS.map((key, i) => (
          <div
            key={`${boxKey}:${key}`}
            class={`${styles['consent']} ${i === 1 ? styles['consentTinted'] : ''} ${nudge === boxId(key) ? styles['nudge'] : ''}`}
          >
            <ConsentCheckbox id={boxId(key)} label={copyString(locale, key)} onChange={tick(key)} />
          </div>
        ))}
        {order0.requires_guardian && (
          <div class={styles['guardian']}>
            <h3 class={styles['guardianHeading']}>{ui.guardianHeading}</h3>
            <TextField
              id="pay-guardian-name"
              label={copyString(locale, 'checkout.guardian.name_label')}
              autoComplete="name"
              value={guardianName}
              maxLength={200}
              error={showFieldErrors && !nameOk ? ui.guardianNameError : null}
              onInput={(e) => setGuardianName(e.currentTarget.value)}
            />
            <TextField
              id="pay-guardian-email"
              type="email"
              label={copyString(locale, 'checkout.guardian.email_label')}
              autoComplete="email"
              value={guardianEmail}
              maxLength={254}
              error={showFieldErrors && !emailOk ? ui.guardianEmailError : null}
              onInput={(e) => setGuardianEmail(e.currentTarget.value)}
            />
            <div
              key={`${boxKey}:${GUARDIAN}`}
              class={`${styles['consent']} ${styles['consentEmbedded']} ${nudge === boxId(GUARDIAN) ? styles['nudge'] : ''}`}
            >
              <ConsentCheckbox
                id={boxId(GUARDIAN)}
                label={renderCopyString(
                  locale,
                  GUARDIAN,
                  { student_full_name: order0.student_full_name },
                  { escape: 'none' },
                )}
                onChange={tick(GUARDIAN)}
              />
            </div>
          </div>
        )}
      </section>

      <section class={styles['card']} aria-labelledby="pay-payment">
        <h2 id="pay-payment" class={styles['subheading']}>
          {ui.paymentHeading}
        </h2>
        <div
          ref={slot}
          class={styles['paymentSlot']}
          aria-busy={paymentUi === 'mounting' ? true : undefined}
        />
        {paymentUi === 'unavailable' && (
          <InlineStatus tone="error" title={ui.unavailableTitle}>
            {ui.unavailableBody}
          </InlineStatus>
        )}
        {notice === 'incomplete' && (
          <InlineStatus tone="warning" title={ui.failedTitle}>
            {ui.failedBody}
          </InlineStatus>
        )}
        {notice === 'refused' && (
          <InlineStatus tone="warning" title={ui.refusedTitle}>
            {ui.refusedBody}
          </InlineStatus>
        )}
        {notice === 'unconfirmed' && (
          <InlineStatus tone="warning" title={ui.unconfirmedTitle}>
            {ui.unconfirmedBody}
          </InlineStatus>
        )}
        {message !== null && (
          <InlineStatus
            tone={message.tone}
            title={
              message.copyKeys?.title === undefined
                ? message.title
                : copyString(locale, message.copyKeys.title as CopyKey)
            }
          >
            {message.copyKeys === null ? message.body : copyString(locale, message.copyKeys.body as CopyKey)}
          </InlineStatus>
        )}
        <Button
          variant="primary"
          block
          class={styles['payButton']}
          loading={busy}
          aria-disabled={!ready || paymentUi !== 'ready' ? true : undefined}
          aria-describedby="pay-helper"
          onClick={() => void pay()}
        >
          {busy && phase === 'confirming'
            ? ui.confirming
            : renderCopyString(
                locale,
                'parent.pay.cta',
                { total_eur: eurAmount(order0.totals.gross_eur_cents), approx_azn: order0.totals.approx_azn },
                { escape: 'none' },
              )}
        </Button>
        <p id="pay-helper" class={styles['helper']} role="status">
          {nudge !== null ? ui.helper : ''}
        </p>
        <p class={styles['cardNote']}>{ui.cardNote}</p>
      </section>

      <Dialog
        open={decline}
        locale={locale}
        onClose={() => setDecline(false)}
        title={copyString(locale, 'parent.pay.decline_title')}
        actions={
          <Button
            variant="ink"
            onClick={() => {
              session.current?.reset();
              setDecline(false);
            }}
          >
            {ui.declineAnotherCard}
          </Button>
        }
      >
        <p class={styles['declineTips']}>{copyString(locale, 'parent.pay.decline_tips')}</p>
      </Dialog>
    </>
  );
}

const boxId = (key: string): string => `pay-${key.replaceAll('.', '-')}`;

/** ORDER_PAID (or a bank still confirming): the receipt lines and, once paid, the Parent Pulse (docs/11 S3, zero Ember). */
function Done(props: {
  readonly outcome: 'succeeded' | 'processing';
  readonly order: PayOrder | null;
  readonly locale: UiLocale;
  readonly client: ApiClient;
  readonly token: (() => string) | null;
}) {
  const ui = PAY_UI[props.locale];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const paid = props.outcome === 'succeeded';
  const [pulse] = useState(() =>
    paid && props.token !== null ? parentPulseApi(props.client, props.token) : null,
  );
  return (
    <>
      <section
        class={`${styles['card']} ${paid ? styles['paid'] : styles['processing']}`}
        aria-labelledby="pay-done"
      >
        <h1 id="pay-done" ref={heading} tabIndex={-1} class={styles['title']}>
          {paid ? ui.paidTitle : ui.processingTitle}
        </h1>
        <p class={styles['lead']}>{paid ? ui.paidBody : ui.processingBody}</p>
        {props.order !== null && (
          <dl class={styles['receipt']}>
            <div class={styles['ledgerRow']}>
              <dt>{ui.receiptOrder}</dt>
              <dd class={styles['money']}>{props.order.order_ref}</dd>
            </div>
            <div class={styles['ledgerRow']}>
              <dt>{ui.receiptStudent}</dt>
              <dd>{props.order.student_full_name}</dd>
            </div>
            <div class={styles['ledgerRow']}>
              <dt>{ui.receiptAmount}</dt>
              <dd class={styles['money']}>
                {eur(props.order.totals.gross_eur_cents)} (≈ {String(props.order.totals.approx_azn)} AZN)
              </dd>
            </div>
          </dl>
        )}
      </section>
      {pulse !== null && <ParentPulse api={pulse} locale={props.locale} />}
    </>
  );
}
