import { ApiProblemError, failureView } from '@prometheus/api-client';
import { ProblemNote } from './states';

/**
 * The ops-api's refusals in the back-office's own words. The server names WHY with a machine reason in the problem's `detail`
 * (`TICKET_HELD_BY_ANOTHER_ADMIN`, the refund gate's `CAP_EXCEEDED`, a settlement rule's `PAYEE_NOT_VERIFIED`, ...) or, for a price list, a
 * stable refusal code in `field_errors` (`pricing-services.ts`). Only a detail this table knows is turned into words; an unknown machine token is shown as the
 * code it is; free server text is never rendered (it is developer English and may echo input). Everything else falls back to the shared
 * presenter (`ProblemNote`).
 */
export interface OpsMessage {
  readonly title: string;
  readonly body: string;
}

const BY_REASON: Readonly<Record<string, OpsMessage>> = {
  // the refund gate (commerce.refund_approve_core, REFUND_APPROVE)
  ROLE: {
    title: 'Your role may not approve this',
    body: 'The approval gate refused your role for this request. An approver whose role holds REFUND_APPROVE must sign it.',
  },
  CAP_EXCEEDED: {
    title: 'Above your approval ceiling',
    body: 'The amount is over the ceiling of your role (and your personal cap). An approver with a higher ceiling must approve it.',
  },
  IS_CREATOR: {
    title: 'Four-eyes rule',
    body: 'You created this refund request, so you cannot be its approver. Another approver must sign it.',
  },
  STEP_UP_MISSING: {
    title: 'Passkey confirmation not found',
    body: 'The database did not find your passkey confirmation of this exact request. Sign it again.',
  },
  // the Discrepancy Inbox (compare-and-swap transitions)
  TICKET_HELD_BY_ANOTHER_ADMIN: {
    title: 'Held by another operator',
    body: 'Someone else claimed this ticket first. Only its assignee can close it.',
  },
  TICKET_OPEN: {
    title: 'Ticket is open',
    body: 'The ticket is still OPEN: claim it before you close it, or reload.',
  },
  TICKET_IN_PROGRESS: {
    title: 'Already claimed',
    body: 'The ticket is already IN_PROGRESS. Reload to see who holds it.',
  },
  TICKET_RESOLVED: {
    title: 'Already resolved',
    body: 'The ticket was resolved meanwhile. Reload the inbox.',
  },
  TICKET_DISMISSED: {
    title: 'Already dismissed',
    body: 'The ticket was dismissed meanwhile. Reload the inbox.',
  },
  // orders
  SIBLING_NOT_HELD: { title: 'No sibling hold', body: 'This order is not held for sibling review.' },
  SIBLING_OVERRIDE_CAP_REACHED: {
    title: 'Override cap reached',
    body: 'This card already has the maximum sibling overrides for the season (security/01 §3.2).',
  },
  SIBLING_ALREADY_OVERRIDDEN: {
    title: 'Already released',
    body: 'The sibling hold of this order was already released.',
  },
  PROMO_CODE_TAKEN: {
    title: 'Code already exists',
    body: 'A promo code with these characters already exists. Choose another.',
  },
  // settlement (ENG-T4 section 4.4 rules)
  VENDOR_FACTS_UNAVAILABLE: {
    title: 'Stripe facts unavailable',
    body: 'The ops-api could not read the payment facts it must check first. Retry shortly, or use the ops_admin CLI.',
  },
  EXTERNAL_REF_INVALID: {
    title: 'External reference invalid',
    body: 'The bank or Stripe reference does not have the expected form.',
  },
  EXTERNAL_REF_PREFIX_MISMATCH: {
    title: 'Reference does not match',
    body: 'The external reference prefix does not match the chosen resolution.',
  },
  TICKET_REF_INVALID: { title: 'Ticket reference invalid', body: 'A ticket reference reads OPS-<number>.' },
  NOTE_CODE_MISMATCH: {
    title: 'Note does not fit',
    body: 'This note code does not fit the chosen action or resolution.',
  },
  RESOLUTION_REQUIRES_NO_ORDER: {
    title: 'Resolution needs an unknown order',
    body: 'This resolution is for obligations without an order.',
  },
  RESOLUTION_REQUIRES_ORDER: {
    title: 'Resolution needs an order',
    body: 'This resolution is for obligations of a known order.',
  },
  RESOLUTION_KIND_MISMATCH: {
    title: 'Wrong resolution',
    body: 'The resolution does not match the kind of this obligation.',
  },
  PAYEE_NOT_VERIFIED: {
    title: 'Payee not verified',
    body: 'Confirm that the payee is the same person as the payer before settling.',
  },
  VENDOR_FACTS_MISMATCH: {
    title: 'Stripe disagrees',
    body: 'The payment facts at Stripe contradict this resolution.',
  },
  RESOLUTION_ARGS_INVALID: {
    title: 'Arguments invalid',
    body: 'This combination of action, resolution and references is not accepted.',
  },
  // break-glass, Art. 9 (shown if a module of this app ever reaches them)
  ART9_MEDICAL_LOCK: {
    title: 'Art. 9 lock',
    body: 'Health documents are for SUPER_ADMIN and OPS_MANAGER only (lock L3).',
  },
};

/**
 * The price-list refusals of `apps/core/src/modules/admin/app/pricing-services.ts` (REFUSAL_STATUS): the server names each by its stable code in
 * `field_errors[{ path: 'refusal', message: <code> }]` (C-14 closed by builder); the sentence in `detail` is never matched. `test/r6.test.tsx`
 * pins this table to the server's codes, both ways.
 */
export const BY_PRICING_CODE: Readonly<Record<string, OpsMessage>> = {
  ID_CONFLICT: {
    title: 'A proposal with this id already exists',
    body: 'It was recorded with different details. Reload the price lists before proposing again.',
  },
  SCHEDULE_CONFLICT: {
    title: 'Another list at that instant',
    body: 'Another price list is already scheduled to take effect at that instant. Choose another time or cancel that list first.',
  },
  STATE: {
    title: 'Price list changed state',
    body: 'This price list is no longer in a state that allows this action (it was decided, withdrawn or has taken effect). Reload.',
  },
  SELF_APPROVAL_TOO_SOON: {
    title: 'Own proposal: 24-hour rule',
    body: 'A SUPER_ADMIN may approve their own proposal only when it takes effect at least 24 hours after the approval.',
  },
  EFFECTIVE_TOO_SOON: {
    title: 'Takes effect too soon',
    body: 'A price list takes effect at least 5 minutes after its approval (24 hours for your own proposal), and can be cancelled until 60 seconds before.',
  },
  MAX_STEP_25: {
    title: 'Step too large',
    body: 'A tier moves at most 25% against the list in force, per edit.',
  },
  ROLE: {
    title: 'Not part of your role',
    body: 'The database refused this price-list decision for your role.',
  },
};

const BY_CODE: Readonly<Record<string, OpsMessage>> = {
  ROLE_PERMISSION_STALE: {
    title: 'The permission table changed',
    body: 'Someone changed this capability since you loaded it. Reload the table and make the change again.',
  },
  ROLE_PERMISSION_LOCKED: {
    title: 'Locked change',
    body: 'This role set breaks a lock (SUPER_ADMIN stays in every set; some capabilities have a fixed ceiling).',
  },
  ROLE_PERMISSION_NO_CHANGE: {
    title: 'Nothing to change',
    body: 'The roles you chose are the ones the capability already has.',
  },
  DUPLICATE_REQUEST: {
    title: 'A request with this id already exists',
    body: 'It was recorded with different details. Check its queue (for a refund, the approval queue) and the audit log before opening another request.',
  },
  STEP_UP_REQUIRED: {
    title: 'Passkey confirmation required',
    body: 'The server needs a fresh passkey confirmation of this exact action. Sign it again.',
  },
};

const TOKEN = /^[A-Z][A-Z0-9_]{2,63}$/;

/** The words for a failure, or `null` when the shared presenter should speak. */
export function opsMessage(error: unknown): (OpsMessage & { readonly code?: string }) | null {
  if (!(error instanceof ApiProblemError)) return null;
  const priceCode = error.problem.field_errors?.find((f) => f.path === 'refusal')?.message;
  if (priceCode !== undefined) {
    const known = BY_PRICING_CODE[priceCode];
    if (known !== undefined) return known;
  }
  const detail = error.problem.detail;
  if (detail !== undefined) {
    const known = BY_REASON[detail];
    if (known !== undefined) return known;
  }
  const byCode = BY_CODE[error.problem.code];
  if (byCode !== undefined) return byCode;
  // an unknown machine reason is a code an operator can quote; never a sentence
  if (detail !== undefined && TOKEN.test(detail) && error.problem.status !== 403)
    return {
      title: 'Refused by the server',
      body: 'The server refused this action with the reason code',
      code: detail,
    };
  if (error.problem.status === 403)
    return {
      title: 'Not part of your role',
      body: 'The ops-api refused this action for your role (HTTP 403).',
    };
  return null;
}

/** The field paths a 400/422 named (never the server's per-field message). */
export function fieldPaths(error: unknown): readonly string[] {
  return (failureView(error).field_errors ?? []).map((f) => f.path);
}

export function OpsProblem({ error, onRetry }: { readonly error: unknown; readonly onRetry?: () => void }) {
  const m = opsMessage(error);
  if (m === null) return <ProblemNote error={error} {...(onRetry === undefined ? {} : { onRetry })} />;
  const status = failureView(error).status;
  return (
    <div class="triage-empty" role="alert" data-testid={status === 403 ? 'forbidden' : 'problem'}>
      <strong>{m.title}.</strong> {m.body}
      {m.code === undefined ? null : (
        <>
          {' '}
          <span class="mono">{m.code}</span>.
        </>
      )}
    </div>
  );
}
