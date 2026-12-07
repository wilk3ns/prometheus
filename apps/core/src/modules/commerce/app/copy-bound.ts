import { ApiError, type Attestation, type Guardian, type Locale } from '@prometheus/contracts';
import { copySha256, copyText, renderCopy, type CopyKey } from '@prometheus/copy';
import { eurAmount } from '../domain/rules.js';

/**
 * Every legal / transactional string of commerce is COPY-U1, VERBATIM (packages/copy): the checkout waivers
 * (VÕS § 53(4) p 7¹), the <18 guardian authorisation, the VAT notices and the VÕS § 55 receipt. Attestations bind the
 * SHA-256 of the exact string shown; emails render the verbatim templates with HTML-escaped variable VALUES only.
 * Nothing here composes, paraphrases or translates copy.
 */
export const WAIVER_KEYS = ['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const;
export const GUARDIAN_KEY = 'checkout.guardian.checkbox';
const ALLOWED: ReadonlySet<string> = new Set<string>([...WAIVER_KEYS, GUARDIAN_KEY]);

/**
 * GR-LEG-005: both waivers, plus the guardian checkbox and the guardian's name / email when the student is a minor
 * at UTC checkout. A wrong or missing hash is 422 ATTESTATION_MISSING; missing guardian details 422 GUARDIAN_REQUIRED.
 */
export function assertAttestations(
  locale: Locale,
  attestations: readonly Attestation[],
  minor: boolean,
  guardian: Guardian | undefined,
): void {
  const seen = new Map<string, string>();
  for (const a of attestations) {
    if (!ALLOWED.has(a.copy_key) || seen.has(a.copy_key)) {
      throw new ApiError('ATTESTATION_MISSING', `unexpected attestation ${a.copy_key.slice(0, 64)}`);
    }
    seen.set(a.copy_key, a.copy_sha256);
  }
  const required: string[] = [...WAIVER_KEYS, ...(minor ? [GUARDIAN_KEY] : [])];
  for (const key of required) {
    if (seen.get(key) !== copySha256(locale, key as CopyKey)) {
      throw new ApiError('ATTESTATION_MISSING', `${key} must bind the ${locale} text shown`);
    }
  }
  if (minor && guardian === undefined) throw new ApiError('GUARDIAN_REQUIRED');
}

export interface RenderedMail {
  readonly subject: string;
  readonly html: string;
}

/** The AZ VAT notice that applies to the order (verbatim), or none outside AZ. */
function vatNotice(
  locale: Locale,
  jurisdiction: string,
  regime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE',
): string | null {
  if (jurisdiction !== 'AZ') return null;
  return copyText(
    locale,
    regime === 'PRE_STS_BETA' ? 'checkout.vat.beta_notice' : 'checkout.vat.inclusive_badge',
  );
}

/** VÕS § 55 receipt: `email.order_confirmed.*` + the itemised EUR lines + the verbatim AZ VAT notice. */
export function renderReceipt(args: {
  readonly locale: Locale;
  readonly orderRef: string;
  readonly studentFullName: string;
  readonly grossCents: bigint;
  readonly lines: ReadonlyArray<{ readonly name: string; readonly cashCents: bigint }>;
  readonly portalUrl: string;
  readonly jurisdiction: string;
  readonly azVatRegime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE';
  /** The verbatim `email.receipt.tax_footer_*` text frozen in the order's receipt snapshot (preferred over the checkout notice). */
  readonly taxFooter?: string | null;
}): RenderedMail {
  const programList = args.lines.map((l) => `${l.name} (€${eurAmount(l.cashCents)})`).join('; ');
  const body = renderCopy(
    args.locale,
    'email.order_confirmed.body',
    {
      student_full_name: args.studentFullName,
      order_ref: args.orderRef,
      total_eur: eurAmount(args.grossCents),
      program_list: programList,
      portal_url: args.portalUrl,
    },
    { escape: 'html' },
  );
  const footer =
    args.taxFooter === undefined || args.taxFooter === null ? undefined : escapeText(args.taxFooter);
  const notice = footer ?? vatNotice(args.locale, args.jurisdiction, args.azVatRegime);
  return {
    subject: renderCopy(
      args.locale,
      'email.order_confirmed.subject',
      { order_ref: args.orderRef },
      { escape: 'none' },
    ),
    html: notice === null ? body : `${body}<br><br>${notice}`,
  };
}

const escapeText = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export type OrderMailKind = 'FAILED_REFUND' | 'FOREIGN_REFUND' | 'MANUAL_PAYOUT';

const ORDER_MAIL_KEYS: Readonly<Record<OrderMailKind, { subject: CopyKey; body: CopyKey }>> = {
  FAILED_REFUND: { subject: 'email.order_failed_refunded.subject', body: 'email.order_failed_refunded.body' },
  FOREIGN_REFUND: {
    subject: 'email.duplicate_charge_refunded.subject',
    body: 'email.duplicate_charge_refunded.body',
  },
  MANUAL_PAYOUT: {
    subject: 'email.manual_payout_required.subject',
    body: 'email.manual_payout_required.body',
  },
};

/** The settlement mails (`email.order_failed_refunded.*`, `email.duplicate_charge_refunded.*`, `email.manual_payout_required.*`). */
export function renderOrderMail(
  kind: OrderMailKind,
  args: {
    readonly locale: Locale;
    readonly orderRef: string;
    readonly amountCents: bigint;
    readonly portalUrl: string;
  },
): RenderedMail {
  const keys = ORDER_MAIL_KEYS[kind];
  const amount = eurAmount(args.amountCents);
  const subjectVars: Record<string, string> =
    kind === 'MANUAL_PAYOUT'
      ? { order_ref: args.orderRef }
      : { order_ref: args.orderRef, amount_eur: amount };
  return {
    subject: renderCopy(args.locale, keys.subject, subjectVars, { escape: 'none' }),
    html: renderCopy(
      args.locale,
      keys.body,
      { order_ref: args.orderRef, amount_eur: amount, portal_url: args.portalUrl },
      { escape: 'html' },
    ),
  };
}

export function renderParentInvite(args: {
  readonly locale: Locale;
  readonly studentFullName: string;
  readonly grossCents: bigint;
  readonly approxAzn: bigint;
  readonly payUrl: string;
  readonly expiresHours: number;
}): RenderedMail {
  return {
    subject: renderCopy(
      args.locale,
      'email.parent_pay_invite.subject',
      { student_full_name: args.studentFullName },
      { escape: 'none' },
    ),
    html: renderCopy(
      args.locale,
      'email.parent_pay_invite.body',
      {
        student_full_name: args.studentFullName,
        total_eur: eurAmount(args.grossCents),
        approx_azn: args.approxAzn.toString(),
        pay_url: args.payUrl,
        expires_hours: args.expiresHours,
      },
      { escape: 'html' },
    ),
  };
}

/** `email.refund_or_credit.*`; the outcome summary is the verbatim `email.refund_or_credit.outcome_*` label of the executed choice. */
export function renderRefundOrCredit(args: {
  readonly locale: Locale;
  readonly orderRef: string;
  readonly studentFullName: string;
  readonly choice: 'SWAP_CREDIT' | 'CARD_REFUND';
  readonly amountCents: bigint;
  readonly portalUrl: string;
}): RenderedMail {
  const amount = eurAmount(args.amountCents);
  const summary = copyText(
    args.locale,
    args.choice === 'SWAP_CREDIT'
      ? 'email.refund_or_credit.outcome_swap_credit'
      : 'email.refund_or_credit.outcome_card_refund',
  );
  return {
    subject: renderCopy(
      args.locale,
      'email.refund_or_credit.subject',
      { order_ref: args.orderRef },
      { escape: 'none' },
    ),
    html: renderCopy(
      args.locale,
      'email.refund_or_credit.body',
      {
        student_full_name: args.studentFullName,
        order_ref: args.orderRef,
        outcome_summary: summary,
        amount_eur: amount,
        portal_url: args.portalUrl,
      },
      { escape: 'html' },
    ),
  };
}

/** `/pay/decline-help`: the verbatim decline title and bank tips. */
export function declineHelp(locale: Locale) {
  return {
    title_copy_key: 'parent.pay.decline_title',
    title: copyText(locale, 'parent.pay.decline_title'),
    tips_copy_key: 'parent.pay.decline_tips',
    tips: copyText(locale, 'parent.pay.decline_tips'),
    locale,
  };
}
