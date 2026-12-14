import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from '@prometheus/ui-tokens/payment-ui';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { MOCKUP_DASHBOARD } from '../../mockup/dashboard-copy';

/**
 * LOCAL STACK ONLY (ADR-S-T7-12): the stand-in for the Stripe Payment Element in a `VITE_VENDOR_ADAPTERS=local` build, which only the
 * local 4-origin edge serves. Under the local edge CSP no vendor origin is allowed, so Stripe.js cannot load there; core runs its
 * in-process `stripe-fake` (client secrets `pi_fake_<24 hex>_secret_<hex>`). This form takes Stripe's PUBLISHED TEST card numbers only and
 * maps them to Stripe's documented test outcomes; it never sends a card number anywhere (the journey harness plays Stripe's part through
 * core's local-only dev routes and the signed webhook). It refuses any client secret that is not the fake's. It draws the mockup's own
 * card fields (vault mockup/dashboard.html `.card-fields-grid`: ids, labels, the number spanning two columns; the mockup's sample values
 * are not prefilled). The marker keeps the fitness gate `local-in-prod` able to see this module in a minified bundle.
 */
export const LOCAL_ADAPTER_MARKER = 'adapters/local/payment-ui';

/**
 * Stripe test cards (docs.stripe.com/testing): success, generic decline, insufficient funds, incorrect CVC (outside the drawer codes), and
 * Stripe's 3DS2-required card, which this stand-in (no 3DS challenge) answers `unconfirmed`: the outcome Stripe.js gives when the
 * authentication result never reaches the page (`requires_action` left over). It is what lets a journey drive R4c R-1 (a self payment
 * whose outcome the page does not know). LOCAL STACK ONLY like the whole module (fitness `local-in-prod`).
 */
const TEST_CARDS: Readonly<Record<string, PaymentOutcome>> = {
  '4242424242424242': { kind: 'succeeded' },
  '4000000000000002': { kind: 'declined', code: 'card_declined' },
  '4000000000009995': { kind: 'declined', code: 'insufficient_funds' },
  '4000000000000127': { kind: 'not_completed', reason: 'card_cvc' },
  '4000000000003220': { kind: 'unconfirmed' },
};
const FAKE_SECRET = /^pi_fake_[0-9a-f]{24}_secret_[0-9a-f]+$/;
const EXPIRY = /^(0[1-9]|1[0-2]) ?\/ ?\d{2}$/;
const CVC = /^\d{3}$/;

interface FormState {
  readonly number: string;
  readonly expiry: string;
  readonly cvc: string;
}

const EMPTY: FormState = { number: '', expiry: '', cvc: '' };
const card = (state: FormState): PaymentOutcome | undefined => TEST_CARDS[state.number.replace(/\s/g, '')];

function LocalCardFields(props: {
  readonly locale: UiLocale;
  readonly showErrors: boolean;
  readonly onChange: (next: FormState) => void;
}) {
  const [state, setState] = useState<FormState>(EMPTY);
  const m = MOCKUP_DASHBOARD[props.locale];
  const set = (key: keyof FormState, value: string): void => {
    const next = { ...state, [key]: value };
    setState(next);
    props.onChange(next);
  };
  const invalid = {
    number: props.showErrors && card(state) === undefined,
    expiry: props.showErrors && !EXPIRY.test(state.expiry),
    cvc: props.showErrors && !CVC.test(state.cvc),
  };
  const field = (key: keyof FormState, id: string, label: string, span: boolean) => (
    <div class={span ? 'field-group field-span-2' : 'field-group'}>
      <label class="field-label" for={id}>
        {label}
      </label>
      <input
        type="text"
        class="field-input mono-input"
        id={id}
        inputMode="numeric"
        autoComplete="off"
        value={state[key]}
        aria-invalid={invalid[key] ? true : undefined}
        onInput={(e) => set(key, e.currentTarget.value)}
      />
    </div>
  );
  return (
    <div class="card-fields-grid" data-adapter={LOCAL_ADAPTER_MARKER}>
      {field('number', 'cardNumberInput', m['checkout.cardNumber'], true)}
      {field('expiry', 'cardExpInput', m['checkout.cardExp'], false)}
      {field('cvc', 'cardCvcInput', m['checkout.cardCvc'], false)}
    </div>
  );
}

export function localPaymentUi(): PaymentUiPort {
  return {
    mount(target, options): Promise<PaymentUiSession> {
      let state: FormState = EMPTY;
      let showErrors = false;
      let generation = 0;
      let locale = options.locale;
      const draw = (): void => {
        render(
          <LocalCardFields
            key={generation}
            locale={locale}
            showErrors={showErrors}
            onChange={(next) => {
              state = next;
            }}
          />,
          target,
        );
      };
      draw();
      const valid = (): boolean =>
        card(state) !== undefined && EXPIRY.test(state.expiry) && CVC.test(state.cvc);
      return Promise.resolve({
        setLocale: (next: UiLocale) => {
          locale = next;
          draw();
        },
        validate: () => {
          showErrors = !valid();
          draw();
          if (showErrors) target.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
          return Promise.resolve({ ok: !showErrors });
        },
        confirm: (clientSecret) => {
          if (!FAKE_SECRET.test(clientSecret))
            throw new Error('the local payment adapter only confirms stripe-fake intents');
          return Promise.resolve(card(state) ?? { kind: 'not_completed', reason: 'card_other' });
        },
        reset: () => {
          state = EMPTY;
          showErrors = false;
          generation += 1;
          draw();
        },
        destroy: () => {
          render(null, target);
        },
      });
    },
  };
}
