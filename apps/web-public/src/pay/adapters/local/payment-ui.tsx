import { TextField, type UiLocale } from '@prometheus/ui-tokens/primitives';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import type { PaymentOutcome, PaymentUiPort, PaymentUiSession } from '../../payment-ui-port';
import styles from './local-payment.module.css';

/**
 * LOCAL STACK ONLY (ADR-S-T7-12): the stand-in for the Stripe Payment Element in a `PUBLIC_PAYMENT_UI=local` build, which only the local
 * 4-origin edge serves (`dist/local-edge/`). Under the local edge CSP no vendor origin is allowed, so Stripe.js cannot load there; core
 * runs its in-process `stripe-fake` instead (client secrets `pi_fake_<24 hex>_secret_<hex>`). This form takes Stripe's PUBLISHED TEST card
 * numbers only and maps them to Stripe's documented test outcomes; it never sends a card number anywhere (the fake has no card API: the
 * journey harness plays Stripe's part through core's local-only `/api/v1/dev/stripe/*` and the signed webhook, exactly as `smoke:t4`).
 * Refuses any client secret that is not the fake's. The marker below keeps the fitness gate `local-in-prod` able to see this module in a
 * minified bundle (production builds must never contain it).
 */
export const LOCAL_ADAPTER_MARKER = 'adapters/local/payment-ui';

/** Stripe test cards (docs.stripe.com/testing): success, generic decline, insufficient funds, incorrect CVC (a card error outside the drawer codes). */
const TEST_CARDS: Readonly<Record<string, PaymentOutcome>> = {
  '4242424242424242': { kind: 'succeeded' },
  '4000000000000002': { kind: 'declined', code: 'card_declined' },
  '4000000000009995': { kind: 'declined', code: 'insufficient_funds' },
  '4000000000000127': { kind: 'not_completed', reason: 'card_cvc' },
};
const FAKE_SECRET = /^pi_fake_[0-9a-f]{24}_secret_[0-9a-f]+$/;

interface FormState {
  readonly number: string;
  readonly expiry: string;
  readonly cvc: string;
}

const EMPTY: FormState = { number: '', expiry: '', cvc: '' };

function LocalCardForm(props: {
  readonly showErrors: boolean;
  readonly onChange: (next: FormState) => void;
}) {
  const [state, setState] = useState<FormState>(EMPTY);
  const set = (key: keyof FormState, value: string): void => {
    const next = { ...state, [key]: value };
    setState(next);
    props.onChange(next);
  };
  const digits = state.number.replace(/\s/g, '');
  const numberError =
    props.showErrors && TEST_CARDS[digits] === undefined ? 'Use a Stripe test card number.' : null;
  const expiryError =
    props.showErrors && !/^(0[1-9]|1[0-2]) ?\/ ?\d{2}$/.test(state.expiry) ? 'MM / YY' : null;
  const cvcError = props.showErrors && !/^\d{3}$/.test(state.cvc) ? '3 digits' : null;
  return (
    <div class={styles['form']} lang="en" data-adapter={LOCAL_ADAPTER_MARKER}>
      <p class={styles['note']}>Local stack: Stripe test mode stand-in. Stripe test card numbers only.</p>
      <TextField
        label="Card number"
        inputMode="numeric"
        autoComplete="off"
        value={state.number}
        error={numberError}
        onInput={(e) => set('number', e.currentTarget.value)}
      />
      <div class={styles['pair']}>
        <TextField
          label="Expiry"
          inputMode="numeric"
          autoComplete="off"
          value={state.expiry}
          error={expiryError}
          onInput={(e) => set('expiry', e.currentTarget.value)}
        />
        <TextField
          label="CVC"
          inputMode="numeric"
          autoComplete="off"
          value={state.cvc}
          error={cvcError}
          onInput={(e) => set('cvc', e.currentTarget.value)}
        />
      </div>
    </div>
  );
}

export function localPaymentUi(): PaymentUiPort {
  return {
    mount(target): Promise<PaymentUiSession> {
      let state: FormState = EMPTY;
      let showErrors = false;
      let generation = 0;
      const draw = (): void => {
        render(
          <LocalCardForm
            key={generation}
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
        TEST_CARDS[state.number.replace(/\s/g, '')] !== undefined &&
        /^(0[1-9]|1[0-2]) ?\/ ?\d{2}$/.test(state.expiry) &&
        /^\d{3}$/.test(state.cvc);
      return Promise.resolve({
        setLocale: (_locale: UiLocale) => undefined,
        validate: () => {
          showErrors = !valid();
          draw();
          return Promise.resolve({ ok: !showErrors });
        },
        confirm: (clientSecret) => {
          if (!FAKE_SECRET.test(clientSecret))
            throw new Error('the local payment adapter only confirms stripe-fake intents');
          return Promise.resolve(
            TEST_CARDS[state.number.replace(/\s/g, '')] ?? { kind: 'not_completed', reason: 'card_other' },
          );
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
