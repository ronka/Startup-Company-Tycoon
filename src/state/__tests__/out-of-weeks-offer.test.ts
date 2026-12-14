import { describe, expect, it } from 'vitest';

import { minutesUntilNextFreeWeek, OUT_OF_WEEKS_COPY_VARIANT, outOfWeeksBuyLabel } from '../out-of-weeks-offer';
import { WEEK_REGEN_MS } from '../week-budget';

describe('outOfWeeksBuyLabel', () => {
  it('names the cheapest pack and its live price', () => {
    expect(outOfWeeksBuyLabel({ weeks: 20, priceLabel: '$1.99' })).toBe('Skip the wait · 20 weeks for $1.99');
  });

  it('still reads as a purchase without a live price — never "Pull an all-nighter" again', () => {
    expect(outOfWeeksBuyLabel(null)).toBe('Skip the wait · buy weeks');
    expect(outOfWeeksBuyLabel(null)).not.toMatch(/all-nighter/i);
  });

  it('tags the copy for analytics', () => {
    expect(OUT_OF_WEEKS_COPY_VARIANT).toBe('skip_the_wait_v1');
  });
});

describe('minutesUntilNextFreeWeek', () => {
  const now = 1_800_000_000_000;

  it('rounds up the time to the next regenerated week', () => {
    const regenFrom = now - (WEEK_REGEN_MS - 22.5 * 60_000);
    expect(minutesUntilNextFreeWeek({ weeksRemaining: 0, regenFrom }, now)).toBe(23);
  });

  it('never says 0 while a week is still pending, even if the budget is a beat stale', () => {
    expect(minutesUntilNextFreeWeek({ weeksRemaining: 0, regenFrom: now - WEEK_REGEN_MS + 1000 }, now)).toBe(1);
    expect(minutesUntilNextFreeWeek({ weeksRemaining: 0, regenFrom: now - WEEK_REGEN_MS - 60_000 }, now)).toBe(1);
  });

  it('is null when nothing is accruing or there is no budget yet', () => {
    expect(minutesUntilNextFreeWeek({ weeksRemaining: 10, regenFrom: null }, now)).toBeNull();
    expect(minutesUntilNextFreeWeek(null, now)).toBeNull();
  });
});
