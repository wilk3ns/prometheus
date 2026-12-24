// @vitest-environment happy-dom
import { PublicCampaignResponse, type PublicCampaign } from '@prometheus/contracts';
import { copyString } from '@prometheus/copy/strings';
import { describe, expect, it } from 'vitest';
import { applyCampaignCard, campaignLine, isPublicCampaign, lastDay } from '../src/campaign/campaign.js';

const SALE: PublicCampaign = {
  code: 'SPRING_27',
  label_key: 'campaign.sale',
  percent: 20,
  ends_at: '2027-02-01T00:00:00.000Z',
  seat_limited: false,
};
const BETA: PublicCampaign = {
  code: 'FOUNDING_BETA',
  label_key: 'campaign.founding_beta',
  percent: 30,
  ends_at: null,
  seat_limited: true,
};

describe('a quote campaign is narrowed exactly as the PublicCampaign contract', () => {
  it('agrees with the contract schema on every fixture (accepted and refused alike)', () => {
    const cases: readonly unknown[] = [
      SALE,
      BETA,
      { ...SALE, percent: 0 },
      { ...SALE, percent: 91 },
      { ...SALE, percent: 12.5 },
      { ...SALE, code: 'lower' },
      { ...SALE, label_key: 'campaign.free_text' },
      { ...SALE, ends_at: '2027-02-01T00:00:00Z' },
      { ...SALE, seat_limited: 'yes' },
      { ...SALE, seats_left: 3 },
      { ...SALE, was_price_eur_cents: 9900 },
      { code: 'SPRING_27' },
      {},
      'campaign',
    ];
    for (const fixture of cases)
      expect(isPublicCampaign(fixture), JSON.stringify(fixture)).toBe(
        PublicCampaignResponse.safeParse({ campaign: fixture }).success,
      );
  });
});

/** The card as CampaignCard.astro renders it (the Founding Beta state). */
function mountCard(locale: 'az' | 'ru' | 'en'): HTMLElement {
  const card = document.createElement('aside');
  card.dataset['campaignCard'] = locale;
  for (const [beta, sale] of [
    ['campaign.founding_beta', 'campaign.sale'],
    ['campaign.founding_beta.body', 'campaign.sale.body'],
    ['campaign.meta.ends_at', 'campaign.meta.ends_at'],
  ] as const) {
    const line = document.createElement('p');
    line.dataset['campaignBeta'] = copyString(locale, beta);
    line.dataset['campaignSale'] = copyString(locale, sale);
    card.append(line);
  }
  const limited = document.createElement('span');
  limited.dataset['campaignLimited'] = '';
  limited.textContent = copyString(locale, 'campaign.meta.seat_limited');
  card.append(limited);
  document.body.replaceChildren(card);
  return card;
}

const shown = (card: HTMLElement): string[] =>
  [...card.children].filter((el) => !(el as HTMLElement).hidden).map((el) => el.textContent ?? '');

describe('the campaign card', () => {
  it('a sale: COPY-U1 label and body at the server percent, the last valid day, no seat line; never a count or a was price', () => {
    for (const locale of ['az', 'ru', 'en'] as const) {
      const card = mountCard(locale);
      applyCampaignCard(document, SALE);
      expect(card.hidden).toBe(false);
      expect(shown(card)).toEqual([
        copyString(locale, 'campaign.sale'),
        copyString(locale, 'campaign.sale.body').replace('{pct}', '20'),
        copyString(locale, 'campaign.meta.ends_at').replace(
          '{ends_date}',
          lastDay(locale, SALE.ends_at ?? ''),
        ),
      ]);
      expect(card.textContent).not.toMatch(/€|\bEUR\b|\{|\d+\s*(places|seats|yer|мест)/i);
      expect(card.querySelectorAll('s, del, strike')).toHaveLength(0);
    }
  });

  it('the Founding Beta: open-ended (no end line) and limited (the approved sentence, no count)', () => {
    const card = mountCard('en');
    applyCampaignCard(document, BETA);
    expect(shown(card)).toEqual([
      'Founding Beta',
      copyString('en', 'campaign.founding_beta.body').replace('{pct}', '30'),
      copyString('en', 'campaign.meta.seat_limited'),
    ]);
  });

  it('no campaign: the card is hidden; a page without the card is left alone', () => {
    const card = mountCard('ru');
    applyCampaignCard(document, null);
    expect(card.hidden).toBe(true);
    applyCampaignCard(document, SALE);
    expect(card.hidden).toBe(false);
    document.body.replaceChildren();
    expect(() => {
      applyCampaignCard(document, SALE);
    }).not.toThrow();
  });

  it('"valid through" names the last valid day: the end instant is exclusive', () => {
    expect(lastDay('en', '2027-02-01T00:00:00.000Z')).toBe('31 Jan 2027');
    expect(lastDay('en', '2027-02-01T12:00:00.000Z')).toBe('1 Feb 2027');
    for (const locale of ['az', 'ru'] as const)
      expect(lastDay(locale, '2027-02-01T00:00:00.000Z')).toBe('31.01.2027');
    expect(campaignLine('until {ends_date}', BETA, 'en')).toBeNull();
  });
});
