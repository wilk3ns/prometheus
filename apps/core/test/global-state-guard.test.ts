import { describe, expect, it } from 'vitest';
import { newDepartures } from './support/global-state.js';

/** [R1 HIGH-3] the pure half of the integration guard: what a file left behind is what is new after it; a repair is never blamed. */
describe('[R1 HIGH-3] newDepartures', () => {
  const red = 'breaker CB-04 is RED';
  const flag = 'flag crawler.paused is enabled=true source=ADMIN';

  it('names a breaker, a flag and a price set that the file added', () => {
    const price = 'price set 1 (BETA_PRE_VAT) is scheduled by BACKOFFICE';
    expect(newDepartures([], [red, flag, price])).toEqual([red, flag, price]);
  });

  it('a departure that was already there before the file is not the file`s; a repaired one is no departure at all', () => {
    expect(newDepartures([red], [red, flag])).toEqual([flag]);
    expect(newDepartures([red], [])).toEqual([]);
    expect(newDepartures([], [])).toEqual([]);
  });

  it('control: the reproduction of the full-run failure, t6-mc2b leaves CB-04 RED, is reported against t6-mc2b and not against t7-m01', () => {
    const afterT6 = newDepartures([], [red]);
    expect(afterT6).toEqual([red]);
    // t7-m01 sets CB-04 GREEN itself: it starts on RED (before) and ends GREEN (after): nothing new
    expect(newDepartures([red], [])).toEqual([]);
  });
});
