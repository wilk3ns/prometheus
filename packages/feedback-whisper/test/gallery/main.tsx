// Test-only gallery of the M-0.3 shared packages for the real-browser check (tests/e2e-web/specs/shared-packages): every primitive, the
// whisper (light and Obsidian) and the Parent Pulse in one page, per locale (`?lang=az|ru|en`). The feedback API is an in-memory stand-in
// (no network: the e2e guard fails any request); nothing here is shipped by an app.
import '@prometheus/ui-tokens/css';
import '@prometheus/ui-tokens/fonts';
import {
  Button,
  ButtonLink,
  Checkbox,
  ConsentCheckbox,
  Dialog,
  EmptyState,
  ErrorState,
  InlineStatus,
  LanguageSwitch,
  Skeleton,
  TextArea,
  TextField,
  ToastRegion,
  isUiLocale,
  type ToastItem,
  type UiLocale,
} from '@prometheus/ui-tokens/primitives';
import { problemMessage } from '@prometheus/ui-tokens/problem';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import {
  BANK,
  BANK_CHIPS,
  FeedbackWhisper,
  ParentPulse,
  type ParentPulseApi,
  type WhisperApi,
} from '../../src/index.js';
import styles from './gallery.module.css';

const params = new URLSearchParams(location.search);
const requested = params.get('lang') ?? 'en';
/** `?control=prechecked`: the failing control of the consent first-paint check (a plain Checkbox marked as consent, ticked). */
const prechecked = params.get('control') === 'prechecked';
const locale: UiLocale = isUiLocale(requested) ? requested : 'en';
document.documentElement.lang = locale;

const settle = <T,>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 150));

const whisperApi: WhisperApi = {
  eligibility: (req) =>
    settle({
      eligible: true,
      prompt: { token: 'g'.repeat(64), ...req, expires_at: '2026-12-13T12:00:00.000Z' },
      suppressed_reason: null,
    }),
  submit: () => settle(undefined),
  dismiss: () => settle(undefined),
};

const parentApi: ParentPulseApi = { submit: () => settle(undefined) };

const counselorReasons = BANK_CHIPS['counselor.chips'][locale].map((label, i) => ({
  code: ['MISSING_OFFICIAL_SOURCE', 'DID_NOT_ANSWER_QUESTION', 'NEED_HUMAN_HELP'][i] ?? 'OTHER',
  label,
}));
const voiceReasons = BANK_CHIPS['voice.chips'][locale].map((label, i) => ({
  code:
    ['VOICE_MISHEARD_AZ_RU', 'WRONG_PROFILE_EXTRACTED', 'MIC_OR_CONNECTION_ISSUE', 'QUESTIONS_REPETITIVE'][
      i
    ] ?? 'OTHER',
  label,
}));

function Gallery() {
  const [open, setOpen] = useState(false);
  const [locked, setLocked] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [note, setNote] = useState('');
  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);
  const network = problemMessage({ kind: 'network' }, locale);
  const price = problemMessage({ status: 409, code: 'PRICE_CHANGED' }, locale);

  return (
    <main class={styles['page']}>
      <header class={styles['header']}>
        <h1 class={styles['title']}>Shared packages gallery</h1>
        <LanguageSwitch current={locale} hrefFor={(l) => `/?lang=${l}`} />
      </header>

      <section class={styles['section']} aria-labelledby="buttons">
        <h2 id="buttons" class={styles['heading']}>
          Buttons
        </h2>
        <div class={styles['row']}>
          <Button variant="primary">{locale === 'en' ? 'Continue to payment' : 'Davam / Продолжить'}</Button>
          <Button variant="ink">Ink</Button>
          <Button>Neutral</Button>
          <Button variant="quiet">Quiet</Button>
          <Button loading>Loading</Button>
          <Button disabled>Disabled</Button>
          <ButtonLink href="#buttons" size="sm">
            Link
          </ButtonLink>
        </div>
      </section>

      <section class={styles['section']} aria-labelledby="fields">
        <h2 id="fields" class={styles['heading']}>
          Fields
        </h2>
        <TextField
          label="Guardian e-mail"
          hint="We send the receipt here."
          type="email"
          autoComplete="email"
        />
        <TextField
          label="Full name"
          error={
            problemMessage(
              { status: 422, code: 'VALIDATION_FAILED', field_errors: [{ path: 'name', message: 'x' }] },
              locale,
            )?.fieldErrors[0]?.message ?? null
          }
        />
        <TextArea
          label={BANK['common.pii_hint_student'][locale]}
          value={note}
          maxLength={350}
          softLimit={280}
          onInput={(event) => setNote(event.currentTarget.value)}
        />
        <ConsentCheckbox
          label="I agree that the service starts now (example consent text; real text comes from @prometheus/copy)."
          onChange={setAgreed}
        />
        {prechecked && (
          <Checkbox
            label="Control: a pre-ticked consent box"
            checked
            data-consent=""
            onChange={() => undefined}
          />
        )}
        <p class={styles['cardBody']} data-agreed={agreed ? 'yes' : 'no'}>
          {agreed ? 'Consent given' : 'Consent not given'}
        </p>
      </section>

      <section class={styles['section']} aria-labelledby="status">
        <h2 id="status" class={styles['heading']}>
          Status and states
        </h2>
        <InlineStatus tone="success" title="Saved" />
        <InlineStatus tone="warning" title={price?.title}>
          {price?.body}
        </InlineStatus>
        <div aria-busy="true">
          <Skeleton shape="heading" />
          <Skeleton lines={3} />
        </div>
        <EmptyState as="h3" title="No matches yet" action={<Button variant="ink">Start the intake</Button>}>
          Your shortlist appears here after the intake.
        </EmptyState>
        {network !== null && <ErrorState as="h3" message={network} onAction={() => undefined} />}
        <div class={styles['row']}>
          <Button onClick={() => setOpen(true)}>Open dialog</Button>
          <Button onClick={() => setLocked(true)}>Open locked dialog</Button>
          <Button
            onClick={() =>
              setToasts((t) => [...t, { id: String(t.length), message: 'Saved', tone: 'success' }])
            }
          >
            Show toast
          </Button>
        </div>
      </section>

      <section class={styles['section']} aria-labelledby="whisper">
        <h2 id="whisper" class={styles['heading']}>
          FeedbackWhisper
        </h2>
        <article class={styles['card']}>
          <p class={styles['cardBody']}>AI counselor reply (stand-in content).</p>
          <FeedbackWhisper
            api={whisperApi}
            locale={locale}
            subject={{
              subject_type: 'COUNSELOR_REPLY',
              target_id: '7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10',
              surface_code: 'counselor.reply',
            }}
            text={{
              prompt: BANK['counselor.prompt'][locale],
              positive: BANK['counselor.pos'][locale],
              negative: BANK['counselor.neg'][locale],
            }}
            reasons={counselorReasons}
            reserve
          />
        </article>
        <article class={styles['darkCard']}>
          <p class={styles['darkBody']}>Voice wrap-up (stand-in content).</p>
          <FeedbackWhisper
            api={whisperApi}
            locale={locale}
            tone="obsidian"
            subject={{
              subject_type: 'VOICE_INTAKE',
              target_id: '8e1d5f1f-3c7b-4d2f-8b54-2a9f4d3c0e21',
              surface_code: 'intake.voice_wrapup',
            }}
            text={{
              prompt: BANK['voice.prompt'][locale],
              positive: BANK['voice.pos'][locale],
              negative: BANK['voice.neg'][locale],
            }}
            reasons={voiceReasons}
            reserve
          />
        </article>
      </section>

      <section class={styles['section']} aria-labelledby="pulse">
        <h2 id="pulse" class={styles['heading']}>
          Parent Pulse
        </h2>
        <ParentPulse api={parentApi} locale={locale} />
      </section>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Confirm refund"
        description="Check the amount before you approve."
        locale={locale}
        actions={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="ink" onClick={() => setOpen(false)}>
              Approve
            </Button>
          </>
        }
      >
        <p>Refund of the displayed amount to the original card.</p>
      </Dialog>
      <Dialog
        open={locked}
        onClose={() => setLocked(false)}
        title="Payment in progress"
        description="Stays open until the surface ends it."
        locale={locale}
        dismissible={false}
        actions={
          <Button variant="ink" onClick={() => setLocked(false)}>
            Finish
          </Button>
        }
      >
        <p>Escape does nothing here.</p>
      </Dialog>
      <ToastRegion
        toasts={toasts}
        onDismiss={(id) => setToasts((t) => t.filter((x) => x.id !== id))}
        locale={locale}
      />
    </main>
  );
}

const root = document.getElementById('root');
if (root !== null) render(<Gallery />, root);
