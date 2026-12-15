import {
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { useState } from 'preact/hooks';
import styles from './auth.module.css';
import { isCeremonyAbort } from './webauthn';

/**
 * Passkey enrolment (designed new; the ops-api has NO enrolment route by design: `pnpm ops:admin` is the only way a credential is created,
 * TC-19 F-15). The CLI's `enroll-start` writes a state file holding the WebAuthn creation options; this page, on the ops. origin (the relying
 * party), runs `navigator.credentials.create()` with them and shows the registration response for `enroll-finish`. Nothing leaves the page:
 * no request, no storage.
 *
 * Hygiene (R5a M-4): only a whole, unexpired state file is accepted (`createdAt` + the CLI's 10 minutes); its `rp.id` must be THIS host (a
 * pasted file for another relying party is refused, not attempted); the account it enrols (`user.name` / `displayName`) and the expiry are
 * shown and must be confirmed before the ceremony; `extensions` are dropped (the CLI asks for none).
 */
export const ENROLMENT_TTL_MS = 10 * 60_000;

export interface EnrolmentFile {
  readonly options: PublicKeyCredentialCreationOptionsJSON;
  readonly userName: string;
  readonly displayName: string;
  readonly expiresAt: Date;
}

export type EnrolmentParse =
  | { readonly ok: true; readonly file: EnrolmentFile }
  | { readonly ok: false; readonly reason: 'shape' | 'rp' | 'expired' };

export function parseEnrolmentFile(text: string, hostname: string, now: Date): EnrolmentParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'shape' };
  }
  if (typeof value !== 'object' || value === null) return { ok: false, reason: 'shape' };
  const file = value as Record<string, unknown>;
  const o = file['options'] as Record<string, unknown> | undefined;
  const createdAt = typeof file['createdAt'] === 'string' ? Date.parse(file['createdAt']) : Number.NaN;
  if (typeof o !== 'object' || o === null || Number.isNaN(createdAt)) return { ok: false, reason: 'shape' };
  const rp = o['rp'] as Record<string, unknown> | undefined;
  const user = o['user'] as Record<string, unknown> | undefined;
  if (
    typeof o['challenge'] !== 'string' ||
    typeof rp?.['name'] !== 'string' ||
    typeof user?.['id'] !== 'string' ||
    typeof user['name'] !== 'string' ||
    !Array.isArray(o['pubKeyCredParams'])
  )
    return { ok: false, reason: 'shape' };
  if (rp['id'] !== hostname) return { ok: false, reason: 'rp' };
  const expiresAt = new Date(createdAt + ENROLMENT_TTL_MS);
  if (expiresAt.getTime() <= now.getTime()) return { ok: false, reason: 'expired' };
  const { extensions: _dropped, ...options } = o;
  return {
    ok: true,
    file: {
      options: options as unknown as PublicKeyCredentialCreationOptionsJSON,
      userName: user['name'],
      displayName: typeof user['displayName'] === 'string' ? user['displayName'] : '',
      expiresAt,
    },
  };
}

const PARSE_ERROR: Readonly<Record<'shape' | 'rp' | 'expired', string>> = {
  shape: 'That is not a state file of `ops:admin enroll-start` (paste the whole file).',
  rp: 'This state file is for another relying party, not this back-office host. Nothing was created.',
  expired: 'This state file has expired (10 minutes). Run enroll-start again.',
};

/**
 * The registration response in the exact shape `enroll-finish` accepts (`@prometheus/contracts` WebAuthnRegistration, a strict object):
 * the browser library adds convenience members (`publicKey`, `publicKeyAlgorithm`, `authenticatorData`) the contract does not take, and the
 * server derives them from the attestation itself.
 */
export function registrationForCli(r: RegistrationResponseJSON): Record<string, unknown> {
  return {
    id: r.id,
    rawId: r.rawId,
    type: r.type,
    response: {
      clientDataJSON: r.response.clientDataJSON,
      attestationObject: r.response.attestationObject,
      ...(r.response.transports === undefined ? {} : { transports: r.response.transports }),
    },
    ...(r.authenticatorAttachment === undefined
      ? {}
      : { authenticatorAttachment: r.authenticatorAttachment }),
    clientExtensionResults: r.clientExtensionResults,
  };
}

export function Enrol() {
  const [input, setInput] = useState('');
  const [output, setOutput] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const parsed = input.trim() === '' ? null : parseEnrolmentFile(input, location.hostname, new Date());
  const file = parsed?.ok === true ? parsed.file : null;

  const create = async () => {
    setError(null);
    setCopied(false);
    // re-checked at the click: the file may have expired while the page was open
    const now = parseEnrolmentFile(input, location.hostname, new Date());
    if (!now.ok) {
      setError(PARSE_ERROR[now.reason]);
      return;
    }
    setBusy(true);
    try {
      const response = await startRegistration({ optionsJSON: now.file.options });
      setOutput(JSON.stringify(registrationForCli(response), null, 2));
      setInput('');
      setConfirmed(false);
    } catch (e) {
      setError(
        isCeremonyAbort(e)
          ? 'The passkey was not created (cancelled or timed out).'
          : 'The browser could not create the passkey with these options.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <main id="app-main" class={styles.page} data-route="enrol">
      <section class={`audit-modal ${styles.card}`} aria-labelledby="enrolTitle">
        <div class="modal-head">
          <div>
            <div class="drawer-kicker mono">
              PASSKEY ENROLMENT &middot; ops:admin enroll-start / enroll-finish
            </div>
            <h1 class="drawer-title" id="enrolTitle">
              Enrol a back-office passkey
            </h1>
          </div>
        </div>
        <div class="modal-body">
          <ol class={styles.steps}>
            <li>
              Run <span class="mono">pnpm ops:admin enroll-start --email &lt;you&gt; --out state.json</span>{' '}
              (valid 10 minutes).
            </li>
            <li>Paste the file below and create the passkey on this device.</li>
            <li>
              Save the response as <span class="mono">response.json</span> and run{' '}
              <span class="mono">
                pnpm ops:admin enroll-finish --state state.json --response response.json --reason …
              </span>
            </li>
          </ol>
          {output === null ? (
            <div class="form-field">
              <label for="enrolOptions" class="mono form-label">
                CREATION OPTIONS (STATE FILE)
              </label>
              <textarea
                id="enrolOptions"
                class={styles.json}
                spellcheck={false}
                autocomplete="off"
                value={input}
                onInput={(e) => {
                  setInput(e.currentTarget.value);
                  setConfirmed(false);
                }}
                aria-describedby={parsed !== null && !parsed.ok ? 'enrolParseError' : undefined}
              />
              {parsed !== null && !parsed.ok ? (
                <div class="form-error mono" id="enrolParseError" role="alert">
                  {PARSE_ERROR[parsed.reason]}
                </div>
              ) : null}
              {file === null ? null : (
                <div class="locked-surfaces-box" data-testid="enrol-summary">
                  <div class="locked-box-head mono">
                    <span>THE ACCOUNT THIS PASSKEY IS FOR</span>
                  </div>
                  <ul class="locked-surfaces-list">
                    <li>
                      Account: <span class="mono">{file.userName}</span>
                    </li>
                    <li>Name: {file.displayName === '' ? '—' : file.displayName}</li>
                    <li>
                      Expires: <span class="mono">{file.expiresAt.toISOString().slice(11, 16)} UTC</span>
                    </li>
                  </ul>
                  <label class="mono form-label">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.currentTarget.checked)}
                    />{' '}
                    THIS IS MY ACCOUNT &mdash; CREATE ITS PASSKEY ON THIS DEVICE
                  </label>
                </div>
              )}
            </div>
          ) : (
            <div class="form-field">
              <label for="enrolResponse" class="mono form-label">
                REGISTRATION RESPONSE (FOR enroll-finish)
              </label>
              <textarea id="enrolResponse" class={styles.json} readOnly spellcheck={false} value={output} />
            </div>
          )}
          {error === null ? null : (
            <div class="form-error mono" role="alert">
              {error}
            </div>
          )}
        </div>
        <div class="modal-footer">
          <a class="link-btn" href="/">
            Back to sign-in
          </a>
          {output === null ? (
            <button
              type="button"
              class="btn-ember"
              data-cta="primary"
              disabled={busy || file === null || !confirmed}
              onClick={() => void create()}
            >
              {busy ? 'Waiting for passkey…' : 'Create passkey →'}
            </button>
          ) : (
            <button
              type="button"
              class="btn-ink"
              onClick={() => {
                void navigator.clipboard.writeText(output).then(() => setCopied(true));
              }}
            >
              {copied ? 'Copied ✓' : 'Copy response'}
            </button>
          )}
        </div>
      </section>
    </main>
  );
}
