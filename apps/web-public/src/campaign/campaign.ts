// The generic campaign landing card (coordinator brief 2026-12-14, contracts 7b033ab `PublicCampaignResponse`). NOT wired live: the route
// `GET /api/v1/public/campaign` exists (apps/core commerce/http/routes.ts), but placing the card is a founder decision (wiring is a T8
// entry condition), so the card is fixture-backed (test/campaign.test.ts) and no page fetches it.
//
// What it may say (binding on this card): the campaign's label (a copy KEY, rendered in the page language), its percent, its end date, and
// whether places are limited, as one flag. Never a seat count, never a "was" price or a strikethrough (legal has not ruled), never a figure
// the server did not send. `campaign: null`, an answer this build cannot read, or a campaign whose end has passed falls back to the
// existing Smart Bundle wording of the pricing band (mockup/copy.ts `pricing.c2Title` / `pricing.sub`, via mockup/offer-copy.ts).
//
// The campaign texts are STUDIO drafts (no COPY-U1 / marketing/04 text exists for `campaign.*` keys): every one is marked
// `data-copy-pending="campaign"` and listed for marketing. The narrowing is hand-written (the landing bundle never ships zod); the unit
// test holds it to the contract's schema.
import type { CampaignLabelKey, PublicCampaign } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { offerLabels } from '../mockup/offer-copy';
import { date } from '../wiki/format';

const LABEL_KEYS: readonly CampaignLabelKey[] = ['campaign.founding_beta', 'campaign.sale'];
const CODE = /^[A-Z][A-Z0-9_]{2,31}$/;
/** `PriceInstant`: an ISO instant with milliseconds and a `Z` (no offset). */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The server's answer, narrowed exactly as `PublicCampaignResponse` (strict objects: an unknown field is refused like the schema refuses
 * it). `undefined` = not a valid answer (the card then shows the bundle wording, never a guess).
 */
export function parseCampaignResponse(
  data: unknown,
): { readonly campaign: PublicCampaign | null } | undefined {
  if (!isRecord(data) || Object.keys(data).some((k) => k !== 'campaign') || !('campaign' in data))
    return undefined;
  const c = data['campaign'];
  if (c === null) return { campaign: null };
  if (!isRecord(c)) return undefined;
  const allowed = ['code', 'label_key', 'percent', 'ends_at', 'seat_limited'];
  if (Object.keys(c).some((k) => !allowed.includes(k)) || allowed.some((k) => !(k in c))) return undefined;
  const { code, label_key: label, percent, ends_at: ends, seat_limited: limited } = c;
  if (typeof code !== 'string' || !CODE.test(code)) return undefined;
  if (!LABEL_KEYS.includes(label as CampaignLabelKey)) return undefined;
  if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 1 || percent > 90)
    return undefined;
  if (ends !== null && !(typeof ends === 'string' && INSTANT.test(ends) && !Number.isNaN(Date.parse(ends))))
    return undefined;
  if (typeof limited !== 'boolean') return undefined;
  return {
    campaign: {
      code,
      label_key: label as CampaignLabelKey,
      percent,
      ends_at: ends,
      seat_limited: limited,
    },
  };
}

interface CampaignCopy {
  readonly labels: Readonly<Record<CampaignLabelKey, string>>;
  /** `{percent}` = the server's integer percent. */
  readonly offer: string;
  /** `{date}` = the server's end instant as a calendar day. */
  readonly ends: string;
  readonly limited: string;
}

/** STUDIO drafts, pending marketing (`data-copy-pending="campaign"`); the offer line follows the Founding Beta line already on the band. */
export const CAMPAIGN_COPY: Readonly<Record<UiLocale, CampaignCopy>> = {
  en: {
    labels: { 'campaign.founding_beta': 'Founding Beta', 'campaign.sale': 'Limited-time offer' },
    offer: '{percent}% off every application — or send a 1-tap checkout link to your parent.',
    ends: 'Until {date}',
    limited: 'Limited places',
  },
  az: {
    labels: { 'campaign.founding_beta': 'Founding Beta', 'campaign.sale': 'Məhdud müddətli təklif' },
    offer: 'Hər müraciətə {percent}% endirim — ya da valideyninə ödəniş linki göndər.',
    ends: '{date} tarixinədək',
    limited: 'Yerlər məhduddur',
  },
  ru: {
    labels: { 'campaign.founding_beta': 'Founding Beta', 'campaign.sale': 'Ограниченное предложение' },
    offer: 'Скидка {percent}% на каждую заявку — или отправь родителю ссылку на оплату.',
    ends: 'До {date}',
    limited: 'Мест ограниченно',
  },
};

export type CampaignCardView =
  | {
      readonly kind: 'CAMPAIGN';
      readonly code: string;
      readonly title: string;
      readonly offer: string;
      /** The end as a calendar day in the page language, or null (open-ended). */
      readonly ends: string | null;
      /** The one "limited places" flag in words, or null; never a count. */
      readonly limited: string | null;
    }
  | { readonly kind: 'BUNDLE'; readonly title: string; readonly offer: string };

/** What the card says for the server's answer (`raw` as received), in `locale`, at `now`. */
export function campaignCard(locale: UiLocale, raw: unknown, now: Date): CampaignCardView {
  const bundle = offerLabels(locale, 'BUNDLE_10');
  const fallback: CampaignCardView = { kind: 'BUNDLE', title: bundle.c2Title, offer: bundle.sub };
  const campaign = parseCampaignResponse(raw)?.campaign ?? null;
  if (campaign === null) return fallback;
  // a cached answer may outlive the campaign (the route caches up to 60 s): an ended campaign is never shown
  if (campaign.ends_at !== null && Date.parse(campaign.ends_at) <= now.getTime()) return fallback;
  const copy = CAMPAIGN_COPY[locale];
  return {
    kind: 'CAMPAIGN',
    code: campaign.code,
    title: copy.labels[campaign.label_key],
    offer: copy.offer.replace('{percent}', String(campaign.percent)),
    ends: campaign.ends_at === null ? null : copy.ends.replace('{date}', date(locale, campaign.ends_at)),
    limited: campaign.seat_limited ? copy.limited : null,
  };
}

/**
 * Fills a prerendered card (CampaignCard.astro) with a view: text only (`textContent`), the optional lines hidden when absent. The
 * pending marker follows the wording: studio campaign text is pending marketing; the bundle wording is the mockup's own.
 */
export function applyCampaignCard(card: HTMLElement, view: CampaignCardView): void {
  const slot = (name: string): HTMLElement | null =>
    card.querySelector<HTMLElement>(`[data-campaign-slot="${name}"]`);
  card.dataset['campaignKind'] = view.kind;
  const set = (name: string, text: string | null): void => {
    const el = slot(name);
    if (el === null) return;
    el.textContent = text ?? '';
    el.hidden = text === null;
    if (view.kind === 'CAMPAIGN') el.dataset['copyPending'] = 'campaign';
    else delete el.dataset['copyPending'];
  };
  set('title', view.title);
  set('offer', view.offer);
  set('ends', view.kind === 'CAMPAIGN' ? view.ends : null);
  set('limited', view.kind === 'CAMPAIGN' ? view.limited : null);
}
