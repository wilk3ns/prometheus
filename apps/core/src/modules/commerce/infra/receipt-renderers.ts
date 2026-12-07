import type { Locale } from '@prometheus/contracts';
import { copyText } from '@prometheus/copy';
import type { Database } from '@prometheus/db';
import type { RenderInput, RenderResult, TemplateRenderer } from '../../msg/index.js';
import {
  renderOrderMail,
  renderReceipt,
  renderRefundOrCredit,
  type OrderMailKind,
} from '../app/copy-bound.js';
import {
  P1_ON_BOUNCE_KEYS,
  RECEIPT_TEMPLATE,
  RECEIPT_TEMPLATE_KEYS,
  receiptSourceSha256,
} from '../domain/receipt-source.js';

/**
 * The renderers of the `receipt.*` outbox templates (TC-26 section 1). They are PURE over their sources: the same row renders the same
 * bytes on every retry (no clock, no random, one keyed read). The receipt content is what was true at payment: the PII-free
 * `receipt_snapshot_json`, `order_ref` and `gross_eur_cents` the paid-commit transaction wrote, pinned by the payload's `src_sha256`.
 * The only live reads are the student's name and (through the dispatcher) the recipient address, exactly as in T4.
 */
export interface ReceiptRendererDeps {
  readonly db: Database;
  readonly appPublicOrigin: string;
}

interface Snapshot {
  readonly lines: ReadonlyArray<{ name: string; cashCents: bigint }>;
  readonly taxFooter: string | null;
  readonly jurisdiction: string;
  readonly azVatRegime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE';
}

const GONE_SOURCE = { kind: 'GONE', code: 'SOURCE_ERASED' } as const;
const GONE_RECIPIENT = { kind: 'GONE', code: 'RECIPIENT_GONE' } as const;

const text = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

function snapshotOf(raw: unknown): Snapshot {
  const s = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const lines = Array.isArray(s['lines']) ? (s['lines'] as Array<Record<string, unknown>>) : [];
  return {
    lines: lines.map((l) => ({
      name: `${text(l['university_title'])} — ${text(l['program_title'], text(l['program_id']))}`,
      cashCents: BigInt(Number(l['effective_cash_eur_cents'] ?? 0)),
    })),
    taxFooter: typeof s['tax_footer'] === 'string' ? s['tax_footer'] : null,
    jurisdiction: text(s['tax_jurisdiction']),
    azVatRegime: s['az_vat_regime'] === 'POST_STS_INCLUSIVE' ? 'POST_STS_INCLUSIVE' : 'PRE_STS_BETA',
  };
}

export function receiptRenderers(deps: ReceiptRendererDeps): readonly TemplateRenderer[] {
  const { db } = deps;

  const orderOf = (orderId: string) =>
    db
      .selectFrom('commerce.order as o')
      .leftJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
      .select([
        'o.order_ref',
        'o.gross_eur_cents',
        'o.receipt_snapshot_json',
        'o.guardian_email',
        'o.payer_email',
        'o.applicant_id',
        'a.full_name_latin as applicant_name',
      ])
      .where('o.id', '=', orderId)
      .executeTakeFirst();
  type OrderFacts = NonNullable<Awaited<ReturnType<typeof orderOf>>>;

  /** A sealed GUARDIAN / PAYER address must never outlive its source: the order (or the address on it) is gone -> GONE. */
  const sourceGone = (row: RenderInput, order: OrderFacts | undefined): RenderResult | undefined => {
    if (order === undefined) return GONE_SOURCE;
    if (row.recipientRole === 'GUARDIAN' && order.guardian_email === null) return GONE_SOURCE;
    if (row.recipientRole === 'PAYER' && order.payer_email === null) return GONE_SOURCE;
    if (row.recipientRole === 'APPLICANT' && order.applicant_id === null) return GONE_RECIPIENT;
    return undefined;
  };

  const withOrder = async (
    row: RenderInput,
    render: (order: OrderFacts, orderId: string) => RenderResult | Promise<RenderResult>,
  ): Promise<RenderResult> => {
    if (row.orderId === null) return GONE_SOURCE;
    const order = await orderOf(row.orderId);
    return sourceGone(row, order) ?? render(order as OrderFacts, row.orderId);
  };

  const amountOf = (row: RenderInput): bigint => BigInt(row.payload['amount_cents'] ?? '0');

  const vos55: TemplateRenderer = {
    keys: [RECEIPT_TEMPLATE.VOS55],
    p1OnBounce: [],
    render: (row) =>
      withOrder(row, (order) => {
        const expected = receiptSourceSha256({
          snapshot: order.receipt_snapshot_json,
          orderRef: order.order_ref,
          grossEurCents: order.gross_eur_cents,
        });
        if (row.payload['src_sha256'] !== expected) return { kind: 'DRIFT' };
        const snap = snapshotOf(order.receipt_snapshot_json);
        return renderReceipt({
          locale: row.locale,
          orderRef: order.order_ref,
          studentFullName: order.applicant_name ?? '',
          grossCents: BigInt(order.gross_eur_cents),
          lines: snap.lines,
          portalUrl: deps.appPublicOrigin,
          jurisdiction: snap.jurisdiction,
          azVatRegime: snap.azVatRegime,
          taxFooter: snap.taxFooter,
        });
      }),
  };

  const orderMail = (key: string, kind: OrderMailKind): TemplateRenderer => ({
    keys: [key],
    p1OnBounce: P1_ON_BOUNCE_KEYS.filter((k) => k === key),
    render: (row) =>
      withOrder(row, (order) =>
        renderOrderMail(kind, {
          locale: row.locale,
          orderRef: order.order_ref,
          amountCents: amountOf(row),
          portalUrl: deps.appPublicOrigin,
        }),
      ),
  });

  const outcomeMail = (key: string, choice: 'SWAP_CREDIT' | 'CARD_REFUND'): TemplateRenderer => ({
    keys: [key],
    p1OnBounce: P1_ON_BOUNCE_KEYS.filter((k) => k === key),
    render: (row) =>
      withOrder(row, (order) =>
        renderRefundOrCredit({
          locale: row.locale,
          orderRef: order.order_ref,
          studentFullName: order.applicant_name ?? '',
          choice,
          amountCents: amountOf(row),
          portalUrl: deps.appPublicOrigin,
        }),
      ),
  });

  /** B10: the receipt of a sub-EUR-0.50 swap difference waived by the company: the verbatim waived-delta footer, EUR 0.00. */
  const waivedDelta: TemplateRenderer = {
    keys: [RECEIPT_TEMPLATE.SWAP_DELTA_WAIVED],
    p1OnBounce: [],
    render: (row) =>
      withOrder(row, async (order) => {
        const itemId = row.payload['order_item_id'] ?? '';
        const item = await db
          .selectFrom('commerce.order_item as i')
          .innerJoin('wiki.program as p', 'p.id', 'i.program_id')
          .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
          .select(['p.name_en as program', 'u.name_en as university'])
          .where('i.id', '=', itemId)
          .executeTakeFirst();
        const locale: Locale = row.locale;
        return renderReceipt({
          locale,
          orderRef: order.order_ref,
          studentFullName: order.applicant_name ?? '',
          grossCents: 0n,
          lines: [{ name: `${item?.university ?? ''} — ${item?.program ?? ''}`, cashCents: 0n }],
          portalUrl: deps.appPublicOrigin,
          jurisdiction: '',
          azVatRegime: 'PRE_STS_BETA',
          taxFooter: copyText(locale, 'email.receipt.tax_footer_waived_delta'),
        });
      }),
  };

  const renderers = [
    vos55,
    waivedDelta,
    orderMail(RECEIPT_TEMPLATE.ORDER_FAILED_REFUND, 'FAILED_REFUND'),
    orderMail(RECEIPT_TEMPLATE.ORDER_FOREIGN_REFUND, 'FOREIGN_REFUND'),
    orderMail(RECEIPT_TEMPLATE.ORDER_MANUAL_PAYOUT, 'MANUAL_PAYOUT'),
    outcomeMail(RECEIPT_TEMPLATE.OUTCOME_SWAP_CREDIT, 'SWAP_CREDIT'),
    outcomeMail(RECEIPT_TEMPLATE.OUTCOME_CARD_REFUND, 'CARD_REFUND'),
  ];
  const covered = new Set(renderers.flatMap((r) => r.keys));
  const missing = RECEIPT_TEMPLATE_KEYS.filter((key) => !covered.has(key));
  if (missing.length > 0) throw new RangeError(`receipt templates without a renderer: ${missing.join(', ')}`);
  return renderers;
}
