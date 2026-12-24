// The landing's campaign card, browser side. The card (CampaignCard.astro) sits under the price deck and is fed by the same
// `GET /api/v1/public/price-quote` answers as the prices around it (scripts/prices.ts), so the two never describe different offers.
//
// What it says is COPY-U1 §8 (`campaign.*`), prerendered as templates on the card because the landing bundle does not ship the copy
// catalogue. What it may never say: a seat count, a "was" price or a strikethrough, or a figure the server did not send.
import type { CampaignLabelKey, PublicCampaign } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';

const LABEL_KEYS: readonly CampaignLabelKey[] = ['campaign.founding_beta', 'campaign.sale'];
const FIELDS = ['code', 'label_key', 'percent', 'ends_at', 'seat_limited'];
const CODE = /^[A-Z][A-Z0-9_]{2,31}$/;
/** `PriceInstant`: an ISO instant with milliseconds and a `Z` (no offset). */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Narrows a value exactly as the `PublicCampaign` contract does (a strict object: an unknown field is refused). Hand-written because the
 * landing bundle never ships zod; the unit test holds it to the schema.
 */
export function isPublicCampaign(value: unknown): value is PublicCampaign {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  if (Object.keys(c).some((k) => !FIELDS.includes(k)) || FIELDS.some((k) => !(k in c))) return false;
  const { code, label_key: label, percent, ends_at: ends, seat_limited: limited } = c;
  return (
    typeof code === 'string' &&
    CODE.test(code) &&
    LABEL_KEYS.includes(label as CampaignLabelKey) &&
    typeof percent === 'number' &&
    Number.isInteger(percent) &&
    percent >= 1 &&
    percent <= 90 &&
    (ends === null || (typeof ends === 'string' && INSTANT.test(ends) && !Number.isNaN(Date.parse(ends)))) &&
    typeof limited === 'boolean'
  );
}

/**
 * The last day the campaign is valid, in UTC. `ends_at` is exclusive: a campaign ending at midnight was last valid the day before. `az` and
 * `ru` read `31.01.2027`: Chromium ships no Azerbaijani month names (it prints `2027 M01 31`), and the Russian ones end in `г.`, which
 * doubles the full stop of the sentence.
 */
export function lastDay(locale: UiLocale, endsAt: string): string {
  const day = new Date(Date.parse(endsAt) - 1);
  return locale === 'en'
    ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(day)
    : day.toISOString().slice(0, 10).split('-').reverse().join('.');
}

/** A line of the card: its text for the campaign, or null when the campaign has no such line. */
export function campaignLine(template: string, campaign: PublicCampaign, locale: UiLocale): string | null {
  if (template.includes('{ends_date}') && campaign.ends_at === null) return null;
  return template
    .replace('{pct}', String(campaign.percent))
    .replace('{ends_date}', campaign.ends_at === null ? '' : lastDay(locale, campaign.ends_at));
}

/** Shows the card for the campaign the server applied (text only), or hides it when the server applied none. */
export function applyCampaignCard(root: ParentNode, campaign: PublicCampaign | null): void {
  const card = root.querySelector<HTMLElement>('[data-campaign-card]');
  if (card === null) return;
  card.hidden = campaign === null;
  if (campaign === null) return;
  const locale = card.dataset['campaignCard'] as UiLocale;
  const template = campaign.label_key === 'campaign.sale' ? 'campaignSale' : 'campaignBeta';
  for (const line of card.querySelectorAll<HTMLElement>('[data-campaign-beta]')) {
    const text = campaignLine(line.dataset[template] ?? '', campaign, locale);
    line.textContent = text ?? '';
    line.hidden = text === null;
  }
  const limited = card.querySelector<HTMLElement>('[data-campaign-limited]');
  if (limited !== null) limited.hidden = !campaign.seat_limited;
}
