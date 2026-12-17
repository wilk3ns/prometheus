import { apiPath, failureView, sha256Hex } from '@prometheus/api-client';
import type { ConsentEntry, ProfileCompletionRequest } from '@prometheus/contracts';
import { copyString, isCopyKey } from '@prometheus/copy/strings';
import { LOCALE_NATIVE_NAMES } from '@prometheus/ui-tokens/locale';
import { ConsentCheckbox } from '@prometheus/ui-tokens/primitives';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ageOn } from '../age';
import { LandingHref, PmCard, PmError } from '../auth/card';
import { siteOrigin } from '../config';
import { completionQuery, type CompletionForm, type ConsentDescriptor } from '../data';
import { t } from '../i18n';
import { failureText, regulated } from '../regulated';
import { locale, type Locale } from '../locale';
import { session } from '../session/app-session';
import { intakeSearch } from '../intake/entry';
import { countryOptions, isEu27 } from './countries';
import { sessionEpoch, stillCurrent } from '../forget';

/**
 * The 15 s Profile Gate (ENG-T7 M-B item 1; ENG-T3 §3.3 `PUT /profile/completion`), a screen no mockup draws, built from the founder's
 * sign-in card: `.pm-progress` (three segments, mono counter), `.pm-heading-block`, the step-3 dark CTA for "Continue", the post-sign-in
 * Ember CTA (`.pm-launch-cta`, the only one) for "Open my portal", `.pm-utility-row` text buttons, `.pm-mode-pill` for the account
 * language. Three steps: 1 legal name + date of birth (the `<18` notice appears at once), 2 citizenship + residence (EU-27 stops here
 * with the polite refusal), 3 consents.
 *
 * Regulated text is COPY-U1 only, verbatim, in the shown language, which is also the account language sent (`preferred_language`):
 * the server checks every consent hash against that language. Before anything can be sent the gate recomputes the SHA-256 of each
 * string it renders and compares it with the hash `GET /profile/completion?locale=` states for that key; any drift blocks the submit.
 * Every consent box is a `ConsentCheckbox` (never pre-ticked) and is remounted unticked when the language changes. WhatsApp is not
 * offered (founder decision 2026-12-15: Telegram only).
 */

type Step = 1 | 2 | 3 | 'eu';
type Text = { readonly title: string; readonly body: string } | null;

const LATIN_NAME = /^\p{Script=Latin}[\p{Script=Latin} .'-]*$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const REQUIRED: readonly (readonly [ConsentEntry['kind'], string])[] = [
  ['TERMS_PRIVACY', 'auth.signup.terms'],
  ['NON_EU_CONFIRM', 'auth.signup.non_eu_confirm'],
];
const OPTIONAL: readonly (readonly [ConsentEntry['kind'], string])[] = [
  ['MARKETING_TELEGRAM', 'auth.consent.marketing_telegram'],
  ['MARKETING_EMAIL', 'auth.consent.marketing_email'],
];
const MINOR_NOTICE = 'auth.signup.minor_notice';

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The server's descriptor for `kind`, only if it binds the key this screen renders. */
function descriptor(
  list: readonly ConsentDescriptor[],
  kind: ConsentEntry['kind'],
  key: string,
): ConsentDescriptor | undefined {
  return list.find((d) => d.kind === kind && d.copy_key === key);
}

/** Recomputes every hash the gate binds over the text it shows; `true` only when each one matches the server's. */
async function hashesMatch(form: CompletionForm, shown: Locale): Promise<boolean> {
  const pairs: (readonly [string, string | undefined])[] = [
    ...REQUIRED.map(
      ([kind, key]) => [key, descriptor(form.required_consents, kind, key)?.copy_sha256] as const,
    ),
    ...OPTIONAL.map(
      ([kind, key]) => [key, descriptor(form.optional_consents, kind, key)?.copy_sha256] as const,
    ),
    [MINOR_NOTICE, form.minor_notice_copy_key === MINOR_NOTICE ? form.minor_notice_copy_sha256 : undefined],
  ];
  for (const [key, expected] of pairs) {
    if (expected === undefined || !isCopyKey(key)) return false;
    if ((await sha256Hex(copyString(shown, key))) !== expected) return false;
  }
  return form.locale === shown;
}

interface Consents {
  readonly locale: Locale;
  readonly terms: boolean;
  readonly nonEu: boolean;
  readonly telegram: boolean;
  readonly email: boolean;
}

export function ProfileGate() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const shown = locale.value;
  const copy = t.value.gate;
  const form = useQuery(completionQuery(shown));
  const heading = useRef<HTMLHeadingElement>(null);

  const [step, setStep] = useState<Step>(1);
  const [name, setName] = useState('');
  const [dob, setDob] = useState('');
  const [citizenship, setCitizenship] = useState('');
  const [residence, setResidence] = useState('');
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [consents, setConsents] = useState<Consents>({
    locale: shown,
    terms: false,
    nonEu: false,
    telegram: false,
    email: false,
  });
  const [hashes, setHashes] = useState<'checking' | 'ok' | 'drift'>('checking');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Text>(null);

  // the answers belong to the language they were given in: a switch starts the boxes (remounted below) and this state from unticked
  const given: Consents =
    consents.locale === shown
      ? consents
      : { locale: shown, terms: false, nonEu: false, telegram: false, email: false };
  // functional: every box reports at mount (H-5), several in one commit; each update builds on the latest state, never a stale `given`
  const tick = (field: Exclude<keyof Consents, 'locale'>) => (checked: boolean) =>
    setConsents((current) => ({
      ...(current.locale === shown
        ? current
        : { locale: shown, terms: false, nonEu: false, telegram: false, email: false }),
      [field]: checked,
    }));

  const prefill = form.data?.prefill.full_name_latin ?? null;
  useEffect(() => {
    if (prefill !== null && name === '' && LATIN_NAME.test(prefill)) setName(prefill);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- prefill once, never over the person's own typing
  }, [prefill]);

  useEffect(() => {
    let live = true;
    setHashes('checking');
    if (form.data !== undefined)
      void hashesMatch(form.data, shown).then(
        (ok) => live && setHashes(ok ? 'ok' : 'drift'),
        () => live && setHashes('drift'),
      );
    return () => {
      live = false;
    };
  }, [form.data, shown]);

  // before paint (layout effect): a post-paint focus could land after the person has already focused the name field and started typing,
  // and take the rest of their keystrokes to the heading
  useLayoutEffect(() => heading.current?.focus(), [step]);

  const age = DATE.test(dob) ? ageOn(dob) : null;
  // R4a N-A: the server decides; when it says the notice is owed (a skewed device clock), the gate follows it for this date of birth
  const [serverMinorFor, setServerMinorFor] = useState<string | null>(null);
  const minor = (age !== null && age < 18) || serverMinorFor === dob;
  const countries = countryOptions(shown);

  function goStep1(): void {
    const next: Record<string, string> = {};
    if (!LATIN_NAME.test(name.trim()) || name.trim().length < 2) next['name'] = copy.nameLatinOnly;
    if (age === null || age < 0 || age > 120 || dob > today()) next['dob'] = copy.dobInvalid;
    setErrors(next);
    if (Object.keys(next).length === 0) setStep(2);
  }

  function goStep2(): void {
    const next: Record<string, string> = {};
    if (citizenship === '') next['citizenship'] = copy.countryMissing;
    if (residence === '') next['residence'] = copy.countryMissing;
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setStep(isEu27(citizenship) || isEu27(residence) ? 'eu' : 3);
  }

  async function finish(): Promise<void> {
    // M-B5 M-40: the completion belongs to the session that filled the gate; an answer after a sign-out completes nobody's profile
    const epoch = sessionEpoch();
    const next: Record<string, string> = {};
    if (!given.terms) next['terms'] = copy.consentMeta;
    if (!given.nonEu) next['nonEu'] = copy.consentMeta;
    setErrors(next);
    if (Object.keys(next).length > 0 || busy) return;
    const data = form.data;
    // the binding is re-proved at the moment of consent, over exactly the text on screen (the early check only warns sooner)
    const proved = data !== undefined && (await hashesMatch(data, shown).catch(() => false));
    if (!stillCurrent(epoch)) return;
    if (data === undefined || !proved) {
      setHashes('drift');
      setProblem({ title: copy.consentTitle, body: copy.hashDrift });
      return;
    }
    // M-B5 N-AK: the language changed while the texts were re-proved: the boxes on screen are unticked again, so nothing is sent
    if (locale.peek() !== shown) return;
    const entry = (list: readonly ConsentDescriptor[], kind: ConsentEntry['kind'], key: string) => {
      const d = descriptor(list, kind, key);
      if (d === undefined) throw new Error(`no descriptor for ${kind}`);
      return { kind: d.kind, copy_key: d.copy_key, copy_sha256: d.copy_sha256 };
    };
    const body: ProfileCompletionRequest = {
      full_name_latin: name.trim(),
      dob,
      citizenship_country: citizenship,
      residence_country: residence,
      preferred_language: shown,
      consents: [
        ...REQUIRED.map(([kind, key]) => entry(data.required_consents, kind, key)),
        ...(given.telegram
          ? [entry(data.optional_consents, 'MARKETING_TELEGRAM', OPTIONAL[0]?.[1] ?? '')]
          : []),
        ...(given.email ? [entry(data.optional_consents, 'MARKETING_EMAIL', OPTIONAL[1]?.[1] ?? '')] : []),
      ],
      ...(minor ? { minor_notice_ack: { copy_sha256: data.minor_notice_copy_sha256 } } : {}),
      marketing_opt_in: { telegram: given.telegram, whatsapp: false, email: given.email },
    };
    setBusy(true);
    setProblem(null);
    try {
      await session.api.put(apiPath`/api/v1/profile/completion`, body);
      if (!stillCurrent(epoch)) return;
      done();
    } catch (failure) {
      if (!stillCurrent(epoch)) return;
      const view = failureView(failure);
      if (view.code === 'EU_RESIDENCY_NOT_SUPPORTED') setStep('eu');
      else if (view.code === 'MINOR_NOTICE_ACK_REQUIRED') {
        // show the notice the server requires; finishing again sends its acknowledgement
        setServerMinorFor(dob);
        setProblem(failureText(view));
      } else if (view.code === 'STATE_CONFLICT') done();
      else if (view.code === 'CONSENT_INVALID') {
        setHashes('drift');
        setProblem({ title: copy.consentTitle, body: copy.hashDrift });
      } else setProblem(failureText(view));
    } finally {
      setBusy(false);
    }
  }

  function done(): void {
    session.profileCompleted();
    void queryClient.invalidateQueries();
    // a new profile goes on to the Stage 1 intake (T7 M-B2), in the mode the landing's entry chose
    void navigate({ to: '/intake', search: intakeSearch(), replace: true });
  }

  const total = 3;
  const current = step === 'eu' ? 2 : step;
  const progress = (
    <div class="pm-progress" aria-hidden="true">
      <div class="pm-progress-segments" data-steps="3">
        {[1, 2, 3].map((n) => (
          <span key={n} class={`pm-seg${n < current ? ' is-done' : n === current ? ' is-current' : ''}`} />
        ))}
      </div>
      <span class="pm-step-counter">{copy.step(current, total)}</span>
    </div>
  );

  const minorNotice = minor && (
    <p class="pm-notice" role="note">
      {regulated(MINOR_NOTICE)}
    </p>
  );

  if (step === 'eu')
    return (
      <PmCard labelledBy="gateTitle" close={false}>
        <div class="pm-heading-block">
          <h1 class="modal-title pm-title" id="gateTitle" tabIndex={-1} ref={heading}>
            {regulated('auth.gate.eu27_ineligible_title')}
          </h1>
          <p class="pm-subtitle">{regulated('auth.gate.eu27_ineligible_body')}</p>
        </div>
        <div class="pm-actions">
          <button type="button" class="btn btn-dark btn-full pm-step3-cta" onClick={() => setStep(2)}>
            <span>{copy.euBack}</span>
          </button>
          <div class="pm-utility-row">
            <a class="pm-text-btn" href={LandingHref()}>
              {copy.euLanding}
            </a>
          </div>
        </div>
      </PmCard>
    );

  return (
    <PmCard labelledBy="gateTitle" close={false}>
      {progress}
      <div class="pm-heading-block">
        <h1 class="modal-title pm-title" id="gateTitle" tabIndex={-1} ref={heading}>
          {step === 1 ? copy.aboutTitle : step === 2 ? copy.placeTitle : copy.consentTitle}
        </h1>
        <p class="pm-subtitle">
          {step === 1 ? copy.aboutMeta : step === 2 ? copy.placeMeta : copy.consentMeta}
        </p>
      </div>

      {step === 1 && (
        <form
          class="pm-email-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            goStep1();
          }}
        >
          <label class="pm-field-label" for="gateName">
            {copy.name}
          </label>
          <input
            id="gateName"
            class="pm-input"
            type="text"
            autoComplete="name"
            spellcheck={false}
            value={name}
            placeholder={copy.nameHint}
            aria-invalid={errors['name'] !== undefined ? true : undefined}
            aria-describedby={errors['name'] !== undefined ? 'gateNameError' : undefined}
            onInput={(event) => setName(event.currentTarget.value)}
          />
          {errors['name'] !== undefined && (
            <p class="pm-field-error" id="gateNameError">
              {errors['name']}
            </p>
          )}
          <label class="pm-field-label" for="gateDob">
            {copy.dob}
          </label>
          <input
            id="gateDob"
            class="pm-input"
            type="date"
            autoComplete="bday"
            max={today()}
            value={dob}
            aria-invalid={errors['dob'] !== undefined ? true : undefined}
            aria-describedby={errors['dob'] !== undefined ? 'gateDobError' : undefined}
            onInput={(event) => setDob(event.currentTarget.value)}
          />
          {errors['dob'] !== undefined && (
            <p class="pm-field-error" id="gateDobError">
              {errors['dob']}
            </p>
          )}
          {minorNotice}
          <button type="submit" class="btn btn-dark btn-full pm-step3-cta">
            <span>{copy.next}</span>
            <span class="pm-btn-arrow" aria-hidden="true">
              →
            </span>
          </button>
          <div class="pm-utility-row">
            <button type="button" class="pm-text-btn" onClick={() => void session.logout()}>
              {t.value.shell.signOut}
            </button>
          </div>
        </form>
      )}

      {step === 2 && (
        <form
          class="pm-email-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            goStep2();
          }}
        >
          {(
            [
              ['gateCitizenship', 'citizenship', copy.citizenship, citizenship, setCitizenship],
              ['gateResidence', 'residence', copy.residence, residence, setResidence],
            ] as const
          ).map(([id, field, label, value, set]) => (
            <div class="pm-field" key={id}>
              <label class="pm-field-label" for={id}>
                {label}
              </label>
              <select
                id={id}
                class="pm-input pm-select"
                value={value}
                autoComplete={field === 'residence' ? 'country' : 'off'}
                aria-invalid={errors[field] !== undefined ? true : undefined}
                aria-describedby={errors[field] !== undefined ? `${id}Error` : undefined}
                onChange={(event) => set(event.currentTarget.value)}
              >
                <option value="">{copy.choose}</option>
                {countries.map(([code, label2]) => (
                  <option key={code} value={code}>
                    {label2}
                  </option>
                ))}
              </select>
              {errors[field] !== undefined && (
                <p class="pm-field-error" id={`${id}Error`}>
                  {errors[field]}
                </p>
              )}
            </div>
          ))}
          <button type="submit" class="btn btn-dark btn-full pm-step3-cta">
            <span>{copy.next}</span>
            <span class="pm-btn-arrow" aria-hidden="true">
              →
            </span>
          </button>
          <div class="pm-utility-row">
            <button type="button" class="pm-text-btn" onClick={() => setStep(1)}>
              {copy.back}
            </button>
          </div>
        </form>
      )}

      {step === 3 && (
        <div class="pm-actions">
          <p class="pm-mode-pill">
            <span class="pm-mode-dot" aria-hidden="true" />
            <span>
              {copy.language} · {LOCALE_NATIVE_NAMES[shown]}
            </span>
          </p>
          {minorNotice}
          <div class="pm-consents" key={shown}>
            <ConsentCheckbox
              id="gateConsentTerms"
              label={regulated('auth.signup.terms')}
              error={errors['terms'] ?? null}
              onChange={tick('terms')}
            >
              <span class="pm-consent-links">
                <a href={`${siteOrigin()}/${shown}/terms`} target="_blank" rel="noopener">
                  {copy.terms}
                </a>
                <a href={`${siteOrigin()}/${shown}/privacy`} target="_blank" rel="noopener">
                  {copy.privacy}
                </a>
              </span>
            </ConsentCheckbox>
            <ConsentCheckbox
              id="gateConsentNonEu"
              label={regulated('auth.signup.non_eu_confirm')}
              error={errors['nonEu'] ?? null}
              onChange={tick('nonEu')}
            />
            <p class="pm-field-label pm-optional">{copy.optional}</p>
            <ConsentCheckbox
              id="gateConsentTelegram"
              label={regulated('auth.consent.marketing_telegram')}
              onChange={tick('telegram')}
            />
            <ConsentCheckbox
              id="gateConsentEmail"
              label={regulated('auth.consent.marketing_email')}
              onChange={tick('email')}
            />
          </div>
          {hashes === 'drift' && <PmError text={{ title: copy.consentTitle, body: copy.hashDrift }} />}
          <PmError text={problem} />
          <button
            type="button"
            class="btn btn-ember btn-full pm-launch-cta"
            data-cta="primary"
            disabled={busy || form.data === undefined}
            onClick={() => void finish()}
          >
            <span>{busy ? copy.finishing : copy.finish}</span>
            <span class="pm-btn-arrow" aria-hidden="true">
              →
            </span>
          </button>
          <div class="pm-utility-row">
            <button type="button" class="pm-text-btn" onClick={() => setStep(2)}>
              {copy.back}
            </button>
          </div>
        </div>
      )}
      {form.isError && <PmError text={failureText(failureView(form.error))} />}
    </PmCard>
  );
}
