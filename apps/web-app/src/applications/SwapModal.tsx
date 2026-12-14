import { failureView } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useState } from 'preact/hooks';
import { Ledger, SelfPay, useSelfPayOrder, VatBlock } from '../checkout/CheckoutView';
import { CHECKOUT_COPY } from '../checkout/copy';
import { ageOn } from '../age';
import { profileQuery } from '../data';
import { locale } from '../locale';
import type { CartQuote, MatchRow } from '../matches/api';
import { MATCHES_KEY } from '../matches/api';
import { eur } from '../matches/format';
import { Modal } from '../portal/Modal';
import { STUDIO_COPY } from '../portal/studio-copy';
import { failureText } from '../regulated';
import { session } from '../session/app-session';
import type { Application } from './api';
import { quoteSwapDelta, requestSwap, type SwapAnswer } from './stage-api';
import '../portal/mb5.css';

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';

/** The programs this application may change to: the student's matches of the same season, minus every program already applied to. */
export function swapTargets(
  rows: readonly MatchRow[],
  applications: readonly Pick<Application, 'program_id' | 'admission_season'>[],
  season: string,
): MatchRow[] {
  const taken = new Set(applications.map((a) => `${a.program_id}:${a.admission_season}`));
  return rows.filter(
    (r) => r.admission_season === season && !taken.has(`${r.program_id}:${r.admission_season}`),
  );
}

type Phase =
  | { readonly kind: 'pick' }
  | { readonly kind: 'working' }
  | { readonly kind: 'swapped'; readonly answer: Extract<SwapAnswer, { result: 'SWAPPED' }> }
  | { readonly kind: 'quoting'; readonly delta: number }
  | { readonly kind: 'pay'; readonly delta: number; readonly quote: CartQuote }
  | { readonly kind: 'paid' };

/**
 * The pre-submission program change (`POST /applications/:id/swap`, ENG-T4 4.2 / ENG-T5 S-3), STUDIO-designed in the mockup's modal
 * grammar (`.modal-backdrop` > `.modal-panel`, mono tag + title head, close ×; the shared Modal's a11y). The server decides everything:
 * same tier / downgrade / a waived sub-EUR-0.50 upgrade happen at once (any difference minted as swap credit, the amount the server's);
 * a paid upgrade answers PAYMENT_REQUIRED with `swap_quote_inputs`, posted back VERBATIM to `POST /cart/quote` (SWAP_DELTA), and paid
 * on the checkout's own Pay Myself (COPY-U1 confirmations bound by hash, one order per quote, the same PaymentUiPort); the swap is made
 * by the server when that order is PAID. No client arithmetic: every figure is a field of an answer. Refusals (SWAP_LOCKED, the
 * deadline buffer, out of catalogue) are the server's own text.
 */
export function SwapModal(props: {
  readonly app: Application;
  readonly applications: readonly Application[];
  readonly matches: readonly MatchRow[];
  readonly university: string;
  readonly onClose: () => void;
  readonly returnFocus: HTMLElement | null;
}) {
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<string>('');
  const [phase, setPhase] = useState<Phase>({ kind: 'pick' });
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => new Map<string, string>());
  const targets = swapTargets(props.matches, props.applications, props.app.admission_season);
  const titleId = `swap-${props.app.id}-title`;

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: [owner(), 'applications'] });
    void queryClient.invalidateQueries({ queryKey: [owner(), 'credits'] });
    void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
  };

  const confirm = (): void => {
    const row = targets.find((r) => r.program_id === target);
    if (row === undefined) {
      setError(copy.swap.pick);
      return;
    }
    if (phase.kind !== 'pick') return;
    setError(null);
    setPhase({ kind: 'working' });
    // one Idempotency-Key per (application, target) for this sheet: a double tap or a retry never swaps twice
    let idem = key.get(row.program_id);
    if (idem === undefined) {
      idem = crypto.randomUUID();
      key.set(row.program_id, idem);
    }
    requestSwap(props.app.id, row, idem)
      .then(async (answer) => {
        if (answer.result === 'SWAPPED') {
          setPhase({ kind: 'swapped', answer });
          refresh();
          return;
        }
        setPhase({ kind: 'quoting', delta: answer.delta_eur_cents });
        const quote = await quoteSwapDelta(answer.swap_quote_inputs);
        setPhase({ kind: 'pay', delta: answer.delta_eur_cents, quote });
      })
      .catch((failure: unknown) => {
        const text = failureText(failureView(failure));
        setError(text === null ? copy.failed : `${text.title}. ${text.body}`);
        setPhase({ kind: 'pick' });
      });
  };

  return (
    <Modal
      id={`swapModal-${props.app.id}`}
      labelledBy={titleId}
      panelClass="modal-swap"
      onClose={props.onClose}
      returnFocus={props.returnFocus}
    >
      <div class="modal-head">
        <div>
          <span class="mono-tag-stone" data-copy-pending="mb5-state">
            {copy.swap.kicker}
          </span>
          <h2 class="modal-title" id={titleId} data-copy-pending="mb5-state">
            {copy.swap.title}
          </h2>
        </div>
        <button
          type="button"
          class="icon-btn-light modal-close-x"
          aria-label={copy.close}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>
      <p class="swap-note">
        <strong>{props.university}</strong>
      </p>

      {(phase.kind === 'pick' || phase.kind === 'working') && (
        <>
          <p class="swap-note" data-copy-pending="mb5-state">
            {copy.swap.body}
          </p>
          <p class="swap-note" data-copy-pending="mb5-state" id={`${titleId}-rules`}>
            {copy.swap.rules}
          </p>
          {targets.length === 0 ? (
            <p class="forgiving-helper" role="status" data-copy-pending="mb5-state">
              {copy.swap.none}
            </p>
          ) : (
            <fieldset class="swap-fieldset" aria-describedby={`${titleId}-rules`}>
              <legend class="sr-only">{copy.swap.title}</legend>
              <ul class="swap-options">
                {targets.map((row) => (
                  <li key={row.match_id}>
                    <label class="swap-option">
                      <input
                        type="radio"
                        name={`swap-${props.app.id}`}
                        value={row.program_id}
                        checked={target === row.program_id}
                        disabled={phase.kind === 'working'}
                        onChange={() => {
                          setTarget(row.program_id);
                          setError(null);
                        }}
                      />
                      <span>
                        {`${row.university_name_en} — ${row.program_name_en}`}
                        <small>{`${row.country_iso2} · ${row.pricing_tier_code}`}</small>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          )}
          {error !== null && (
            <div class="forgiving-helper" role="alert" id={`${titleId}-error`}>
              {error}
            </div>
          )}
          <div class="modal-actions-row">
            <button
              type="button"
              class="btn-charcoal-md"
              id={`${titleId}-confirm`}
              data-copy-pending="mb5-state"
              aria-busy={phase.kind === 'working' ? true : undefined}
              disabled={phase.kind === 'working' || targets.length === 0}
              onClick={confirm}
            >
              {phase.kind === 'working' ? copy.swap.working : copy.swap.confirm}
            </button>
            <button type="button" class="btn-outline-md" onClick={props.onClose}>
              {copy.close}
            </button>
          </div>
        </>
      )}

      {phase.kind === 'swapped' && (
        <div role="status" id={`${titleId}-done`}>
          <p class="app-notice" data-copy-pending="mb5-state">
            {copy.swap.done}
          </p>
          {phase.answer.swap_credit_eur_cents > 0 && (
            <p class="swap-note" data-copy-pending="mb5-state">
              {copy.swap.credit(eur(phase.answer.swap_credit_eur_cents))}
            </p>
          )}
          <div class="modal-actions-row">
            <button type="button" class="btn-charcoal-md" onClick={props.onClose}>
              {copy.close}
            </button>
          </div>
        </div>
      )}

      {phase.kind === 'quoting' && (
        <p class="swap-note" role="status" data-copy-pending="mb5-state">
          {copy.swap.quoting}
        </p>
      )}

      {phase.kind === 'pay' && (
        <SwapPay
          quote={phase.quote}
          delta={phase.delta}
          onRestart={(why) => {
            const words = CHECKOUT_COPY[shown];
            setError(why === 'expired' ? words.quoteExpired : words.priceChanged);
            setPhase({ kind: 'pick' });
          }}
          onPaid={() => {
            setPhase({ kind: 'paid' });
            refresh();
          }}
        />
      )}

      {phase.kind === 'paid' && (
        <div role="status">
          <p class="app-notice" data-copy-pending="mb5-state">
            {copy.swap.paid}
          </p>
          <div class="modal-actions-row">
            <button type="button" class="btn-charcoal-md" onClick={props.onClose}>
              {copy.close}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** The paid upgrade: the server's SWAP_DELTA quote on the checkout's ledger, VAT block and Pay Myself (no second payment path). */
function SwapPay(props: {
  readonly quote: CartQuote;
  readonly delta: number;
  readonly onPaid: () => void;
  readonly onRestart: (
    why: 'changed' | 'expired' | 'failed' | 'refused' | 'unconfirmed' | 'confirming',
  ) => void;
}) {
  const copy = STUDIO_COPY[locale.value];
  const profile = useQuery(profileQuery());
  const [notice, setNotice] = useState<
    'changed' | 'expired' | 'failed' | 'refused' | 'unconfirmed' | 'confirming' | null
  >(null);
  const order = useSelfPayOrder(props.quote.quote_id, () => props.onPaid());
  const dob = profile.data?.dob ?? null;
  const age = dob === null ? null : ageOn(dob);
  return (
    <div class="swap-pay" id="swapPay">
      <p class="swap-note" data-copy-pending="mb5-state">
        <strong>{copy.swap.payTitle(eur(props.delta))}</strong> {copy.swap.payBody}
      </p>
      <Ledger quote={props.quote} />
      <VatBlock quote={props.quote} />
      <SelfPay
        key={props.quote.quote_id}
        quote={props.quote}
        minor={age !== null && age < 18}
        fullName={profile.data?.full_name_latin ?? ''}
        notice={order.failed ? 'failed' : notice}
        onNotice={setNotice}
        // a re-priced or expired delta quote: the sheet starts again from the program choice (a new swap answer, a new quote)
        onRequote={props.onRestart}
        onStarted={() => undefined}
        selfStatus={order.selfStatus}
        parentOpen={false}
        onOrderChanged={order.onOrderChanged}
      />
    </div>
  );
}
