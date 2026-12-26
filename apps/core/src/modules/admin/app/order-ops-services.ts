import { ApiError, type STEP_UP_ACTIONS } from '@prometheus/contracts';
import type { z } from 'zod';
import { auditState, settlementAuditAction } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type {
  MailResendPort,
  OrderPiiPort,
  PromoMintPort,
  SiblingHoldPort,
  SettlementRefused,
  SettlementResolvePort,
  SettlementVendorFacts,
} from './money-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';

type SiblingPayload = z.output<(typeof STEP_UP_ACTIONS)['SIBLING_CARD_OVERRIDE']['payload']>;
type PromoPayload = z.output<(typeof STEP_UP_ACTIONS)['PROMO_MINT']['payload']>;
type RedactPayload = z.output<(typeof STEP_UP_ACTIONS)['ORDER_PII_REDACT']['payload']>;
type MailPayload = z.output<(typeof STEP_UP_ACTIONS)['OPS_MAIL_RESEND']['payload']>;
type SettlementPayload = z.output<(typeof STEP_UP_ACTIONS)['SETTLEMENT_RESOLVE']['payload']>;

/**
 * `POST /admin/orders/:orderId/resolve-sibling-hold` (docs/08 L105): releases the referral reward held for sibling review. The database refuses the third distinct
 * passport on one card in a season: a refusal is a 409 and rolls the consumed challenge back with the transaction.
 */
export class SiblingHoldService {
  constructor(private readonly holds: SiblingHoldPort) {}

  async resolve(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: SiblingPayload,
  ): Promise<ActionOutcome<{ order_id: string; released: number }>> {
    return withStepUpRefusal(async () => {
      const out = await this.holds.release(tx.scope, {
        orderId: p.order_id,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
      });
      switch (out.kind) {
        case 'ORDER_NOT_FOUND':
          throw new ApiError('NOT_FOUND');
        case 'NOT_HELD':
          throw new ApiError('STATE_CONFLICT', 'SIBLING_NOT_HELD');
        case 'CAP_REACHED':
          throw new ApiError('STATE_CONFLICT', 'SIBLING_OVERRIDE_CAP_REACHED');
        case 'ALREADY_OVERRIDDEN':
          throw new ApiError('STATE_CONFLICT', 'SIBLING_ALREADY_OVERRIDDEN');
        case 'RELEASED':
          return {
            result: { order_id: p.order_id, released: out.heads },
            audit: {
              action: 'SIBLING_HOLD_RESOLVE',
              targetType: 'ORDER',
              targetId: p.order_id,
              after: auditState({ released_count: out.heads }),
              reason: p.reason,
            },
          };
      }
    });
  }
}

/** `POST /admin/promos` (ENG-T6 L175, U-6 interim): one partner or ambassador code; the discount is not a field. */
export class PromoMintService {
  constructor(private readonly promos: PromoMintPort) {}

  async mint(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: PromoPayload,
  ): Promise<ActionOutcome<{ code: string; kind: string }>> {
    const out = await this.mintOnce(tx, principal, proof, p);
    if (out.kind === 'CODE_TAKEN') throw new ApiError('DUPLICATE_REQUEST', 'PROMO_CODE_TAKEN');
    return {
      result: { code: p.code, kind: p.kind },
      audit: {
        action: 'PROMO_MINT',
        targetType: 'PROMO_CODE',
        targetId: `PROMO:${p.code}`,
        after: auditState({
          promo_kind: p.kind,
          ...(p.partner_bounty_cents === undefined ? {} : { bounty_cents: p.partner_bounty_cents }),
        }),
        reason: p.reason,
      },
    };
  }

  private mintOnce(tx: AdminTx, principal: AdminPrincipal, proof: StepUpProof, p: PromoPayload) {
    return withStepUpRefusal(() =>
      this.promos.mint(tx.scope, {
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        code: p.code,
        kind: p.kind,
        beneficiaryRef: p.beneficiary_ref,
        partnerBountyCents: p.partner_bounty_cents,
        reason: p.reason,
      }),
    );
  }
}

/** `POST /admin/orders/:orderId/pii-redact` and `POST /admin/settlement-obligations/:obligationId/mail-resend`: the 0020 definers, each behind its route. */
export class OrderOpsService {
  constructor(
    private readonly orders: OrderPiiPort,
    private readonly mail: MailResendPort,
  ) {}

  async redact(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: RedactPayload,
  ): Promise<ActionOutcome<{ order_id: string; redacted: number }>> {
    return withStepUpRefusal(async () => {
      const out = await this.orders.redact(tx.scope, {
        orderId: p.order_id,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
      });
      if (out.kind === 'ORDER_NOT_FOUND') throw new ApiError('NOT_FOUND');
      return {
        result: { order_id: p.order_id, redacted: out.rows },
        audit: {
          action: 'ORDER_PII_REDACT',
          targetType: 'ORDER',
          targetId: p.order_id,
          after: auditState({ redacted_count: out.rows }),
          reason: p.reason,
        },
      };
    });
  }

  async resendMail(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: MailPayload,
  ): Promise<ActionOutcome<{ obligation_id: string; enqueued: boolean }>> {
    return withStepUpRefusal(async () => {
      const out = await this.mail.enqueue(tx.scope, {
        sourceObligationId: p.source_obligation_id,
        template: p.template,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
      });
      if (out.kind === 'SOURCE_NOT_FOUND') throw new ApiError('NOT_FOUND');
      if (out.kind === 'SOURCE_NOT_ELIGIBLE')
        throw new ApiError('STATE_CONFLICT', 'MAIL_SOURCE_NOT_ELIGIBLE');
      return {
        result: { obligation_id: out.obligationId, enqueued: out.inserted },
        audit: {
          action: out.inserted ? 'OPS_MAIL_RESEND' : 'OPS_MAIL_RESEND_REPLAY',
          targetType: 'SETTLEMENT_OBLIGATION',
          targetId: p.source_obligation_id,
          after: auditState({
            template_code: p.template === 'manual' ? 'TEMPLATE_MANUAL' : 'TEMPLATE_FAILED_REFUND',
            mail_inserted: out.inserted,
          }),
          reason: `mail ${p.template} requested`,
        },
      };
    });
  }
}

/** The refusals of the resolution rules that are about the CALLER's arguments (422); every other refusal is a state of the obligation (409). */
const ARGUMENT_REFUSALS: ReadonlySet<string> = new Set([
  'EXTERNAL_REF_INVALID',
  'TICKET_REF_INVALID',
  'NOTE_CODE_MISMATCH',
  'EXTERNAL_REF_PREFIX_MISMATCH',
  'RESOLUTION_REQUIRES_NO_ORDER',
  'RESOLUTION_REQUIRES_ORDER',
  'RESOLUTION_KIND_MISMATCH',
  'PAYEE_NOT_VERIFIED',
  'VENDOR_FACTS_MISMATCH',
  'RESOLUTION_ARGS_INVALID',
]);

function settlementRefusal(out: SettlementRefused): ApiError {
  if (out.kind === 'NOT_FOUND') return new ApiError('NOT_FOUND');
  return out.stale || !ARGUMENT_REFUSALS.has(out.refusal)
    ? new ApiError('STATE_CONFLICT', out.refusal)
    : new ApiError('VALIDATION_FAILED', out.refusal, { status: 422 });
}

/** The two settlement routes share one signed payload: each refuses the other's action. */
function resolveActionOf(p: SettlementPayload): Exclude<SettlementPayload['action'], 'RETRY_NOW'> {
  if (p.action === 'RETRY_NOW') throw new ApiError('VALIDATION_FAILED', 'RETRY_NOW_HAS_ITS_OWN_ROUTE');
  return p.action;
}

/** What a retry signs: the ticket that says what was fixed, and none of the facts of a resolution. */
function retryTicketOf(p: SettlementPayload): string {
  if (
    p.action !== 'RETRY_NOW' ||
    p.note_code !== 'RETRY_AFTER_CAUSE_FIXED' ||
    p.ticket_ref === null ||
    p.resolution !== null ||
    p.external_ref !== null ||
    p.payee_verified_same_as_payer
  )
    throw new ApiError('VALIDATION_FAILED', 'RETRY_NOW_ARGS_INVALID');
  return p.ticket_ref;
}

/** `POST /admin/settlement-obligations/:obligationId/resolve` (ENG-T4 section 4.4 as an admin route): claim, abort a claim, or settle one manual payout. */
const isVendorFacts = (v: unknown): v is SettlementVendorFacts =>
  typeof v === 'object' && v !== null && 'disputes' in v && 'refunds' in v && 'paymentIntentId' in v;

export class SettlementResolveService {
  constructor(private readonly settlements: SettlementResolvePort) {}

  /** Before the transaction: the vendor facts. Without them (no read-only vendor key, or the vendor is silent) the route answers a clean 503 and the `ops_admin` CLI stays the path. */
  async gather(p: SettlementPayload): Promise<SettlementVendorFacts> {
    const out = await this.settlements.gatherVendorFacts({
      obligationId: p.obligation_id,
      action: resolveActionOf(p),
    });
    if (out.kind === 'UNAVAILABLE') throw new ApiError('SERVICE_UNAVAILABLE', 'VENDOR_FACTS_UNAVAILABLE');
    return out.facts;
  }

  async resolve(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: SettlementPayload,
    gathered: unknown,
  ): Promise<ActionOutcome<{ obligation_id: string; action: string; credits_released: boolean }>> {
    if (!isVendorFacts(gathered)) throw new ApiError('INTERNAL');
    return withStepUpRefusal(async () => {
      const out = await this.settlements.resolve(
        tx.scope,
        {
          obligationId: p.obligation_id,
          adminId: principal.adminId,
          challengeSha256: proof.challengeSha256,
          action: resolveActionOf(p),
          resolution: p.resolution,
          externalRef: p.external_ref,
          noteCode: p.note_code,
          ticketRef: p.ticket_ref,
          payeeVerifiedSameAsPayer: p.payee_verified_same_as_payer,
        },
        gathered,
      );
      if (out.kind !== 'DONE') throw settlementRefusal(out);
      return {
        result: { obligation_id: p.obligation_id, action: out.action, credits_released: out.creditsReleased },
        audit: {
          action: settlementAuditAction(out.action),
          targetType: 'SETTLEMENT_OBLIGATION',
          targetId: p.obligation_id,
          after: auditState({
            note_code: p.note_code,
            ...(p.resolution === null ? {} : { resolution_code: p.resolution }),
            credits_released: out.creditsReleased,
          }),
          reason: `settlement ${out.action}: ${p.note_code}`,
        },
      };
    });
  }

  /** `POST /admin/settlement-obligations/:obligationId/retry-now` (ENG-T8 P13): an obligation in backoff is tried again at once, for a named ticket. */
  async retryNow(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: SettlementPayload,
  ): Promise<ActionOutcome<{ obligation_id: string; action: 'RETRY_NOW' }>> {
    const ticketRef = retryTicketOf(p);
    return withStepUpRefusal(async () => {
      const out = await this.settlements.retryNow(tx.scope, {
        obligationId: p.obligation_id,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        ticketRef,
      });
      if (out.kind !== 'DONE') throw settlementRefusal(out);
      return {
        result: { obligation_id: p.obligation_id, action: 'RETRY_NOW' },
        audit: {
          action: settlementAuditAction('RETRY_NOW'),
          targetType: 'SETTLEMENT_OBLIGATION',
          targetId: p.obligation_id,
          after: auditState({ note_code: p.note_code }),
          reason: `settlement RETRY_NOW: ${p.note_code}`,
        },
      };
    });
  }
}
