import { describe, expect, it } from 'vitest';
import { CityProfileFields, UniversityFields } from '@prometheus/contracts';
import { toWikiNodeRef, WikiNodeRefInvalid } from '../src/durable/durable-types.js';

/**
 * [TC-18a R-A] a curator-written wiki id (CITY / UNIVERSITY slug) is a durable brand, so the contract bounds it at 64 chars: the same
 * bound the brand's regex enforces at mint time. A slug the contract accepts must be mintable; one it refuses must not be.
 */
describe('[TC-18a R-A] wiki slug contracts agree with the WikiNodeRef brand', () => {
  const city = (n: number) => `PL-${'A'.repeat(n - 3)}`;
  const university = (n: number) => 'u'.repeat(n);

  it('a 64-char slug is accepted by the contract and mintable; a 65-char one is refused by both', () => {
    expect(CityProfileFields.shape.id.safeParse(city(64)).success).toBe(true);
    expect(toWikiNodeRef('CITY', city(64))).toBe(city(64));
    expect(CityProfileFields.shape.id.safeParse(city(65)).success).toBe(false);
    expect(() => toWikiNodeRef('CITY', city(65))).toThrow(WikiNodeRefInvalid);

    expect(UniversityFields.shape.id.safeParse(university(64)).success).toBe(true);
    expect(toWikiNodeRef('UNIVERSITY', university(64))).toBe(university(64));
    expect(UniversityFields.shape.id.safeParse(university(65)).success).toBe(false);
    expect(() => toWikiNodeRef('UNIVERSITY', university(65))).toThrow(WikiNodeRefInvalid);
  });

  it('CONTROL: the previous contract (no max) accepted a 65-char slug that the brand then refuses', () => {
    const unbounded = /^[a-z0-9-]+$/;
    expect(unbounded.test(university(65))).toBe(true);
    expect(() => toWikiNodeRef('UNIVERSITY', university(65))).toThrow(WikiNodeRefInvalid);
  });
});
