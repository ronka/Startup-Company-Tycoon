/**
 * Copy and numbers for the out_of_weeks buy button on the closing panel — the
 * non-cliffhanger wall, where the button used to read "Pull an all-nighter".
 *
 * Why it changed: out_of_weeks was 7 of 8 paywall viewers in the week of Dec 7
 * 2026 (11 of 14 the week before) with no purchase. On the install's first
 * wall that same button reads "First all-nighter's on us (+3 weeks)" and is
 * free, so "Pull an all-nighter" on the next wall reads as more of the same —
 * and opens a $4.99 paywall instead. The new label says it's a purchase, names
 * the cheapest pack's live price, and sits beside the free alternative (the
 * next free week's countdown), so a paywall view means the player chose to
 * look at prices.
 *
 * Pure — no SDK, no clock reads — so the label rules are covered by vitest.
 * The cliffhanger button ("Find out now") is untouched and does not use this.
 */

import type { PriceTeaser } from '@/purchases/offering-select';
import { nextWeekRegenAt, type WeekBudget } from '@/state/week-budget';

/** Sent as `copy_variant` on the out_of_weeks events, so the copy change can be read in PostHog. */
export const OUT_OF_WEEKS_COPY_VARIANT = 'skip_the_wait_v1';

/** "Skip the wait · 20 weeks for $1.99" with a live price; a priced-sounding plain label without one. */
export function outOfWeeksBuyLabel(priceTeaser: PriceTeaser | null): string {
  return priceTeaser ? `Skip the wait · ${priceTeaser.weeks} weeks for ${priceTeaser.priceLabel}` : 'Skip the wait · buy weeks';
}

/**
 * Whole minutes (rounded up) until the next free week lands, or null when no
 * week is accruing (a full bank, or no budget yet). Never 0 while one is still
 * pending, matching `formatRefillCountdown`.
 */
export function minutesUntilNextFreeWeek(budget: WeekBudget | null, now: number): number | null {
  if (!budget) return null;
  const at = nextWeekRegenAt(budget);
  if (!at) return null;
  return Math.max(1, Math.ceil((at.getTime() - now) / 60_000));
}
