import { ApiProblemError, failureView } from '@prometheus/api-client';
import { renderCopyString, type CopyKey } from '@prometheus/copy/strings';
import type { Guardian } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from '@prometheus/ui-tokens/payment-ui';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'preact/hooks';
import { onForget, sessionEpoch, stillCurrent } from '../forget';
import { paymentUi } from '../adapters/payment';
import { ageOn } from '../age';
import { payOrigin, siteOrigin } from '../config';
import { profileQuery } from '../data';
import { m } from '../i18n';
import { locale } from '../locale';
import {
  MATCHES_KEY,
  hasMatches,
  listMatches,
  setShortlisted,
  type MatchList,
  type MatchRow,
} from '../matches/api';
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
  listOrders,
  paymentSession,
  quoteFor,
  readOrder,
  readReferrals,
  regenerateLink,
  type CartQuote,
  type OrderListResponse,
  type OrderRead,
  type ParentLink,
} from './api';
import { attestationsFor, ConsentRow } from './ConsentRow';
import { CHECKOUT_COPY } from './copy';
import { createWithRetry, CreateStopped, HumanCheckUnavailable } from './create-attempt';
import { DeclineModal } from './DeclineModal';
import { campaignWords, quoteOffer } from './offer';
import '../portal/mb5.css';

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
 *  - 409 PRICE_CHANGED / QUOTE_EXPIRED, 403 TURNSTILE_FAILED: a fresh quote, its figures shown, every confirmation asked again (rows keyed
 *    by language + quote); a create the server asks to repeat is repeated by itself, with a fresh bot check each time (create-attempt.ts);
 * PORT changes (each named where it happens): real data; the mockup's sample Apple/Google Pay buttons, divider and "Simulate AZ bank
 * decline (QA)" link are not built (wallets live inside the Payment Element; the drawer opens on a real decline); the VAT block shows the
 * COPY-U1 string of the server's state (no QA switch); WhatsApp lines are Telegram-only studio text; no-mockup states in its language.
 */

type Payer = 'self' | 'parent';
type Phase = 'idle' | 'working' | 'confirming';
export type Notice =
  'changed' | 'expired' | 'unverified' | 'failed' | 'refused' | 'unconfirmed' | 'confirming';
/** The bot check that did not pass, as the shared presenter says it (whether the server refused the token or none could be made here). */
const UNVERIFIED: FailureLike = { status: 403, code: 'TURNSTILE_FAILED' };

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

/** An order this tab opened for a quote and has not seen closed: a retry re-confirms THIS order, never a second one (R4c H-1 / M-21). */
interface OpenOrder {
  readonly orderId: string;
  /** `null` for a fully credited order (nothing to confirm). Held in memory only, never stored or logged. */
  readonly secret: string | null;
  /**
   * A confirmation was sent for it (or it is a credit order, settled server-side): money may be moving, so no parent link may be created
   * for the quote until the server says how it ended (R4c R-1). An order never confirmed carries no money: the server may close it.
   */
  readonly confirmed: boolean;
  /** Restored from `GET /orders` after a reload or a 3DS return: its secret is asked again (`payment-session`) on the next Pay. */
  readonly restored?: true;
  /**
   * M-R (founder directive 2026-12-17): the payment provider did not answer the PaymentIntent create (`intent_state` CONFIRMING). The order
   * is STILL OPEN with no secret; the server retries the same create. The next Pay asks `payment-session` of THIS order again: never a
   * second `POST /orders`.
   */
  readonly confirming?: true;
}

/** The waits between `payment-session` asks while the server is still confirming the PaymentIntent (then the operator's next Pay asks again). */
export const INTENT_WAITS_MS = [1500, 3000, 6000] as const;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * `503 DEPENDENCY_DEGRADED` of the payment routes (apps/core `intent-minter.ts`, `checkout-service.ts`) means one of two things:
 *  - WITH `Retry-After`: a vendor read of an attached intent failed; the order is untouched and open: ask again, same order;
 *  - WITHOUT it: the provider DEFINITELY refused the create; the server CLOSED the order: it is shown closed ("not completed"), and only
 *    the payer's next Pay may open a new one (never a silent retry into a new order).
 */
export const degradedKind = (error: unknown): 'retry' | 'closed' | null =>
  error instanceof ApiProblemError && error.code === 'DEPENDENCY_DEGRADED'
    ? error.retryAfterSeconds === undefined
      ? 'closed'
      : 'retry'
    : null;
const RETRY_AFTER_CAP_MS = 10_000;

/** Asks the SAME order's PaymentIntent secret until the server has one (READY), needs none (NOT_REQUIRED) or the waits run out (CONFIRMING). */
export async function awaitIntent(
  orderId: string,
  pause: (ms: number) => Promise<void> = wait,
): Promise<{ readonly secret: string | null; readonly state: 'READY' | 'CONFIRMING' | 'NOT_REQUIRED' }> {
  // a retryable 503 (an attached intent the vendor could not read) is one more CONFIRMING answer, waited out by the server's Retry-After
  const ask = async (): Promise<{
    readonly secret: string | null;
    readonly state: 'READY' | 'CONFIRMING' | 'NOT_REQUIRED';
    readonly retryMs?: number;
  }> => {
    try {
      const s = await paymentSession(orderId);
      return { secret: s.payment_intent_client_secret, state: s.intent_state };
    } catch (error) {
      if (degradedKind(error) !== 'retry') throw error;
      const after = (error as ApiProblemError).retryAfterSeconds ?? 5;
      return { secret: null, state: 'CONFIRMING', retryMs: Math.min(after * 1000, RETRY_AFTER_CAP_MS) };
    }
  };
  let s = await ask();
  for (const ms of INTENT_WAITS_MS) {
    if (s.state !== 'CONFIRMING') break;
    await pause(Math.max(ms, s.retryMs ?? 0));
    s = await ask();
  }
  return { secret: s.secret, state: s.state };
}

/** What the parent path knows of the link of a quote: shown (a validated share URL) or existing but not displayable (R4c H-2). */
export type LinkState =
  | { readonly kind: 'shown'; readonly link: ShownLink }
  | { readonly kind: 'hidden'; readonly orderId: string };

/**
 * Per tab and applicant, keyed by quote: the self-pay order opened and the parent link minted. A remount (payer switch, back from Matches,
 * a language switch) finds them here instead of creating a second order (R4c H-1, H-2). In memory only (this origin stores nothing).
 */
const openOrders = new Map<string, OpenOrder>();
const parentLinks = new Map<string, LinkState>();
const memoKey = (quoteId: string): string => `${owner()}:${quoteId}`;
/** One parent-link Idempotency-Key per quote and language (`keyFor`). */
const keys = new Map<string, string>();
// R4c N-T: the PaymentIntent secrets and parent pay capabilities held here go with the session (sign-out empties them)
onForget(() => {
  openOrders.clear();
  parentLinks.clear();
  keys.clear();
});

/** The order behind a parent link state. */
const linkOrderId = (state: LinkState): string =>
  state.kind === 'shown' ? state.link.order_id : state.orderId;
const CLOSED: ReadonlySet<string> = new Set(['FAILED', 'CANCELLED']);

const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** A link the student can see and share: the server's answer with a share URL that passed `safeShareUrl`. */
export interface ShownLink {
  readonly order_id: string;
  readonly order_ref?: string;
  readonly share_url: string;
  readonly expires_at: string;
}

/** A parent share URL is used (shown, copied, shared, linked) only when it is exactly `{payOrigin}/p/#<43-char token>`. */
export function safeShareUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const prefix = `${payOrigin()}/p/#`;
  return value.startsWith(prefix) && SHARE_TOKEN.test(value.slice(prefix.length)) ? value : null;
}

/**
 * The parent path's reading of a `parent-link` / `regenerate` answer. An idempotent replay answers WITHOUT `share_url` (the server never
 * stores the token): the link exists but cannot be shown again, so the student is offered a replacement.
 */
export function linkStateOf(reply: Partial<Record<keyof ParentLink, unknown>>): LinkState | null {
  if (typeof reply.order_id !== 'string' || reply.order_id === '') return null;
  const url = safeShareUrl(reply.share_url);
  if (url === null || typeof reply.expires_at !== 'string' || Number.isNaN(Date.parse(reply.expires_at)))
    return { kind: 'hidden', orderId: reply.order_id };
  return {
    kind: 'shown',
    link: {
      order_id: reply.order_id,
      share_url: url,
      expires_at: reply.expires_at,
      ...(typeof reply.order_ref === 'string' ? { order_ref: reply.order_ref } : {}),
    },
  };
}

/**
 * Which refusals are answered by a fresh quote, and the notice each earns: an expired quote is not a price change (R4c M-19). 403
 * TURNSTILE_FAILED is one of them: a campaign may have started since the quote, and the new quote says whether the next create needs a bot
 * check. Each refusal stands alone: nothing here relies on which one the server checks first.
 */
export function requoteNotice(error: unknown): Notice | null {
  if (!(error instanceof ApiProblemError)) return null;
  if (error.code === 'QUOTE_EXPIRED') return 'expired';
  if (error.code === 'TURNSTILE_FAILED') return 'unverified';
  return error.code === 'PRICE_CHANGED' ? 'changed' : null;
}

/** The open CART order of the server's list, when it is an order of exactly these programmes (sorted ids). */
function openOrderOfCart(list: OrderListResponse, cartKey: readonly string[]) {
  const open = list.orders.find((o) => o.order_id === list.current_open_order_id);
  if (open === undefined || open.kind !== 'CART') return undefined;
  const items = open.items.map((i) => i.program_id).sort();
  return items.join('|') === cartKey.join('|') ? open : undefined;
}

const isCode = (error: unknown, code: string): boolean =>
  error instanceof ApiProblemError && error.code === code;

/**
 * ENG-T7 M-Q refusals the checkout states in its own words (STUDIO, data-copy-pending): a programme already paid or held by another open
 * order (409 PROGRAM_ALREADY_PURCHASED / PROGRAM_IN_OPEN_ORDER), the failed-confirmation cap (429 PAYMENT_ATTEMPTS_EXHAUSTED).
 */
export function purchaseRefusal(error: unknown, shown: UiLocale): string | null {
  if (!(error instanceof ApiProblemError)) return null;
  const copy = CHECKOUT_COPY[shown];
  if (error.code === 'PROGRAM_ALREADY_PURCHASED') return copy.alreadyPurchased;
  if (error.code === 'PROGRAM_IN_OPEN_ORDER') return copy.inOpenOrder;
  if (error.code === 'PAYMENT_ATTEMPTS_EXHAUSTED') return copy.attemptsExhausted;
  return null;
}

/** A paid order a reload (or the 3DS full-page return) lands after: its paid panel is shown again for this long. [ASSUMPTION] 1 h. */
const PAID_RECALL_MS = 60 * 60 * 1000;

/** The mockup's `formatTtl`. */
export function formatTtl(seconds: number): string {
  const s = Math.max(0, seconds);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `⏱ ${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** The bundle percentage of the server's offer (a label per offer, never a computed percentage); null for a campaign or none. */
export function offerPct(q: Parameters<typeof quoteOffer>[0]): 10 | 15 | null {
  const offer = quoteOffer(q);
  return offer.kind === 'bundle' ? offer.pct : null;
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

/**
 * T7 M-B5 (the paid program change, SWAP_DELTA): the same order memory and watch as the checkout view, for one quote paid by the student
 * on another screen. `onPaid` runs once when the server says PAID; a server close ends the order (a confirmed one says "not completed").
 */
export function useSelfPayOrder(
  quoteId: string,
  onPaid: (orderId: string) => void,
): {
  readonly selfStatus: string | undefined;
  readonly onOrderChanged: () => void;
  readonly failed: boolean;
} {
  const [, setTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const memo = memoKey(quoteId);
  const open = openOrders.get(memo);
  const watch = useOrderWatch(open?.orderId ?? null, true);
  const status = watch.data?.order_id === open?.orderId ? watch.data?.status : undefined;
  useEffect(() => {
    if (open === undefined || status === undefined) return;
    if (status === 'PAID') {
      openOrders.delete(memo);
      onPaid(open.orderId);
    } else if (CLOSED.has(status)) {
      openOrders.delete(memo);
      if (open.confirmed) setFailed(true);
      setTick((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the server's status only
  }, [status, open?.orderId]);
  return {
    selfStatus: status,
    failed,
    onOrderChanged: () => {
      setFailed(false);
      setTick((n) => n + 1);
    },
  };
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
  // R4c N-N: `checkout_started` once per checkout visit, not once per SelfPay mount (a re-quote remounts it)
  const started = useRef(false);
  const onStarted = (): void => {
    if (started.current) return;
    started.current = true;
    trackCheckoutStarted();
  };

  const profile = useQuery(profileQuery());
  const matches = useQuery({
    queryKey: MATCHES_KEY,
    queryFn: listMatches,
    retry: false,
    enabled: hasMatches(profile.data?.status),
  });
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
  const refusalText = quote.error === null ? null : failureText(failureView(quote.error));
  const purchaseLine = quote.error === null ? null : purchaseRefusal(quote.error, shown);
  const refusal = purchaseLine !== null ? { title: '', body: purchaseLine } : refusalText;
  const dob = profile.data?.dob ?? null;
  const age = dob === null ? null : ageOn(dob);
  const minor = age !== null && age < 18;
  const [requotedFrom, setRequotedFrom] = useState<number | null>(null);
  const requote = (why: Notice): void => {
    setRequotedFrom(q?.gross_eur_cents ?? null);
    setNotice(why);
    setVersion((v) => v + 1);
  };
  // a refused bot check whose fresh quote has another total is, for the payer, a price change to review
  const shownNotice: Notice | null =
    notice === 'unverified' && q !== undefined && q.gross_eur_cents !== requotedFrom ? 'changed' : notice;

  // R4c R-1 / M-22: both orders of the quote (the self-pay order this tab opened, the parent link's order) are watched HERE, whichever
  // payer card is on screen: a PAID on either path shows the paid panel, and a path the server closed is shown closed.
  const [, setMemoTick] = useState(0);
  const memoChanged = (): void => setMemoTick((n) => n + 1);
  const [linkClosed, setLinkClosed] = useState(false);
  const memo = q === undefined ? null : memoKey(q.quote_id);
  const selfOpen = memo === null ? undefined : openOrders.get(memo);
  const parentState = memo === null ? undefined : parentLinks.get(memo);
  const parentOrderId = parentState === undefined ? null : linkOrderId(parentState);
  const selfWatch = useOrderWatch(selfOpen?.orderId ?? null, paid === null);
  const parentWatch = useOrderWatch(parentOrderId, paid === null);
  const selfStatus = selfWatch.data?.order_id === selfOpen?.orderId ? selfWatch.data?.status : undefined;
  const parentStatus = parentWatch.data?.order_id === parentOrderId ? parentWatch.data?.status : undefined;
  const paidBy = (orderId: string, by: Payer): void => {
    setPaid({ orderId, by });
    void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
  };
  useEffect(() => {
    if (memo === null || selfOpen === undefined || selfStatus === undefined) return;
    if (selfStatus === 'PAID') {
      openOrders.delete(memo);
      paidBy(selfOpen.orderId, 'self');
    } else if (CLOSED.has(selfStatus)) {
      // the server closed it without a payment: only now may a new one open. An order this tab never confirmed (closed because a parent
      // link was created) carries no failed payment: it clears silently (M-22)
      openOrders.delete(memo);
      if (selfOpen.confirmed) setNotice('failed');
      memoChanged();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the server's status only
  }, [selfStatus, selfOpen?.orderId]);
  useEffect(() => {
    if (memo === null || parentOrderId === null || parentStatus === undefined) return;
    if (parentStatus === 'PAID') {
      parentLinks.delete(memo);
      paidBy(parentOrderId, 'parent');
    } else if (CLOSED.has(parentStatus)) {
      // M-22: the link's order was closed (the student paid here, or it lapsed): the link is not shown as live any more
      parentLinks.delete(memo);
      setLinkClosed(true);
      memoChanged();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the server's status only
  }, [parentStatus, parentOrderId]);
  // ENG-T7 M-Q restore (R4c H-1): after a reload, a 3DS full-page return or a way back from Matches, the server's open order of this cart is
  // resumed (the same order and PaymentIntent, or the same parent link), and a payment that has just settled shows its paid panel again
  // ENG-T8 R4: 409 PAYMENT_IN_PROGRESS on a create names a payment of ANOTHER order (since: when it was said). The list is read until that
  // order is settled; the effect below then resumes it, shows it paid, or frees the form
  const [inProgressSince, setInProgressSince] = useState<number | null>(null);
  const orders = useQuery({
    queryKey: [owner(), 'orders'],
    queryFn: ({ signal }) => listOrders(signal),
    retry: false,
    enabled: paid === null,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      inProgressSince === null ? false : watchDelay(query.state.dataUpdateCount - 1),
    refetchIntervalInBackground: false,
  });
  const onPaymentInProgress = (): void => {
    setInProgressSince(Date.now());
    void orders.refetch();
  };
  useEffect(() => {
    if (inProgressSince === null || orders.data === undefined || orders.dataUpdatedAt <= inProgressSince)
      return;
    if (orders.data.current_open_order_id !== null) return;
    setInProgressSince(null);
    void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
  }, [inProgressSince, orders.data, orders.dataUpdatedAt, queryClient]);
  /** Reads the order list again after a create whose answer was lost; true when it left an open order of this cart (resumed below). */
  const recoverOrder = async (): Promise<boolean> => {
    const { data } = await orders.refetch();
    return data !== undefined && openOrderOfCart(data, cartKey) !== undefined;
  };
  useEffect(() => {
    const list = orders.data;
    if (list === undefined || paid !== null) return;
    if (list.orders.every((o) => o.order_id !== list.current_open_order_id)) {
      const recent = list.orders.find((o) => o.kind === 'CART' && o.payment_state === 'PAID');
      if (
        matches.isSuccess &&
        shortlisted.length === 0 &&
        recent?.paid_at != null &&
        Date.now() - Date.parse(recent.paid_at) < PAID_RECALL_MS
      )
        paidBy(recent.order_id, recent.paid_by_role === 'PARENT' ? 'parent' : 'self');
      return;
    }
    const open = openOrderOfCart(list, cartKey);
    if (memo === null || open === undefined) return;
    if (open.payment_state === 'AWAITING_PARENT') {
      if (!parentLinks.has(memo)) {
        parentLinks.set(memo, { kind: 'hidden', orderId: open.order_id });
        setPayer('parent');
        memoChanged();
      }
    } else if (!openOrders.has(memo) && open.payment_state !== 'PAID') {
      openOrders.set(memo, {
        orderId: open.order_id,
        secret: null,
        confirmed: open.payment_state !== 'NOT_STARTED',
        restored: true,
      });
      memoChanged();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer and quote
  }, [orders.data, memo, matches.isSuccess]);

  /** A parent link whose order is open: paying here would close it, so Pay asks first (R4c R-1 / M-22). */
  const parentOpen = parentOrderId !== null && (parentStatus === undefined || !SETTLED.has(parentStatus));

  async function remove(row: MatchRow, undoable = true): Promise<void> {
    if (busy.has(row.match_id)) return;
    const epoch = sessionEpoch();
    setBusy((s) => new Set(s).add(row.match_id));
    try {
      const answer = await setShortlisted(row.match_id, !row.is_shortlisted);
      if (!stillCurrent(epoch)) return; // M-B5 H-7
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

  const noIntake = profile.isSuccess && !profile.isFetching && !hasMatches(profile.data.status);
  const empty = (matches.isSuccess && shortlisted.length === 0) || noIntake;
  const loadingMatches = matches.isPending && !noIntake;
  return (
    <section class="view-pane view-checkout" id="viewCheckout" aria-labelledby="viewCheckoutTitle">
      {header}

      {(loadingMatches || (shortlisted.length > 0 && quote.isPending)) && (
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
                      notice={shownNotice}
                      onNotice={setNotice}
                      onRequote={requote}
                      onStarted={onStarted}
                      selfStatus={selfStatus}
                      parentOpen={parentOpen}
                      onOrderChanged={memoChanged}
                      paymentInProgress={inProgressSince !== null}
                      onPaymentInProgress={onPaymentInProgress}
                      recoverOrder={recoverOrder}
                    />
                  )}
                </div>

                {payer === 'parent' && (
                  <ParentPath
                    key={q.quote_id}
                    quote={q}
                    notice={shownNotice}
                    onRequote={requote}
                    selfHeld={selfOpen?.confirmed === true}
                    paymentInProgress={inProgressSince !== null}
                    onPaymentInProgress={onPaymentInProgress}
                    recoverOrder={recoverOrder}
                    closed={linkClosed}
                    onChanged={() => {
                      setLinkClosed(false);
                      memoChanged();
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
  const offer = props.quote === undefined ? { kind: 'none' as const } : quoteOffer(props.quote);
  if (offer.kind === 'none') return <span class="bundle-pill-mono" id="checkoutBundlePill" hidden />;
  if (offer.kind === 'campaign') {
    const words = campaignWords(offer, MATCHES_COPY[locale.value].betaCampaign);
    return (
      <span class="bundle-pill-mono" id="checkoutBundlePill" data-copy-pending={words.pending}>
        {words.text}
      </span>
    );
  }
  return (
    <span class="bundle-pill-mono" id="checkoutBundlePill">
      {offer.kind === 'bundle' && offer.pct === 15 ? mock['cart.bundle15'] : mock['cart.bundle10']}
    </span>
  );
}

/** The mockup's "radical fee separation" ledger, every figure a field of the server's quote. */
export function Ledger(props: { readonly quote: CartQuote }) {
  const mock = m.value;
  const copy = CHECKOUT_COPY[locale.value];
  const q = props.quote;
  const offer = quoteOffer(q);
  const campaign = offer.kind === 'campaign' ? campaignWords(offer, copy.betaCampaign) : null;
  const minus = (cents: number): string => `-${eur(cents)}`;
  return (
    <div class="ledger-recessed" id="checkoutFeeLedger">
      <div class="ledger-line">
        <span>{`${mock['checkout.subtotal']} (${String(q.lines.length)})`}</span>
        <span class="mono-num">{eur(q.list_subtotal_eur_cents)}</span>
      </div>
      {/* review F-3: a discount line always carries its offer's words; a discount the server names no offer for is not drawn
          with an empty label (the totals below are the server's in any case) */}
      {q.tier1_discount_eur_cents > 0 && offer.kind !== 'none' && (
        <div class="ledger-line" data-testid="ledger-offer-line">
          {offer.kind === 'bundle' ? (
            <span>{copy.bundleDiscount(offer.pct)}</span>
          ) : (
            <span data-copy-pending={campaign?.pending}>{campaign?.text}</span>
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
export function VatBlock(props: { readonly quote: CartQuote }) {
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

/** Why the figures above are fresh ones: the first line of either path after a re-quote. */
function RequoteNote(props: { readonly notice: Notice | null }) {
  const copy = CHECKOUT_COPY[locale.value];
  if (props.notice === 'unverified') {
    const text = failureText(UNVERIFIED);
    return (
      <div class="forgiving-helper" role="status" data-copy-pending="checkout-state">
        <strong>{text?.title}</strong> {text?.body}
      </div>
    );
  }
  if (props.notice !== 'changed' && props.notice !== 'expired') return null;
  return (
    <div class="forgiving-helper" role="status" data-copy-pending="checkout-state">
      {props.notice === 'expired' ? copy.quoteExpired : copy.priceChanged}
    </div>
  );
}

/** The payment-in-progress state: a payment is with the bank, or an earlier order of the student is settling. */
function SettlingNote() {
  const copy = CHECKOUT_COPY[locale.value];
  return (
    <div class="forgiving-helper" role="status" id="checkoutSettling" data-copy-pending="checkout-state">
      <strong>{copy.settlingTitle}</strong> {copy.settlingBody}
    </div>
  );
}

/** The signal of the create a card is running: it ends when the card leaves the page or its language changes. */
function useCreateRun(shown: UiLocale): () => AbortSignal {
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), [shown]);
  return () => {
    run.current?.abort();
    run.current = new AbortController();
    return run.current.signal;
  };
}

/** A payment that did not go through: card-data errors are "card not accepted", an abandoned authentication or form "not completed". */
export function noticeOf(
  outcome: Exclude<PaymentOutcome, { kind: 'succeeded' | 'processing' | 'declined' }>,
): Notice {
  if (outcome.kind === 'unconfirmed') return 'unconfirmed';
  return outcome.reason.startsWith('card_') ? 'refused' : 'failed';
}

export interface ConsentGiven {
  readonly lang: UiLocale;
  readonly quoteId: string;
  readonly ticks: Readonly<Record<string, boolean>>;
}

/** The ticks that count for `shown` and `quoteId`: only those given to that text for that price (R4c N-S; no reset effect to race). */
export function consentTicks(
  given: ConsentGiven,
  shown: UiLocale,
  quoteId: string,
): Readonly<Record<string, boolean>> {
  return given.lang === shown && given.quoteId === quoteId ? given.ticks : {};
}

const boxId = (key: string): string => `checkout-${key.replaceAll('.', '-')}`;

export function SelfPay(props: {
  readonly quote: CartQuote;
  readonly minor: boolean;
  readonly fullName: string;
  readonly notice: Notice | null;
  readonly onNotice: (notice: Notice | null) => void;
  readonly onRequote: (why: Notice) => void;
  readonly onStarted: () => void;
  /** The server status of this quote's self-pay order, watched by the view (R4c R-1). */
  readonly selfStatus: string | undefined;
  /** A parent link of this quote is open: paying here closes it, so Pay asks first (R4c R-1 / M-22). */
  readonly parentOpen: boolean;
  /** The quote's order memory changed (an order opened or was confirmed): the view re-reads it and watches. */
  readonly onOrderChanged: () => void;
  /** The three below belong to the checkout view; a program change (SWAP_DELTA) has none of these cases. */
  readonly paymentInProgress?: boolean;
  /** The server refused the create because a payment of an earlier order is still settling (409 PAYMENT_IN_PROGRESS). */
  readonly onPaymentInProgress?: () => void;
  readonly recoverOrder?: () => Promise<boolean>;
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const q = props.quote;
  const memo = memoKey(q.quote_id);
  /** A fully credited quote (gross 0): no card form, the order settles server-side (R4c M-20). */
  const free = q.gross_eur_cents === 0;
  // R4c N-S: the confirmations bind the text in the language shown, for this quote: each tick is kept with the language and quote it was
  // given for (the same parts as the rows' key), so a switch asks again and a tick given before any effect ran is never wiped
  const [given, setGiven] = useState<ConsentGiven>({ lang: shown, quoteId: q.quote_id, ticks: {} });
  const ticks = consentTicks(given, shown, q.quote_id);
  const [closeLinkAck, setCloseLinkAck] = useState(false);
  const linkGate = props.parentOpen && !closeLinkAck;
  const [guardianName, setGuardianName] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [needGuardian, setNeedGuardian] = useState(false);
  const [helper, setHelper] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [decline, setDecline] = useState(false);
  const [paymentUiState, setPaymentUiState] = useState<'mounting' | 'ready' | 'unavailable'>('mounting');
  const [ownSettling, setSettling] = useState(false);
  const settling = ownSettling || props.paymentInProgress === true;
  const [purchase, setPurchase] = useState<string | null>(null);
  const resumed = openOrders.get(memo)?.restored === true;
  const slot = useRef<HTMLDivElement>(null);
  const checkHost = useRef<HTMLDivElement>(null);
  const startRun = useCreateRun(shown);
  const payButton = useRef<HTMLButtonElement>(null);
  const payment = useRef<PaymentUiSession | null>(null);
  const confirmSent = useRef(false);
  const guardian = props.minor || needGuardian;
  const keys: readonly CopyKey[] = guardian ? [...WAIVERS, GUARDIAN] : WAIVERS;
  const nameOk = guardianName.trim().length >= 2;
  const emailOk = EMAIL.test(guardianEmail.trim());

  useEffect(() => {
    let live = true;
    const target = slot.current;
    if (target === null) return;
    if (free) {
      setPaymentUiState('ready');
      return;
    }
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

  // the view watches the order (whichever payer card is shown); a server close ends "being confirmed" and frees the form
  useEffect(() => {
    if (props.selfStatus !== undefined && CLOSED.has(props.selfStatus)) setSettling(false);
  }, [props.selfStatus]);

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
    // M-B5 H-7: the order memory belongs to the session that paid; an answer that outlives its sign-out is never written
    const epoch = sessionEpoch();
    let orderKeyHeld: string | null = null;
    if (phase !== 'idle' || settling || linkGate) return;
    setHelper(null);
    const missing = firstMissing();
    if (missing !== null) {
      setHelper(missing.message);
      pulseAmber(document.getElementById(missing.row));
      document.getElementById(missing.focus)?.focus({ preventScroll: true });
      return;
    }
    const form = payment.current;
    if (form === null && !free) return;
    setFailure(null);
    props.onNotice(null);
    setPhase('working');
    try {
      if (form !== null && !(await form.validate()).ok) {
        setPhase('idle');
        return;
      }
      // M-B5 N-AK: the language changed while the card was checked: the boxes on screen are unticked again, so nothing is sent
      if (locale.peek() !== shown) {
        setPhase('idle');
        return;
      }
      props.onStarted();
      let open = openOrders.get(memo);
      if (open === undefined) {
        const guardianBody: Guardian | undefined = guardian
          ? { name: guardianName.trim(), email: guardianEmail.trim() }
          : undefined;
        // M-B5 N-AJ: one Idempotency-Key per quote and language until the server answers definitely: a retry after an unknown outcome
        // (no answer, 5xx, 503 with Retry-After) is the SAME create, never a second order
        const orderKey = `order:${q.quote_id}:${shown}`;
        orderKeyHeld = orderKey;
        const order = await createWithRetry({
          humanCheck: q.campaign !== null,
          host: checkHost.current ?? document.body,
          locale: shown,
          signal: startRun(),
          send: (token) =>
            createOrder(
              {
                quote_id: q.quote_id,
                locale: shown,
                attestations: attestationsFor(shown, keys),
                ...(guardianBody === undefined ? {} : { guardian: guardianBody }),
                ...(token === undefined ? {} : { turnstile_token: token }),
              },
              keyFor(orderKey),
            ),
        });
        settleOrderKey(orderKey);
        open = {
          orderId: order.order_id,
          secret: order.payment_intent_client_secret,
          confirmed: false,
          ...(order.intent_state === 'CONFIRMING' ? { confirming: true as const } : {}),
        };
        if (!stillCurrent(epoch)) return;
        openOrders.set(memo, open);
        props.onOrderChanged();
      }
      if ((open.restored === true || open.confirming === true) && open.secret === null && form !== null) {
        // a resumed order, or one whose PaymentIntent the server is still confirming (M-R): the SAME order's secret, asked again
        // (409 PAYMENT_IN_PROGRESS: it is already being paid); never a second order
        const again = await awaitIntent(open.orderId);
        if (again.state === 'CONFIRMING') {
          setPhase('idle');
          props.onNotice('confirming');
          return;
        }
        open = {
          orderId: open.orderId,
          secret: again.secret,
          confirmed: open.confirmed,
          ...(open.restored === true ? { restored: true as const } : {}),
        };
        if (!stillCurrent(epoch)) return;
        openOrders.set(memo, open);
      }
      if (!stillCurrent(epoch)) return;
      if (!open.confirmed) {
        // from here money may move (a confirmation, or a credit order settling server-side): no parent link until the server answers
        open = { ...open, confirmed: true };
        if (!stillCurrent(epoch)) return;
        openOrders.set(memo, open);
        props.onOrderChanged();
      }
      if (open.secret === null || form === null) {
        // a 100% credit order: settled server-side; the paid panel follows the server's status
        setSettling(true);
        setPhase('idle');
        return;
      }
      setPhase('confirming');
      confirmSent.current = true;
      // R4c H-1 / M-21: a retry (after a decline or an unconfirmed outcome) confirms the SAME PaymentIntent: it can never charge twice
      const outcome: PaymentOutcome = await form.confirm(open.secret);
      setPhase('idle');
      if (outcome.kind === 'succeeded' || outcome.kind === 'processing') {
        setSettling(true);
        return;
      }
      if (outcome.kind === 'declined') setDecline(true);
      else props.onNotice(noticeOf(outcome));
    } catch (error) {
      setPhase('idle');
      if (error instanceof CreateStopped) return;
      if (error instanceof HumanCheckUnavailable) {
        setPurchase(null);
        setFailure(UNVERIFIED);
        return;
      }
      // a definite answer (a 4xx refusal, or a 503 that closed the order) ends the key; an unknown outcome keeps it for the retry
      if (orderKeyHeld !== null && !isUnknownCreate(error)) settleOrderKey(orderKeyHeld);
      const why = requoteNotice(error);
      if (why !== null) {
        // a re-validated offer: a fresh quote, its figures shown, every confirmation asked again
        props.onRequote(why);
        return;
      }
      if (degradedKind(error) === 'closed') {
        // the provider refused the PaymentIntent: the server closed this order; it is shown as not completed, and nothing retries it
        if (memo !== null && openOrders.has(memo)) {
          openOrders.delete(memo);
          props.onOrderChanged();
        }
        props.onNotice('failed');
        return;
      }
      if (error instanceof ApiProblemError && error.code === 'GUARDIAN_REQUIRED') setNeedGuardian(true);
      if (isCode(error, 'PAYMENT_IN_PROGRESS')) {
        // on the create it is a payment of an earlier order (the view reads on until it settles), else of this very order
        if (orderKeyHeld !== null && props.onPaymentInProgress !== undefined) props.onPaymentInProgress();
        else setSettling(true);
        return;
      }
      // the retry of a create whose answer was lost carries a fresh token, so the server cannot replay it: the order it made is resumed
      if (isCode(error, 'IDEMPOTENCY_KEY_REUSED') && (await props.recoverOrder?.()) === true) return;
      setPurchase(purchaseRefusal(error, shown));
      setFailure(failureView(error));
    }
  };

  const text = failure === null || purchase !== null ? null : failureText(failure);
  const lines: readonly (readonly [string, string])[] = [
    ...(purchase !== null ? [['', purchase] as const] : []),
    ...(resumed && phase === 'idle' && !settling ? [[copy.resumeTitle, copy.resumeBody] as const] : []),
    ...(props.notice === 'failed' ? [[copy.payFailedTitle, copy.payFailedBody] as const] : []),
    ...(props.notice === 'refused' ? [[copy.cardRefusedTitle, copy.cardRefusedBody] as const] : []),
    ...(props.notice === 'confirming' ? [[copy.settlingTitle, copy.unconfirmedRetry] as const] : []),
    ...(props.notice === 'unconfirmed'
      ? [[copy.unconfirmedTitle, `${copy.unconfirmedBody} ${copy.unconfirmedRetry}`] as const]
      : []),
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
    setGiven((current) => ({
      lang: shown,
      quoteId: q.quote_id,
      ticks: { ...consentTicks(current, shown, q.quote_id), [key]: checked },
    }));
    if (checked) setHelper(null);
  };
  const rowKey = (key: string): string => `${shown}:${q.quote_id}:${key}`;
  const busy = phase !== 'idle' || settling;

  return (
    <>
      {/* Mandatory un-prechecked legal checkboxes (COPY-U1 verbatim, bound by hash) */}
      <div class="legal-consent-stack" id="checkoutLegalStack">
        <RequoteNote notice={props.notice} />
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

      {settling && props.selfStatus !== 'PAID' && <SettlingNote />}

      {/* Payment execution. PORT: the Payment Element (Stripe, or the local stand-in drawing the mockup's card fields) takes the place
          of the mockup's sample card fields; its sample Apple/Google Pay buttons and divider are not built (wallets are in the Element) */}
      <div class="surface-card payment-exec-card">
        <div ref={slot} hidden={free} aria-busy={paymentUiState === 'mounting' ? true : undefined} />
        {linkGate && (
          <div
            class="forgiving-helper"
            role="status"
            id="payClosesLinkNote"
            data-copy-pending="checkout-state"
          >
            {copy.payClosesLink}{' '}
            <button
              type="button"
              class="text-action-btn"
              id="payClosesLinkAckBtn"
              data-copy-pending="checkout-state"
              onClick={() => {
                setCloseLinkAck(true);
                payButton.current?.focus();
              }}
            >
              {copy.payClosesLinkAck}
            </button>
          </div>
        )}
        {lines.map(([title, body]) => (
          <div key={title} class="forgiving-helper" role="alert" data-copy-pending="checkout-state">
            <strong>{title}</strong> {body}
          </div>
        ))}

        {/* where a visible bot check draws (campaign price only); empty, it takes no space */}
        <div class="checkout-vendor-host" ref={checkHost} />

        {/* SOLE ACCESSIBLE EMBER CTA */}
        <button
          ref={payButton}
          type="button"
          class="btn-ember-primary checkout-pay-btn"
          id="paySecurelyBtn"
          data-cta="primary"
          aria-busy={busy ? true : undefined}
          aria-disabled={paymentUiState !== 'ready' || busy || linkGate ? true : undefined}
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

/**
 * Path B: the parent payment link (mockup `#checkoutPathB` `.parent-link-card`). R4c M-18: nothing is minted when the payer card is merely
 * selected — the link (an order that closes earlier open ones) is made by an explicit "Create payment link" action, which says so first.
 * R4c H-2: the link of a quote lives above this component (`parentLinks`), so a remount shows the same link without a request; an answer
 * without a usable `share_url` (an idempotent replay) is "a link exists, it cannot be shown again" with the Replace action. R4c M-19: an
 * expired or re-priced quote is re-quoted (this component is keyed by the quote), never retried on the old one.
 */
export function ParentPath(props: {
  readonly quote: CartQuote;
  readonly notice: Notice | null;
  readonly onRequote: (why: Notice) => void;
  /** This tab holds a confirmed, unsettled self-pay order for the quote: no link may be created (R4c R-1). */
  readonly selfHeld: boolean;
  /** The server closed the link's order (M-22): it is said, and a new link may be created. */
  readonly closed: boolean;
  /** The quote's link memory changed: the view re-reads it and watches the order (the PAID / closed outcome is the view's). */
  readonly onChanged: () => void;
  /** A payment of an earlier order is still settling (409 PAYMENT_IN_PROGRESS): no link until it is. */
  readonly paymentInProgress: boolean;
  readonly onPaymentInProgress: () => void;
  readonly recoverOrder: () => Promise<boolean>;
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = CHECKOUT_COPY[shown];
  const memo = memoKey(props.quote.quote_id);
  // the link of the quote lives in the view's memory (parentLinks), so a server close the view saw is reflected here at once
  const state = parentLinks.get(memo) ?? null;
  const [, rerender] = useState(0);
  const [minting, setMinting] = useState(false);
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // M-B5 H-7: this card's answers belong to the session it was drawn in
  const epoch = useRef(sessionEpoch()).current;
  const setState = (next: LinkState): void => {
    if (!stillCurrent(epoch)) return;
    parentLinks.set(memo, next);
    rerender((n) => n + 1);
    props.onChanged();
  };

  const checkHost = useRef<HTMLDivElement>(null);
  const startRun = useCreateRun(shown);
  const failureRaw = useRef<unknown>(null);
  const fail = (error: unknown): void => {
    const why = requoteNotice(error);
    if (why !== null) {
      props.onRequote(why);
      return;
    }
    failureRaw.current = error;
    setFailure(error instanceof HumanCheckUnavailable ? UNVERIFIED : failureView(error));
  };

  const settle = (reply: ParentLink): void => {
    const next = linkStateOf(reply);
    if (next === null) fail(new Error('the parent-link answer names no order'));
    else setState(next);
  };

  const mint = (): void => {
    if (minting || state !== null || props.selfHeld || props.paymentInProgress) return;
    setMinting(true);
    setFailure(null);
    // one Idempotency-Key per quote and language: a double tap or a retry of the same request can never mint a second order
    const linkKey = `${props.quote.quote_id}:${shown}`;
    createWithRetry({
      humanCheck: props.quote.campaign !== null,
      host: checkHost.current ?? document.body,
      locale: shown,
      signal: startRun(),
      send: (token) =>
        createParentLink(
          {
            quote_id: props.quote.quote_id,
            locale: shown,
            ...(token === undefined ? {} : { turnstile_token: token }),
          },
          keyFor(linkKey),
        ),
    })
      .then(settle, async (error: unknown) => {
        if (error instanceof CreateStopped) return;
        if (isCode(error, 'PAYMENT_IN_PROGRESS')) {
          props.onPaymentInProgress();
          return;
        }
        if (isCode(error, 'IDEMPOTENCY_KEY_REUSED')) {
          // as on the self path: the link a lost answer minted exists; the view shows it as "exists, can be replaced"
          settleOrderKey(linkKey);
          if (await props.recoverOrder()) return;
        }
        fail(error);
      })
      .finally(() => setMinting(false));
  };

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const orderId = state === null ? null : linkOrderId(state);

  const link = state?.kind === 'shown' ? state.link : null;
  const left = link === null ? 0 : Math.floor((Date.parse(link.expires_at) - now) / 1000);
  const expired = link !== null && left <= 0;
  const purchaseLine = failure === null ? null : purchaseRefusal(failureRaw.current, shown);
  const text =
    purchaseLine !== null
      ? { title: '', body: purchaseLine }
      : failure === null
        ? null
        : failureText(failure);
  const host = new URL(payOrigin()).host.toUpperCase();

  const copyLink = (): void => {
    if (link === null || expired) return;
    // R4c N-O: "Copied" only when the clipboard took it
    navigator.clipboard?.writeText(link.share_url).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => undefined,
    );
  };
  const replace = (): void => {
    if (orderId === null) return;
    setFailure(null);
    regenerateLink(orderId).then((next) => {
      const read = linkStateOf(next);
      if (read?.kind === 'shown') {
        setState(read);
        showToast(copy.linkReplaced);
      } else fail(new Error('the replacement answer carries no usable link'));
    }, fail);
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

      {state === null && <RequoteNote notice={props.notice} />}
      {props.paymentInProgress && <SettlingNote />}

      {state === null && props.closed && (
        <div class="forgiving-helper" role="status" id="parentLinkClosed" data-copy-pending="checkout-state">
          {copy.linkClosed}
        </div>
      )}
      {state === null && props.selfHeld && (
        <div class="forgiving-helper" role="status" id="parentLinkBlocked" data-copy-pending="checkout-state">
          {copy.linkBlockedBySelf}
        </div>
      )}
      {state === null && (
        <>
          <p class="parent-link-desc" data-copy-pending="checkout-state">
            {copy.linkCreateNote}
          </p>
          <div class="checkout-vendor-host" ref={checkHost} />
          <div class="parent-share-row">
            <button
              type="button"
              class="btn-charcoal-sm"
              id="createParentLinkBtn"
              data-copy-pending="checkout-state"
              aria-busy={minting ? true : undefined}
              disabled={minting || props.selfHeld || props.paymentInProgress}
              onClick={mint}
            >
              {minting ? copy.linkMinting : copy.linkCreate}
            </button>
          </div>
        </>
      )}
      {text !== null && (
        <div class="forgiving-helper" role="alert" data-copy-pending="checkout-state">
          <strong>{copy.linkFailed}</strong> {text.body}
        </div>
      )}

      {state?.kind === 'hidden' && (
        <>
          <div
            class="forgiving-helper"
            role="status"
            id="parentLinkHidden"
            data-copy-pending="checkout-state"
          >
            {copy.linkHidden}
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
            {expired ? (
              // R4c N-O: an expired link is not shared (the anchor becomes a disabled button of the same look)
              <button type="button" class="btn-outline-sm" id="shareParentTelegram" disabled>
                {mock['checkout.shareTelegram']}
              </button>
            ) : (
              <a
                href={`https://t.me/share/url?url=${encodeURIComponent(link.share_url)}&text=${encodeURIComponent(`Prometheus: ${link.share_url}`)}`}
                class="btn-outline-sm"
                id="shareParentTelegram"
                target="_blank"
                rel="noopener noreferrer"
              >
                {mock['checkout.shareTelegram']}
              </a>
            )}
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

/** The create's key is done with: the next create of this quote and language is a new request. */
function settleOrderKey(id: string): void {
  keys.delete(id);
}

/**
 * No definite answer to an order create: a transport failure, a 5xx, a 503 that left the order open (Retry-After), or a 409 saying the
 * same key is still being processed (M-B5 N-AL: the create may yet land; the next Pay asks with the SAME key).
 */
export function isUnknownCreate(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) return true;
  if (error.code === 'IDEMPOTENCY_IN_PROGRESS') return true;
  if (degradedKind(error) === 'retry') return true;
  return error.status >= 500 && degradedKind(error) !== 'closed';
}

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
              href={`https://t.me/share/url?url=${encodeURIComponent(`${siteOrigin()}/`)}&text=${encodeURIComponent(code ?? '')}`}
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
