// @vitest-environment happy-dom
import { PublicCampaignResponse } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_COPY,
  applyCampaignCard,
  campaignCard,
  parseCampaignResponse,
} from '../src/campaign/campaign.js';
import { offerLabels } from '../src/mockup/offer-copy.js';

const NOW = new Date('2027-01-10T12:00:00.000Z');
const live = (over: Record<string, unknown> = {}) => ({
  campaign: {
    code: 'SPRING_27',
    label_key: 'campaign.sale',
    percent: 20,
    ends_at: '2027-02-01T00:00:00.000Z',
    seat_limited: true,
    ...over,
  },
});

describe('the campaign answer is narrowed exactly as PublicCampaignResponse', () => {
  const cases: readonly unknown[] = [
    { campaign: null },
    live(),
    live({ ends_at: null, seat_limited: false, label_key: 'campaign.founding_beta' }),
    live({ percent: 0 }),
    live({ percent: 91 }),
    live({ percent: 12.5 }),
    live({ code: 'lower' }),
    live({ label_key: 'campaign.free_text' }),
    live({ ends_at: '2027-02-01T00:00:00Z' }),
    live({ seat_limited: 'yes' }),
    live({ seats_left: 3 }),
    { campaign: { code: 'SPRING_27' } },
    { campaign: null, was_price_eur_cents: 9900 },
    {},
    null,
    'campaign',
  ];
  it('agrees with the contract schema on every fixture (accepted and refused alike)', () => {
    for (const fixture of cases)
      expect(parseCampaignResponse(fixture) !== undefined, JSON.stringify(fixture)).toBe(
        PublicCampaignResponse.safeParse(fixture).success,
      );
  });
});

describe('campaignCard', () => {
  it('a live campaign: its label in the page language, its percent, its end day, "limited places" as words; never a count or a was price', () => {
    for (const locale of ['az', 'ru', 'en'] as const) {
      const view = campaignCard(locale, live(), NOW);
      expect(view.kind).toBe('CAMPAIGN');
      if (view.kind !== 'CAMPAIGN') continue;
      expect(view.title).toBe(CAMPAIGN_COPY[locale].labels['campaign.sale']);
      expect(view.offer).toContain('20%');
      expect(view.ends).not.toBeNull();
      expect(view.limited).toBe(CAMPAIGN_COPY[locale].limited);
      const all = `${view.title} ${view.offer} ${view.ends ?? ''} ${view.limited ?? ''}`;
      expect(all).not.toMatch(/€|\bEUR\b|AZN|\d+\s*(places|seats|yer|мест)/i);
    }
    expect((campaignCard('en', live(), NOW) as { ends: string }).ends).toBe('Until 1 Feb 2027');
  });

  it('open-ended and not seat-limited: no end line, no limited line', () => {
    const view = campaignCard('en', live({ ends_at: null, seat_limited: false }), NOW);
    expect(view).toMatchObject({ kind: 'CAMPAIGN', ends: null, limited: null });
  });

  it('falls back to the Smart Bundle wording for null, an unreadable answer, and an ended campaign (control: a live one is shown)', () => {
    const bundle = offerLabels('ru', 'BUNDLE_10');
    const fallback = { kind: 'BUNDLE', title: bundle.c2Title, offer: bundle.sub };
    expect(campaignCard('ru', { campaign: null }, NOW)).toEqual(fallback);
    expect(campaignCard('ru', live({ seats_left: 3 }), NOW)).toEqual(fallback);
    expect(campaignCard('ru', undefined, NOW)).toEqual(fallback);
    expect(campaignCard('ru', live({ ends_at: '2027-01-10T12:00:00.000Z' }), NOW)).toEqual(fallback);
    expect(campaignCard('ru', live(), NOW).kind).toBe('CAMPAIGN');
  });
});

describe('applyCampaignCard', () => {
  const card = (): HTMLElement => {
    const el = document.createElement('aside');
    for (const [tag, slot, hidden] of [
      ['h3', 'title', false],
      ['span', 'limited', true],
      ['p', 'offer', false],
      ['p', 'ends', true],
    ] as const) {
      const child = document.createElement(tag);
      child.dataset['campaignSlot'] = slot;
      child.hidden = hidden;
      el.append(child);
    }
    return el;
  };

  it('fills text only, marks studio text pending, hides absent lines; the bundle wording carries no pending marker', () => {
    const el = card();
    applyCampaignCard(
      el,
      campaignCard('en', live({ label_key: 'campaign.founding_beta', percent: 30 }), NOW),
    );
    expect(el.dataset['campaignKind']).toBe('CAMPAIGN');
    expect(el.querySelector('[data-campaign-slot="title"]')?.textContent).toBe('Founding Beta');
    expect(el.querySelector<HTMLElement>('[data-campaign-slot="limited"]')?.hidden).toBe(false);
    expect(el.querySelector<HTMLElement>('[data-campaign-slot="offer"]')?.dataset['copyPending']).toBe(
      'campaign',
    );
    applyCampaignCard(el, campaignCard('en', { campaign: null }, NOW));
    expect(el.dataset['campaignKind']).toBe('BUNDLE');
    expect(el.querySelector('[data-campaign-slot="title"]')?.textContent).toBe(
      offerLabels('en', 'BUNDLE_10').c2Title,
    );
    expect(el.querySelector<HTMLElement>('[data-campaign-slot="limited"]')?.hidden).toBe(true);
    expect(el.querySelector<HTMLElement>('[data-campaign-slot="ends"]')?.hidden).toBe(true);
    expect(
      el.querySelector<HTMLElement>('[data-campaign-slot="offer"]')?.dataset['copyPending'],
    ).toBeUndefined();
    expect(el.querySelectorAll('s, del, strike')).toHaveLength(0);
  });
});
