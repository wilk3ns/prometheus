import { isLocale } from '@prometheus/copy';
import { asTxScope, runTx, type Database } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import type { Locale } from '@prometheus/contracts';
import type { MailOutboxPort, MailOutboxRequest } from '../app/ports.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { RECEIPT_TEMPLATE, receiptSourceSha256, refundObligationIdOf } from '../domain/receipt-source.js';
import type { Claimed, ObligationWriter } from '../infra/obligation-store.js';
import type { HandlerOutcome } from './outcome.js';

/**
 * `SEND_RECEIPT` (ENG-T4 §4.4 `R-12`, `M-l`, `B14`; T6 TC-26 section 1): the VÕS § 55 receipt (`reason_code = VOS55`) and the settlement
 * mails (`FAILED_REFUND`, `FOREIGN_REFUND`, `MANUAL_PAYOUT`, the Scenario A outcomes, the waived swap delta). The handler no longer sends:
 * it writes the mails into `msg.outbox` and settles the obligation in ONE transaction (fence check -> enqueue x n -> settle), so a crash
 * leaves either the whole promise or none of it. The outbox dispatcher sends, the provider's DELIVERED webhook stamps VÕS § 55.
 * Personal data (names, addresses) is read at send time from the live rows; only PII-free facts enter an outbox payload.
 */
export interface ReceiptDeps {
  readonly db: Database;
  readonly writer: ObligationWriter;
  readonly outbox: MailOutboxPort;
  /** The NO_RECIPIENT alarm commits with the obligation's settlement (ops `raiseIn`). */
  readonly incidents: IncidentSinkPort;
  readonly vendor: PaymentPort;
  readonly log: (event: Record<string, unknown>) => void;
}

type Role = MailOutboxRequest['recipient']['role'];

const ROLE_PRECEDENCE: readonly Role[] = ['APPLICANT', 'GUARDIAN', 'PAYER'];

export class ReceiptHandler {
  constructor(private readonly d: ReceiptDeps) {}

  async send(claimed: Claimed): Promise<HandlerOutcome> {
    switch (claimed.ob.reasonCode) {
      case 'VOS55':
        return this.vos55(claimed);
      case 'FAILED_REFUND':
        return this.orderMail(claimed, RECEIPT_TEMPLATE.ORDER_FAILED_REFUND);
      case 'FOREIGN_REFUND':
        return this.orderMail(claimed, RECEIPT_TEMPLATE.ORDER_FOREIGN_REFUND);
      case 'MANUAL_PAYOUT':
        return this.orderMail(claimed, RECEIPT_TEMPLATE.ORDER_MANUAL_PAYOUT);
      case 'OUTCOME_SWAP_CREDIT':
        return this.outcomeMail(claimed, RECEIPT_TEMPLATE.OUTCOME_SWAP_CREDIT, 'SWAP_CREDIT');
      case 'OUTCOME_CARD_REFUND':
        return this.outcomeMail(claimed, RECEIPT_TEMPLATE.OUTCOME_CARD_REFUND, 'CARD_REFUND');
      case 'SWAP_DELTA_WAIVED':
        return this.waivedDeltaReceipt(claimed);
      default:
        return this.settle(claimed, 'MANUAL_PAYOUT_REQUIRED', 'UNKNOWN_MAIL_KIND');
    }
  }

  private async settle(
    claimed: Claimed,
    status: 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED',
    reason: string,
  ): Promise<HandlerOutcome> {
    const ok = await runTx(this.d.db, 'DEFAULT', (trx) =>
      this.d.writer.settleIn(trx, claimed, status, reason),
    );
    return ok ? { kind: 'DONE' } : { kind: 'FENCE_LOST' };
  }

  /**
   * A paid order with no address to send the VÕS § 55 receipt to settles without a mail, so the alarm is raised in the SAME transaction as
   * the settlement: either both commit or neither (a lost fence raises nothing).
   */
  private async settleNoRecipient(claimed: Claimed, orderId: string): Promise<HandlerOutcome> {
    const { d } = this;
    const settled = await runTx(d.db, 'DEFAULT', async (trx) => {
      const ok = await d.writer.settleIn(trx, claimed, 'SUCCEEDED', 'NO_RECIPIENT');
      if (ok)
        await d.incidents.raiseIn(asTxScope(trx), {
          priority: 'P1',
          category: 'RECEIPT_NO_RECIPIENT',
          dedupeKey: incidentKey('RECEIPT_NO_RECIPIENT', orderId),
          summary: { orderId },
        });
      return ok;
    });
    return settled ? { kind: 'DONE' } : { kind: 'FENCE_LOST' };
  }

  /** The one transaction of the section 1 ruling: `holdsFenceIn` -> `enqueueIn` x n -> `settleIn(SUCCEEDED, 'ENQUEUED')`. */
  private enqueueAndSettle(
    claimed: Claimed,
    requests: readonly MailOutboxRequest[],
  ): Promise<HandlerOutcome> {
    const { d } = this;
    return runTx(
      d.db,
      'DEFAULT',
      async (trx): Promise<HandlerOutcome> => {
        if (!(await d.writer.holdsFenceIn(trx, claimed))) return { kind: 'FENCE_LOST' };
        for (const request of requests) await d.outbox.enqueueIn(asTxScope(trx), request);
        return (await d.writer.settleIn(trx, claimed, 'SUCCEEDED', 'ENQUEUED'))
          ? { kind: 'DONE' }
          : { kind: 'FENCE_LOST' };
      },
      { lockTimeoutMs: 2000 },
    );
  }

  private orderRow(orderId: string) {
    return this.d.db
      .selectFrom('commerce.order as o')
      .leftJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
      .select([
        'o.id',
        'o.order_ref',
        'o.paid_by_role',
        'o.requires_guardian',
        'o.gross_eur_cents',
        'o.guardian_email',
        'o.payer_email',
        'o.vos_55_email_delivered_at',
        'o.receipt_snapshot_json',
        'o.applicant_id',
        'a.personal_email as applicant_email',
        'a.preferred_language as applicant_language',
      ])
      .where('o.id', '=', orderId)
      .executeTakeFirst();
  }

  private localeOf(language: string | null): Locale {
    return isLocale(language ?? '') ? (language as Locale) : 'en';
  }

  /**
   * VÕS § 55: the receipt to {applicant, guardian (minor), payer (PARENT order)}, ONE row per distinct address (role precedence
   * APPLICANT > GUARDIAN > PAYER), all in the group `receipt:{orderId}`. The stamp is the first verified DELIVERED of the group.
   */
  private async vos55(claimed: Claimed): Promise<HandlerOutcome> {
    const { ob } = claimed;
    if (ob.orderId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.vos_55_email_delivered_at !== null)
      return this.settle(claimed, 'SUCCEEDED', 'ALREADY_DELIVERED');
    const snapshot = o.receipt_snapshot_json as Record<string, unknown> | null;
    const locale = this.localeOf(
      typeof snapshot?.['locale'] === 'string' ? snapshot['locale'] : o.applicant_language,
    );
    const byAddress = new Map<string, Role>();
    const addRecipient = (address: string | null, role: Role): void => {
      if (address !== null && !byAddress.has(address)) byAddress.set(address, role);
    };
    addRecipient(o.applicant_email, 'APPLICANT');
    if (o.requires_guardian) addRecipient(o.guardian_email, 'GUARDIAN');
    if (o.paid_by_role === 'PARENT') addRecipient(o.payer_email, 'PAYER');
    if (byAddress.size === 0) return this.settleNoRecipient(claimed, o.id);
    const srcSha256 = receiptSourceSha256({
      snapshot: o.receipt_snapshot_json,
      orderRef: o.order_ref,
      grossEurCents: o.gross_eur_cents,
    });
    const requests = [...byAddress.entries()]
      .sort(([, a], [, b]) => ROLE_PRECEDENCE.indexOf(a) - ROLE_PRECEDENCE.indexOf(b))
      .map(([email, role]): MailOutboxRequest => ({
        idempotencyKey: `receipt:${o.id}:${role}`,
        applicantId: o.applicant_id,
        orderId: o.id,
        group: { key: `receipt:${o.id}` },
        recipient: { role, email },
        templateKey: RECEIPT_TEMPLATE.VOS55,
        locale,
        payload: { src_sha256: srcSha256 },
      }));
    return this.enqueueAndSettle(claimed, requests);
  }

  /** `email.order_failed_refunded.*` / `duplicate_charge_refunded.*` / `manual_payout_required.*`: to the payer. */
  private async orderMail(claimed: Claimed, templateKey: string): Promise<HandlerOutcome> {
    const { ob } = claimed;
    if (ob.orderId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.applicant_id === null)
      return this.settle(claimed, 'SUCCEEDED', 'APPLICANT_ERASED');
    const recipient: MailOutboxRequest['recipient'] | undefined =
      o.payer_email !== null
        ? { role: 'PAYER', email: o.payer_email }
        : o.guardian_email !== null
          ? { role: 'GUARDIAN', email: o.guardian_email }
          : o.applicant_email !== null
            ? { role: 'APPLICANT', email: o.applicant_email }
            : undefined;
    if (recipient === undefined) return this.settle(claimed, 'SUCCEEDED', 'NO_RECIPIENT');
    const amount = await this.refundAmount(claimed, o.gross_eur_cents);
    return this.enqueueAndSettle(claimed, [
      {
        idempotencyKey: ob.dedupeKey,
        applicantId: o.applicant_id,
        orderId: o.id,
        recipient,
        templateKey,
        locale: this.localeOf(o.applicant_language),
        payload: { amount_cents: amount.toString() },
      },
    ]);
  }

  /** `email.refund_or_credit.*` after a Scenario A choice (S-4): the credit minted, or the cents that went back to the card. */
  private async outcomeMail(
    claimed: Claimed,
    templateKey: string,
    choice: 'SWAP_CREDIT' | 'CARD_REFUND',
  ): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    if (ob.orderId === null || ob.orderItemId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.applicant_id === null || o.applicant_email === null)
      return this.settle(claimed, 'SUCCEEDED', 'APPLICANT_ERASED');
    const item = await d.db
      .selectFrom('commerce.order_item')
      .select('refunded_eur_cents')
      .where('id', '=', ob.orderItemId)
      .executeTakeFirst();
    const credit = await d.db
      .selectFrom('commerce.credit_ledger')
      .select('amount_eur_cents')
      .where('order_item_id', '=', ob.orderItemId)
      .where('reason_code', '=', 'SCENARIO_A')
      .where('supersedes_id', 'is', null)
      .where('split_from_id', 'is', null)
      .executeTakeFirst();
    const amount = BigInt(
      choice === 'CARD_REFUND' ? (item?.refunded_eur_cents ?? 0) : (credit?.amount_eur_cents ?? 0),
    );
    return this.enqueueAndSettle(claimed, [
      {
        idempotencyKey: ob.dedupeKey,
        applicantId: o.applicant_id,
        orderId: o.id,
        recipient: { role: 'APPLICANT', email: o.applicant_email },
        templateKey,
        locale: this.localeOf(o.applicant_language),
        payload: { amount_cents: amount.toString() },
      },
    ]);
  }

  /**
   * B10: the receipt of a sub-EUR-0.50 swap difference waived by the company (the renderer prints the verbatim waived-delta footer). The
   * university and program names are public catalogue data and are pinned in the payload NOW, so the mail a retry sends is the mail promised
   * (the renderer never reads the wiki).
   */
  private async waivedDeltaReceipt(claimed: Claimed): Promise<HandlerOutcome> {
    const { ob } = claimed;
    if (ob.orderId === null || ob.orderItemId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.applicant_id === null || o.applicant_email === null)
      return this.settle(claimed, 'SUCCEEDED', 'APPLICANT_ERASED');
    const item = await this.d.db
      .selectFrom('commerce.order_item as i')
      .innerJoin('wiki.program as p', 'p.id', 'i.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['p.name_en as program', 'u.name_en as university'])
      .where('i.id', '=', ob.orderItemId)
      .executeTakeFirst();
    if (item === undefined) return this.settle(claimed, 'SUCCEEDED', 'ITEM_GONE');
    return this.enqueueAndSettle(claimed, [
      {
        idempotencyKey: ob.dedupeKey,
        applicantId: o.applicant_id,
        orderId: o.id,
        recipient: { role: 'APPLICANT', email: o.applicant_email },
        templateKey: RECEIPT_TEMPLATE.SWAP_DELTA_WAIVED,
        locale: this.localeOf(o.applicant_language),
        payload: { university_name: item.university, program_name: item.program },
      },
    ]);
  }

  /** The refunded amount the mail names: the refund obligation's own amount, else the charge the vendor reports. */
  private async refundAmount(claimed: Claimed, orderGross: string | bigint | number): Promise<bigint> {
    const pi = claimed.ob.paymentIntentId;
    const refundObId = refundObligationIdOf(claimed.ob.dedupeKey);
    if (refundObId !== undefined) {
      const r = await this.d.db
        .selectFrom('commerce.settlement_obligation')
        .select('amount_eur_cents')
        .where('id', '=', refundObId)
        .where('kind', 'in', ['FULL_REFUND', 'PARTIAL_REFUND'])
        .executeTakeFirst();
      if (r?.amount_eur_cents !== null && r?.amount_eur_cents !== undefined)
        return BigInt(r.amount_eur_cents);
    }
    if (pi === null) return BigInt(orderGross);
    return (await this.d.vendor.retrievePaymentFacts(pi)).amountCents;
  }
}
