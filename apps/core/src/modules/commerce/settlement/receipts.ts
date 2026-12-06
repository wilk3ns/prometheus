import type { Locale } from '@prometheus/contracts';
import { isLocale } from '@prometheus/copy';
import { runTx, type Database } from '@prometheus/db';
import { MailDeliveryError, type MailTransportPort, type PaymentPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { appendAttestationIn, type FieldDigester } from '../../compliance/index.js';
import { copyText } from '@prometheus/copy';
import {
  renderOrderMail,
  renderReceipt,
  renderRefundOrCredit,
  type OrderMailKind,
} from '../app/copy-bound.js';
import type { CommerceConfig } from '../app/ports.js';
import { lockOrder } from '../infra/locks.js';
import type { Claimed, ObligationWriter } from '../infra/obligation-store.js';
import type { HandlerOutcome } from './outcome.js';

/**
 * `SEND_RECEIPT` (ENG-T4 §4.4 `R-12`, `M-l`, `B14`): the VÕS § 55 receipt (`reason_code = VOS55`) and the three
 * settlement mails (`FAILED_REFUND`, `FOREIGN_REFUND`, `MANUAL_PAYOUT`). Personal data (names, emails) is read here,
 * at send time, from the live rows: it never enters an obligation, a log, or the PII-free receipt snapshot.
 */
export interface ReceiptDeps {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly writer: ObligationWriter;
  readonly digester: FieldDigester;
  readonly mail: MailTransportPort;
  readonly vendor: PaymentPort;
  readonly config: CommerceConfig;
  readonly log: (event: Record<string, unknown>) => void;
}

interface Snapshot {
  readonly lines: ReadonlyArray<{ name: string; cashCents: bigint }>;
  readonly taxFooter: string | null;
  readonly locale: Locale;
}

type Sent = 'DELIVERED' | 'PERMANENT' | 'TRANSIENT';

const text = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

export class ReceiptSender {
  constructor(private readonly d: ReceiptDeps) {}

  async send(claimed: Claimed): Promise<HandlerOutcome> {
    switch (claimed.ob.reasonCode) {
      case 'VOS55':
        return this.vos55(claimed);
      case 'FAILED_REFUND':
      case 'FOREIGN_REFUND':
      case 'MANUAL_PAYOUT':
        return this.orderMail(claimed, claimed.ob.reasonCode);
      case 'OUTCOME_SWAP_CREDIT':
      case 'OUTCOME_CARD_REFUND':
        return this.outcomeMail(
          claimed,
          claimed.ob.reasonCode === 'OUTCOME_SWAP_CREDIT' ? 'SWAP_CREDIT' : 'CARD_REFUND',
        );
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

  private async deliver(
    to: string,
    mail: { subject: string; html: string },
    locale: Locale,
    key: string,
  ): Promise<Sent> {
    try {
      await this.d.mail.send({
        to,
        subject: mail.subject,
        html: mail.html,
        language: locale,
        idempotencyKey: key,
      });
      return 'DELIVERED';
    } catch (error) {
      if (error instanceof MailDeliveryError && error.permanent) return 'PERMANENT';
      return 'TRANSIENT';
    }
  }

  private async orderRow(orderId: string) {
    return this.d.db
      .selectFrom('commerce.order as o')
      .leftJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
      .select([
        'o.id',
        'o.order_ref',
        'o.status',
        'o.paid_by_role',
        'o.requires_guardian',
        'o.gross_eur_cents',
        'o.guardian_email',
        'o.payer_email',
        'o.vos_55_email_delivered_at',
        'o.receipt_snapshot_json',
        'o.applicant_id',
        'a.personal_email as applicant_email',
        'a.full_name_latin as applicant_name',
        'a.preferred_language as applicant_language',
      ])
      .where('o.id', '=', orderId)
      .executeTakeFirst();
  }

  private snapshotOf(raw: unknown, fallback: Locale): Snapshot {
    const s = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const lines = Array.isArray(s['lines']) ? (s['lines'] as Array<Record<string, unknown>>) : [];
    const locale = typeof s['locale'] === 'string' && isLocale(s['locale']) ? s['locale'] : fallback;
    return {
      lines: lines.map((l) => ({
        name: `${text(l['university_title'])} — ${text(l['program_title'], text(l['program_id']))}`,
        cashCents: BigInt(Number(l['effective_cash_eur_cents'] ?? 0)),
      })),
      taxFooter: typeof s['tax_footer'] === 'string' ? s['tax_footer'] : null,
      locale,
    };
  }

  /** VÕS § 55 (<= 60 s): the receipt to {applicant, guardian (minor), payer (PARENT order)}, then the delivery proof. */
  private async vos55(claimed: Claimed): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    if (ob.orderId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.vos_55_email_delivered_at !== null)
      return this.settle(claimed, 'SUCCEEDED', 'ALREADY_DELIVERED');
    const fallbackLocale: Locale = isLocale(o.applicant_language ?? '')
      ? (o.applicant_language as Locale)
      : 'en';
    const snap = this.snapshotOf(o.receipt_snapshot_json, fallbackLocale);
    // R-12 recipients, deduplicated by address; a shared address keeps every role it holds (roles are logged, addresses never)
    const byAddress = new Map<string, string[]>();
    const addRecipient = (address: string | null, role: string): void => {
      if (address === null) return;
      byAddress.set(address, [...(byAddress.get(address) ?? []), role]);
    };
    addRecipient(o.applicant_email, 'APPLICANT');
    if (o.requires_guardian) addRecipient(o.guardian_email, 'GUARDIAN');
    if (o.paid_by_role === 'PARENT') addRecipient(o.payer_email, 'PAYER');
    const recipients = [...byAddress.entries()];
    const snapshot = o.receipt_snapshot_json as Record<string, unknown> | null;
    const mail = renderReceipt({
      locale: snap.locale,
      orderRef: o.order_ref,
      studentFullName: o.applicant_name ?? '',
      grossCents: BigInt(o.gross_eur_cents),
      lines: snap.lines,
      portalUrl: d.config.appPublicOrigin,
      jurisdiction: text(snapshot?.['tax_jurisdiction']),
      azVatRegime:
        snapshot?.['az_vat_regime'] === 'POST_STS_INCLUSIVE' ? 'POST_STS_INCLUSIVE' : 'PRE_STS_BETA',
      taxFooter: snap.taxFooter,
    });
    const results: Sent[] = [];
    for (const [i, [to]] of recipients.entries()) {
      results.push(await this.deliver(to, mail, snap.locale, `receipt:${o.id}:${i}`));
    }
    if (results.includes('DELIVERED')) {
      // consult-3 Q7: one delivered recipient is the delivery proof; any recipient that did not receive it is surfaced
      const undelivered = recipients.flatMap(([, roles], i) => (results[i] === 'DELIVERED' ? [] : roles));
      if (undelivered.length > 0)
        d.log({ event: 'RECEIPT_RECIPIENT_UNDELIVERED', severity: 'P1', orderId: o.id, roles: undelivered });
      return this.recordDelivery(claimed, o, snap.locale, recipients.length);
    }
    if (results.length > 0 && results.every((r) => r === 'PERMANENT')) {
      d.log({ event: 'RECEIPT_BOUNCED_PORTAL_FALLBACK', severity: 'P1', orderId: o.id });
      return this.settle(claimed, 'SUCCEEDED', 'DELIVERY_BOUNCED_PORTAL_FALLBACK');
    }
    return { kind: 'REARM', error: 'RECEIPT_MAILER_UNAVAILABLE' };
  }

  /** `vos_55_email_delivered_at` + the chained DELIVERY_PROOF, in one commit with the settlement (idempotent per order). */
  private recordDelivery(
    claimed: Claimed,
    o: NonNullable<Awaited<ReturnType<ReceiptSender['orderRow']>>>,
    locale: Locale,
    recipients: number,
  ): Promise<HandlerOutcome> {
    const { d } = this;
    return runTx(
      d.db,
      'DEFAULT',
      async (trx): Promise<HandlerOutcome> => {
        if (!(await d.writer.holdsFenceIn(trx, claimed))) return { kind: 'FENCE_LOST' };
        await lockOrder(trx, o.id);
        const cur = await trx
          .selectFrom('commerce.order')
          .select([
            'vos_55_email_delivered_at',
            'guardian_name',
            'guardian_email',
            'applicant_id',
            'payer_email',
          ])
          .where('id', '=', o.id)
          .executeTakeFirst();
        const now = d.clock.now();
        if (cur !== undefined && cur.vos_55_email_delivered_at === null) {
          await trx
            .updateTable('commerce.order')
            .set({ vos_55_email_delivered_at: now })
            .where('id', '=', o.id)
            .execute();
          // an erased account (U-2) still gets its legally required proof, but chained WITHOUT personal data
          const erased = cur.applicant_id === null;
          await appendAttestationIn(trx, d.digester, {
            id: d.ids.next(),
            orderId: o.id,
            kind: 'DELIVERY_PROOF',
            items: [
              {
                copy_key: 'email.order_confirmed.body',
                order_ref: o.order_ref,
                gross_eur_cents: Number(o.gross_eur_cents),
                recipients,
              },
            ],
            locale,
            signedAtUtc: now,
            clientIp: null,
            userAgent: null,
            cardholderEmail: erased ? null : cur.payer_email,
            guardianName: erased ? null : cur.guardian_name,
            guardianEmail: erased ? null : cur.guardian_email,
            vos55EmailDeliveredAt: now,
          });
        }
        return (await d.writer.settleIn(trx, claimed, 'SUCCEEDED', 'DELIVERED'))
          ? { kind: 'DONE' }
          : { kind: 'FENCE_LOST' };
      },
      { lockTimeoutMs: 2000 },
    );
  }

  /** `email.order_failed_refunded.*` / `duplicate_charge_refunded.*` / `manual_payout_required.*`: to the payer. */
  private async orderMail(claimed: Claimed, kind: OrderMailKind): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    if (ob.orderId === null) return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.applicant_id === null)
      return this.settle(claimed, 'SUCCEEDED', 'APPLICANT_ERASED');
    const to = o.payer_email ?? o.guardian_email ?? o.applicant_email;
    if (to === null) return this.settle(claimed, 'SUCCEEDED', 'NO_RECIPIENT');
    const locale: Locale = isLocale(o.applicant_language ?? '') ? (o.applicant_language as Locale) : 'en';
    const amount = await this.refundAmount(claimed, o.gross_eur_cents);
    const mail = renderOrderMail(kind, {
      locale,
      orderRef: o.order_ref,
      amountCents: amount,
      portalUrl: d.config.appPublicOrigin,
    });
    const result = await this.deliver(to, mail, locale, ob.dedupeKey);
    if (result === 'TRANSIENT') return { kind: 'REARM', error: 'MAILER_UNAVAILABLE' };
    if (result === 'PERMANENT') d.log({ event: 'ORDER_MAIL_BOUNCED', severity: 'P1', kind, orderId: o.id });
    return this.settle(claimed, 'SUCCEEDED', result === 'DELIVERED' ? 'DELIVERED' : 'BOUNCED');
  }

  /** `email.refund_or_credit.*` after a Scenario A choice (S-4): the credit minted, or the cents that went back to the card. */
  private async outcomeMail(
    claimed: Claimed,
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
    const locale: Locale = isLocale(o.applicant_language ?? '') ? (o.applicant_language as Locale) : 'en';
    const mail = renderRefundOrCredit({
      locale,
      orderRef: o.order_ref,
      studentFullName: o.applicant_name ?? '',
      choice,
      amountCents: amount,
      portalUrl: d.config.appPublicOrigin,
    });
    const result = await this.deliver(o.applicant_email, mail, locale, ob.dedupeKey);
    if (result === 'TRANSIENT') return { kind: 'REARM', error: 'MAILER_UNAVAILABLE' };
    if (result === 'PERMANENT')
      d.log({ event: 'ORDER_MAIL_BOUNCED', severity: 'P1', kind: ob.reasonCode, orderId: o.id });
    return this.settle(claimed, 'SUCCEEDED', result === 'DELIVERED' ? 'DELIVERED' : 'BOUNCED');
  }

  /** B10: the receipt of a sub-EUR-0.50 swap difference waived by the company: the verbatim waived-delta footer, EUR 0.00. */
  private async waivedDeltaReceipt(claimed: Claimed): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    if (ob.orderId === null || ob.dedupeKey.split(':')[2] === undefined)
      return this.settle(claimed, 'SUCCEEDED', 'NO_ORDER');
    const itemId = ob.dedupeKey.split(':')[2] ?? '';
    const o = await this.orderRow(ob.orderId);
    if (o === undefined || o.applicant_id === null || o.applicant_email === null)
      return this.settle(claimed, 'SUCCEEDED', 'APPLICANT_ERASED');
    const row = await d.db
      .selectFrom('commerce.order_item as i')
      .innerJoin('wiki.program as p', 'p.id', 'i.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['p.name_en as program', 'u.name_en as university'])
      .where('i.id', '=', itemId)
      .executeTakeFirst();
    const locale: Locale = isLocale(o.applicant_language ?? '') ? (o.applicant_language as Locale) : 'en';
    const mail = renderReceipt({
      locale,
      orderRef: o.order_ref,
      studentFullName: o.applicant_name ?? '',
      grossCents: 0n,
      lines: [{ name: `${row?.university ?? ''} — ${row?.program ?? ''}`, cashCents: 0n }],
      portalUrl: d.config.appPublicOrigin,
      jurisdiction: '',
      azVatRegime: 'PRE_STS_BETA',
      taxFooter: copyText(locale, 'email.receipt.tax_footer_waived_delta'),
    });
    const result = await this.deliver(o.applicant_email, mail, locale, ob.dedupeKey);
    if (result === 'TRANSIENT') return { kind: 'REARM', error: 'MAILER_UNAVAILABLE' };
    return this.settle(claimed, 'SUCCEEDED', result === 'DELIVERED' ? 'DELIVERED' : 'BOUNCED');
  }

  /** The refunded amount the mail names: the refund obligation's own amount, else the charge the vendor reports. */
  private async refundAmount(claimed: Claimed, orderGross: string | bigint | number): Promise<bigint> {
    const pi = claimed.ob.paymentIntentId;
    const refundObId = claimed.ob.dedupeKey.split(':').at(-1);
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
