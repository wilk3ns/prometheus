import { ApiProblemError, type DeepReadonly } from '@prometheus/api-client';
import type { STEP_UP_ACTIONS, StepUpActionName } from '@prometheus/contracts';
import type { z } from 'zod';
import { Fragment, type ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { freezePayload, isCeremonyAbort, signStepUp, type StepUpEnvelope } from '../auth/webauthn';
import { newId } from './format';
import { sessionGeneration, stillSession } from '../session';
import { AuditModal } from './overlays';
import styles from './ops.module.css';
import { OpsProblem, type ExplainProblem } from './problem';

/**
 * The two ways a back-office mutation is confirmed, both drawn in the mockup's audit-modal language (head, body, footer; the one Ember
 * button is the commit):
 *
 *  - `StepUpModal`: ADR-S-T7-14 WYSIWYS, exactly as M-C1's redaction modal. The payload the operator built is frozen ONCE; that frozen
 *    object is rendered key by key (an exhaustive renderer map: a payload key without a renderer is a type error), hashed (SHA-256 of its
 *    canonical JSON, shown), sent to `/step-up/options` and then, with the assertion, to the action's route. Nothing re-builds it between.
 *  - `ConfirmModal`: a mutation without a step-up states its effect and runs once on the operator's click.
 *
 * Both send an `Idempotency-Key` minted when the operator reviews the action (a retry of the SAME reviewed action reuses it), keep the
 * modal open with the server's refusal in the back-office's words, and give focus back to the opener on close (the dialog does).
 */

/**
 * The payload of a step-up action, typed from THE contracts catalogue (`STEP_UP_ACTIONS[A].payload`, type-only: no zod reaches the bundle).
 * A key the contract adds is a key the renderer map below must render, or the app does not compile (ADR-S-T7-14, R5a H-2).
 */
export type StepUpPayloadOf<A extends StepUpActionName> = z.output<(typeof STEP_UP_ACTIONS)[A]['payload']>;

/** One renderer per payload key: the review shows every key the passkey signs, and nothing else. */
export type PayloadRenderers<P> = { readonly [K in keyof P]-?: (value: P[K]) => ComponentChildren };

/**
 * R6 M-7: a send that got no server answer (the connection dropped, a timeout, or a 5xx from the edge or the server) may have been APPLIED.
 * Such an outcome locks the frozen payload: the operator may only retry the SAME request (same payload, same Idempotency-Key, same client
 * id) or close; an Edit that would sign a different request under the same id, or a new id for the same intent, is not offered.
 */
const ignore = (): void => undefined;

export function isUnknownOutcome(error: unknown): boolean {
  return !(error instanceof ApiProblemError) || error.problem.status >= 500;
}

interface Frozen<P> {
  readonly payload: DeepReadonly<P>;
  readonly sha256: string;
  readonly key: string;
}

export interface StepUpModalProps<
  A extends StepUpActionName,
  R,
  P extends StepUpPayloadOf<A> = StepUpPayloadOf<A>,
> {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The step-up action (`STEP_UP_ACTIONS` key) the route requires. */
  readonly action: A;
  readonly title: string;
  /** The fields the operator fills; absent for an action whose payload is fully known when the modal opens. */
  readonly form?: ComponentChildren;
  /** Builds the payload from the form, or returns `null` (the form shows its own errors). Called at review time. */
  readonly build: () => P | null;
  /** The sentence that states what signing will do, from the frozen payload. */
  readonly effect: (payload: DeepReadonly<P>) => ComponentChildren;
  readonly renderers: PayloadRenderers<P>;
  readonly send: (envelope: StepUpEnvelope<P>, idempotencyKey: string) => Promise<R>;
  readonly onDone: (result: R, payload: DeepReadonly<P>) => void | Promise<void>;
  /** The commit button's words after "Sign with passkey & " (e.g. `approve →`). */
  readonly verb: string;
  readonly explain?: ExplainProblem;
  readonly initialFocus?: () => HTMLElement | null;
  /** R7 M-4: told when a send got no server answer (the request may exist): e.g. a Wiki request is listed with its id as outcome unknown. */
  readonly onUnknown?: (payload: DeepReadonly<P>) => void;
}

export function StepUpModal<A extends StepUpActionName, R>(props: StepUpModalProps<A, R>) {
  type P = StepUpPayloadOf<A>;
  const { open, onClose, action, title, form, build, effect, renderers, send, onDone, verb, initialFocus } =
    props;
  const [frozen, setFrozen] = useState<Frozen<P> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [aborted, setAborted] = useState(false);
  // the passkey first, then the server, which waits up to 5 s for the independent check of the signature (ENG-T8 P13b)
  const [phase, setPhase] = useState<'idle' | 'signing' | 'checking'>('idle');
  const busy = phase !== 'idle';
  // R6 M-7: the request was sent and no server answer says what happened to it
  const [unknown, setUnknown] = useState(false);

  const review = async () => {
    setError(null);
    setAborted(false);
    const payload = build();
    if (payload === null) return;
    const f = await freezePayload(payload);
    setFrozen({ payload: f.payload, sha256: f.sha256, key: newId() });
  };

  // an action without a form is reviewed the moment it opens
  useEffect(() => {
    if (open && form === undefined && frozen === null) void review();
    if (!open) {
      setFrozen(null);
      setError(null);
      setAborted(false);
      setUnknown(false);
    }
    // review reads the props of this render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const sign = async (f: Frozen<P>) => {
    setPhase('signing');
    setError(null);
    setAborted(false);
    let sent = false;
    // M-B5 H-7 sweep: an answer that outlives the session (sign-out, expiry) is dropped: nothing of it reaches the next operator
    const generation = sessionGeneration();
    try {
      const envelope = await signStepUp(action, f.payload);
      sent = true;
      setPhase('checking');
      const result = await send(envelope, f.key);
      if (!stillSession(generation)) return;
      setUnknown(false);
      await onDone(result, f.payload);
    } catch (e) {
      if (!stillSession(generation)) return;
      if (isCeremonyAbort(e)) setAborted(true);
      else {
        setError(e);
        if (sent && isUnknownOutcome(e)) {
          setUnknown(true);
          props.onUnknown?.(f.payload);
        }
      }
    } finally {
      setPhase('idle');
    }
  };

  // the keys of the FROZEN object (what is signed and sent), each through its renderer: an unrendered key cannot be signed unseen
  const keys = frozen === null ? [] : (Object.keys(frozen.payload) as (keyof P & string)[]);
  return (
    <AuditModal
      open={open}
      // R7 H-3: Escape and the backdrop do nothing while the request is in flight
      onClose={busy ? ignore : onClose}
      kicker={`STEP-UP · WEBAUTHN · ${action}`}
      title={title}
      {...(initialFocus === undefined ? {} : { initialFocus })}
      footer={
        <>
          <button
            type="button"
            class="btn-neutral"
            disabled={busy}
            onClick={() => (frozen === null || form === undefined || unknown ? onClose() : setFrozen(null))}
          >
            {unknown ? 'Close' : frozen === null || form === undefined ? 'Cancel' : 'Edit'}
          </button>
          {frozen === null ? (
            form === undefined ? null : (
              <button type="button" class="btn-ink" onClick={() => void review()}>
                Review payload →
              </button>
            )
          ) : (
            <button
              type="button"
              class="btn-ember"
              data-cta="primary"
              disabled={busy}
              onClick={() => void sign(frozen)}
            >
              {phase === 'signing'
                ? 'Waiting for passkey…'
                : phase === 'checking'
                  ? 'Checking the signature…'
                  : unknown
                    ? 'Retry the same request (passkey)'
                    : `Sign with passkey & ${verb}`}
            </button>
          )}
        </>
      }
    >
      {frozen === null ? (
        (form ?? null)
      ) : (
        <>
          <p class="slab-hint" data-testid="step-up-effect">
            {effect(frozen.payload)}
          </p>
          <div class="grad-summary-strip mono">
            <span>ACTION: {action}</span>
            {/* R6 N-8: the whole digest, readable and selectable (no hover-only title) */}
            <span class={styles.wrap} data-testid="payload-sha256">
              SHA-256: {frozen.sha256}
            </span>
          </div>
          <div class="locked-surfaces-box">
            <div class="locked-box-head mono">
              <span>THE EXACT PAYLOAD YOUR PASSKEY SIGNS</span>
            </div>
            <dl class={styles.payload} data-testid="signed-payload">
              {keys.map((k) => (
                <Fragment key={k}>
                  <dt class="mono">{k}</dt>
                  <dd>{renderers[k]((frozen.payload as P)[k])}</dd>
                </Fragment>
              ))}
            </dl>
          </div>
        </>
      )}
      {unknown ? (
        <div class="form-error mono" role="alert" data-testid="unknown-outcome">
          No answer reached the back-office: this request may already have been applied. Retry the same
          request (it carries the same id, so it cannot apply twice), or close and check the queue and the
          audit log first.
        </div>
      ) : null}
      {aborted ? (
        <div class="form-error mono" role="alert">
          The passkey check was cancelled or timed out. Nothing was changed.
        </div>
      ) : error === null ? null : (
        <OpsProblem error={error} {...(props.explain === undefined ? {} : { explain: props.explain })} />
      )}
    </AuditModal>
  );
}

export interface ConfirmModalProps<R> {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly kicker: string;
  readonly title: string;
  /** What the click does, in words, and the audit-relevant fields. */
  readonly children: ComponentChildren;
  readonly confirmLabel: string;
  readonly run: (idempotencyKey: string) => Promise<R>;
  readonly onDone: (result: R) => void | Promise<void>;
  /** `false` keeps the commit disabled (a form inside the modal is not valid yet). */
  readonly ready?: boolean;
  readonly explain?: ExplainProblem;
  readonly initialFocus?: () => HTMLElement | null;
}

export function ConfirmModal<R>(props: ConfirmModalProps<R>) {
  const {
    open,
    onClose,
    kicker,
    title,
    children,
    confirmLabel,
    run,
    onDone,
    ready = true,
    initialFocus,
  } = props;
  const [key, setKey] = useState(newId);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // R7 H-3 (the R6 M-7 lock, for confirmations too): sent, and no server answer says what happened
  const [unknown, setUnknown] = useState(false);
  useEffect(() => {
    if (open && !unknown) {
      setKey(newId());
      setError(null);
    }
    // a lost answer keeps its key and its frozen form for the retry
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    const generation = sessionGeneration();
    try {
      const result = await run(key);
      if (!stillSession(generation)) return; // M-B5 H-7 sweep
      setUnknown(false);
      await onDone(result);
    } catch (e) {
      if (!stillSession(generation)) return;
      setError(e);
      if (isUnknownOutcome(e)) setUnknown(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuditModal
      open={open}
      onClose={busy ? ignore : onClose}
      kicker={kicker}
      title={title}
      {...(initialFocus === undefined ? {} : { initialFocus })}
      footer={
        <>
          <button type="button" class="btn-neutral" disabled={busy} onClick={onClose}>
            {unknown ? 'Close' : 'Cancel'}
          </button>
          <button
            type="button"
            class="btn-ember"
            data-cta="primary"
            disabled={busy || !ready}
            onClick={() => void confirm()}
          >
            {busy ? 'Working…' : unknown ? 'Retry the same request' : confirmLabel}
          </button>
        </>
      }
    >
      {/* after a lost answer the form is frozen: the retry sends exactly what was sent */}
      <fieldset class={styles.frozen} disabled={unknown} data-testid="confirm-form">
        {children}
      </fieldset>
      {unknown ? (
        <div class="form-error mono" role="alert" data-testid="unknown-outcome">
          No answer reached the back-office: this request may already have been applied. Retry the same
          request (it carries the same key and id, so it cannot apply twice), or close and check first.
        </div>
      ) : null}
      {error === null ? null : (
        <OpsProblem error={error} {...(props.explain === undefined ? {} : { explain: props.explain })} />
      )}
    </AuditModal>
  );
}

/** A labelled text input in the audit-modal's form style (`.form-field`), with its error tied by `aria-describedby`. */
export function Field({
  id,
  label,
  error,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly error?: string | null | undefined;
  readonly children: ComponentChildren;
}) {
  return (
    <div class="form-field">
      <label for={id} class="mono form-label">
        {label}
      </label>
      {children}
      {error == null ? null : (
        <div class="form-error mono" id={`${id}-error`} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** Props for an input inside a `Field`: the error id when there is one. */
export const describedBy = (
  id: string,
  error: string | null | undefined,
): { 'aria-describedby'?: string; 'aria-invalid'?: true } =>
  error == null ? {} : { 'aria-describedby': `${id}-error`, 'aria-invalid': true };

/**
 * The subject of a dialog (the ticket, the breaker, the request it acts on) and whether it is open (R5a H-1). Each `show` mints a new `key`:
 * the caller keys its modal with it, so nothing typed, chosen or answered for one subject (or one opening) survives into the next, while a
 * closing dialog stays mounted long enough to slide out and give focus back to its opener.
 */
export function useDialogSubject<T>() {
  const [state, setState] = useState<{ readonly subject: T; readonly n: number } | null>(null);
  const [open, setOpen] = useState(false);
  return {
    subject: state?.subject ?? null,
    open,
    key: state === null ? 'none' : String(state.n),
    show: (subject: T) => {
      setState((s) => ({ subject, n: (s?.n ?? 0) + 1 }));
      setOpen(true);
    },
    hide: () => setOpen(false),
  };
}

/**
 * R7 H-4 / cycle-2 M-16: every character that can render as nothing, as a space, or reorder what is read is shown as its code point, so
 * what is read is what is signed. By Unicode property, not a hand list: format characters (Cf: bidi marks incl. U+061C, U+00AD, U+180E,
 * the TAG block U+E0000-E007F used for "ASCII smuggling"), line / paragraph separators, private-use and unassigned code points, lone
 * surrogates, control characters other than tab / newline, every non-ASCII space, the invisible fillers and the variation selectors.
 */
const INVISIBLE =
  /[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u115F\u1160\u3164\uFFA0]|\p{Variation_Selector}|\u034F|\p{Cs}|(?![\t\n\r])\p{Cc}/gu;

const codePoint = (c: string): string => {
  const n = c.codePointAt(0) ?? 0;
  return n > 0xffff
    ? `\\u{${n.toString(16).toUpperCase()}}`
    : `\\u${n.toString(16).toUpperCase().padStart(4, '0')}`;
};

export const visibleText = (s: string): string => s.replace(INVISIBLE, codePoint);

/** The warnings a signed value needs beside it: a text not in NFC (looks identical, other bytes), an integer the review cannot show exactly. */
export function signedWarnings(value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v !== v.normalize('NFC'))
        out.add('NOT NFC: looks the same as another text but is signed as different bytes');
    } else if (typeof v === 'number') {
      if (Number.isInteger(v) && !Number.isSafeInteger(v))
        out.add('INTEGER BEYOND 2^53 − 1: the typed digits may have been rounded; this is the value signed');
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null) Object.values(v).forEach(walk);
  };
  walk(value);
  return [...out];
}

function Warnings({ value }: { readonly value: unknown }) {
  const list = signedWarnings(value);
  return list.length === 0 ? null : (
    <>
      {list.map((w) => (
        <span
          key={w}
          class="semantic-pill semantic-pill--amber mono"
          role="note"
          data-testid="signed-warning"
        >
          {w}
        </span>
      ))}
    </>
  );
}

export const jsonType = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v;

/** A signed JSON value as JSON, with its type: `"30"` (string) never reads like `30` (number); lines and spaces kept. */
export function JsonValue({ value }: { readonly value: unknown }) {
  return (
    <span data-testid="json-value">
      <span class={styles.typeLabel}>{jsonType(value)}</span>
      <Warnings value={value} />
      <pre class={styles.json}>{visibleText(JSON.stringify(value, null, 2))}</pre>
    </span>
  );
}

/** A signed free text, its line breaks kept, its invisible characters shown, and a warning when it is not NFC. */
export const SignedText = ({ value }: { readonly value: string }) => (
  <span>
    <Warnings value={value} />
    {visibleText(value)}
  </span>
);
