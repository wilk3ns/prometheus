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
 * TC-19 F-15). The CLI's `enroll-start` writes the WebAuthn creation options; this page, on the ops. origin (the relying party), runs
 * `navigator.credentials.create()` with them and shows the registration response for `enroll-finish`. Nothing leaves the page: no request,
 * no storage; only the `options` member of what is pasted is read (the state file's e-mail and challenge stay with the operator).
 */
export function parseCreationOptions(text: string): PublicKeyCredentialCreationOptionsJSON | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const candidate = typeof value === 'object' && value !== null && 'options' in value ? value.options : value;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const o = candidate as Record<string, unknown>;
  const rp = o['rp'] as Record<string, unknown> | undefined;
  const user = o['user'] as Record<string, unknown> | undefined;
  if (
    typeof o['challenge'] !== 'string' ||
    typeof rp?.['name'] !== 'string' ||
    typeof user?.['id'] !== 'string'
  )
    return null;
  if (!Array.isArray(o['pubKeyCredParams'])) return null;
  return candidate as PublicKeyCredentialCreationOptionsJSON;
}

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

  const create = async () => {
    setError(null);
    setCopied(false);
    const options = parseCreationOptions(input);
    if (options === null) {
      setError(
        'That is not the creation options of `ops:admin enroll-start` (paste its state file or its "options" object).',
      );
      return;
    }
    setBusy(true);
    try {
      const response = await startRegistration({ optionsJSON: options });
      setOutput(JSON.stringify(registrationForCli(response), null, 2));
      setInput('');
    } catch (e) {
      setError(
        isCeremonyAbort(e)
          ? 'The passkey was not created (cancelled, timed out, or the options are for another origin).'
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
                onInput={(e) => setInput(e.currentTarget.value)}
              />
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
              disabled={busy || input.trim() === ''}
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
