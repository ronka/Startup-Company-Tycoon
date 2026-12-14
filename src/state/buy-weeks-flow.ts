import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';

import { EVENTS, track } from '@/analytics/events';
import { paywallVariablesFor, presentWeeksPaywall, purchaseErrorDetails, purchaseErrorProps } from '@/purchases';
import { cliffhangerTeaserFor } from '@/state/day-close';
import { useGame } from '@/state/game-store';
import { minutesUntilNextFreeWeek, OUT_OF_WEEKS_COPY_VARIANT } from '@/state/out-of-weeks-offer';
import { notePurchaseAttemptFailed, notePurchaseSurfaceWorked, purchasesBlocked } from '@/state/purchase-failure-gate';
import { notePurchaseFailed } from '@/state/store-review';

/** Where the player asked for more weeks from — carried through to analytics. */
export type BuyWeeksTrigger = 'out_of_weeks' | 'hud' | 'cliffhanger';

/**
 * Which door into the closing panel the buy tap came through, sent as `source`
 * on every paywall event: `day_complete` when the panel opened on its own at
 * the wall, `chip` when a Next Week tap at the wall brought it back. Taps from
 * the wall's cliffhanger banner carry none.
 */
export type BuyWeeksSource = 'chip' | 'day_complete';

/**
 * How long to wait before re-running the ledger diff when a completed purchase
 * credited nothing.
 *
 * The old in-app sheet got its transaction straight back from
 * `purchasePackage()`. The hosted paywall doesn't hand one back at all, so the
 * purchase is found by diffing `getCustomerInfo()` against the ledger — and
 * that can answer from a cache which hasn't caught the purchase that just
 * completed. Without a retry that's a player who paid and sees nothing until
 * the next cold start heals it. The pass is idempotent, so a redundant retry
 * costs nothing.
 */
const LEDGER_CATCHUP_RETRY_MS = 1200;

/**
 * Which buy-weeks surface currently owns the screen.
 *
 * One value rather than a handful of booleans, because the states are mutually
 * exclusive and the transitions are the whole point: `idle -> paywall` on a
 * tap, `paywall -> sheet` only when the hosted paywall couldn't be shown at
 * all, and everything back to `idle` when the surface closes.
 */
type BuyFlow =
  | { kind: 'idle' }
  | { kind: 'paywall'; trigger: BuyWeeksTrigger }
  | { kind: 'sheet'; trigger: BuyWeeksTrigger };

/** Options for `open`. */
export interface BuyWeeksOpenOptions {
  source?: BuyWeeksSource;
}

const IDLE: BuyFlow = { kind: 'idle' };

/**
 * Same arm delay the chrome uses between surfaces: both call sites can run
 * while another modal is still dismissing (the day-complete sheet's "Get more
 * weeks", or the RevenueCat paywall that just failed), and presenting into
 * that frame hangs iOS — see docs/bug-stuck-decision-modal.md.
 */
const EXPLAIN_ARM_MS = 350;

/**
 * How long after `presentPaywall()` was called a buy tap may conclude that the
 * paywall never made it on screen.
 *
 * The hosted paywall is full-screen, so a tap that reaches the Next Week chip
 * while the flow still says `paywall` means nothing is covering it: UIKit
 * dropped the presentation (another modal was still presenting or dismissing)
 * and RevenueCat's promise will never settle. Before this, that one dropped
 * present left the flow armed until a cold start and every later tap silently
 * did nothing. The window keeps a quick double-tap — or a tap while offerings
 * are still loading, when there is genuinely nothing on screen *yet* — from
 * presenting twice, which is its own iOS hang.
 */
const LOST_PRESENTATION_MS = 2000;

function explainPurchasesUnavailable(): void {
  setTimeout(() => {
    Alert.alert(
      "Purchases aren't available right now",
      'The App Store isn\'t responding. Free weeks keep coming back while you wait — try again later.',
    );
  }, EXPLAIN_ARM_MS);
}

/**
 * Owns the whole "player wants more weeks" flow: presenting the RevenueCat
 * paywall, falling back to the in-app sheet when it can't be shown, crediting
 * what was bought, and reporting all of it.
 *
 * Lives here rather than in `GameChrome` because none of it is view work — it
 * is purchase policy, and keeping it out of the chrome is what lets it be read
 * (and one day tested) on its own.
 *
 * `runIsLive` is whether a run is actually on screen. Every value this hook
 * returns is derived through it, so a flow left over from a run that ended can
 * never render a surface or block one; see the release effect below.
 */
export function useBuyWeeksFlow(runIsLive: boolean): {
  /** A buy surface owns the screen — nothing else may present over it. */
  isOpen: boolean;
  /** Non-null only while the fallback sheet should be on screen. */
  sheetTrigger: BuyWeeksTrigger | null;
  open: (trigger: BuyWeeksTrigger, options?: BuyWeeksOpenOptions) => void;
  closeSheet: () => void;
} {
  const { reconcileAfterPaywall, state, weekBudget } = useGame();
  // Read at tap time by `open`, which is memoised without `state` so its
  // identity (and every effect keyed to it) doesn't churn every week.
  const stateRef = useRef(state);
  const weekBudgetRef = useRef(weekBudget);
  useEffect(() => {
    stateRef.current = state;
    weekBudgetRef.current = weekBudget;
  }, [state, weekBudget]);
  const [flow, setFlow] = useState<BuyFlow>(IDLE);
  // Synchronous mirror of `flow`, in the same shape as the store's
  // `purchasedWeeksRef`. Two taps landing in the same render both read the old
  // committed state and would both present; a double-present is the iOS hang
  // this codebase keeps tripping over (docs/bug-stuck-decision-modal.md), so
  // the guard has to see the first tap immediately.
  const flowRef = useRef<BuyFlow>(IDLE);
  // Read by the async fallback below, which resolves long after the tap that
  // started it — by then the run may be over. Seeded at mount and updated on
  // commit, which is early enough: a run ends by way of a state change, so the
  // effect below has already run by the time any promise continuation is
  // scheduled off the back of it.
  const runIsLiveRef = useRef(runIsLive);
  // Which presentation is current, so a lost one that settles late can't
  // close the flow out from under its replacement.
  const attemptRef = useRef(0);
  // When the current attempt actually called `presentPaywall()`; null while
  // offerings are still loading. Read by the lost-presentation check.
  const presentCalledAtRef = useRef<number | null>(null);

  const enter = useCallback((next: BuyFlow) => {
    flowRef.current = next;
    setFlow(next);
  }, []);

  // Ref-only: every value this hook returns is already derived through
  // `runIsLive`, so there is no state to reconcile here — just the guard to
  // release, or a run ending mid-flow would leave it armed and silently
  // no-op every later attempt.
  useEffect(() => {
    runIsLiveRef.current = runIsLive;
    if (!runIsLive) flowRef.current = IDLE;
  }, [runIsLive]);

  const open = useCallback(
    (trigger: BuyWeeksTrigger, options?: BuyWeeksOpenOptions) => {
      const source = options?.source ?? null;
      const current = flowRef.current;
      if (current.kind === 'paywall') {
        const calledAt = presentCalledAtRef.current;
        if (calledAt === null || Date.now() - calledAt < LOST_PRESENTATION_MS) return;
        track(EVENTS.PAYWALL_PRESENTATION_LOST, { trigger, source, lost_trigger: current.trigger });
      } else if (current.kind !== 'idle') {
        return;
      }
      if (purchasesBlocked()) {
        track(EVENTS.PURCHASE_RETRY_SUPPRESSED, { trigger, source });
        explainPurchasesUnavailable();
        return;
      }
      const attempt = ++attemptRef.current;
      presentCalledAtRef.current = null;
      // Superseded attempts still credit and report what they did — only the
      // flow itself belongs to the latest one.
      const settle = (next: BuyFlow) => {
        if (attempt === attemptRef.current) enter(next);
      };
      enter({ kind: 'paywall', trigger });
      track(EVENTS.PAYWALL_PRESENTATION_ATTEMPTED, { trigger, source, surface: 'revenuecat' });
      // The trigger picks the offering: the cliffhanger prefers its own
      // `weeks_cliffhanger` one when RevenueCat has it (see `offering-select.ts`).
      // The hosted paywall's `{{ custom.* }}` copy: company and week always,
      // the pinned card's title, teaser, choices, and stakes for the cliffhanger.
      const run = stateRef.current;
      const minutesUntilNextWeek = minutesUntilNextFreeWeek(weekBudgetRef.current, Date.now());
      const variables = paywallVariablesFor(
        {
          companyName: run?.companyName,
          week: run?.week,
          card: cliffhangerTeaserFor(run),
          minutesUntilNextFreeWeek: minutesUntilNextWeek,
        },
        trigger,
      );
      // out_of_weeks only: the free wait the paywall is set against, and which copy led here.
      const outOfWeeksProps =
        trigger === 'out_of_weeks'
          ? { minutes_until_next_week: minutesUntilNextWeek, copy_variant: OUT_OF_WEEKS_COPY_VARIANT }
          : {};
      presentWeeksPaywall(
        trigger,
        () => {
          if (attempt === attemptRef.current) presentCalledAtRef.current = Date.now();
          track(EVENTS.PAYWALL_SHOWN, {
            trigger,
            source,
            surface: 'revenuecat',
            card_id: trigger === 'cliffhanger' ? (cliffhangerTeaserFor(run)?.cardId ?? null) : null,
            ...outOfWeeksProps,
          });
        },
        variables,
      )
        .then(async ({ outcome, notPresentedReason, error }) => {
          if (outcome === 'not_presented') {
            track(EVENTS.PAYWALL_NOT_PRESENTED, { trigger, source, surface: 'revenuecat', reason: notPresentedReason });
            // Offerings failed to load, no paywall is attached, or this binary
            // predates the paywall UI native module. The sheet renders from a
            // hardcoded pack catalog, so it still works where this doesn't —
            // but only hand it the flow if there is still a run to hand it to.
            settle(runIsLiveRef.current ? { kind: 'sheet', trigger } : IDLE);
            return;
          }
          if (outcome !== 'error') notePurchaseSurfaceWorked();
          if (outcome === 'purchased' || outcome === 'restored') {
            let { weeks, revives } = await reconcileAfterPaywall();
            if (weeks === 0 && outcome === 'purchased') {
              await new Promise((resolve) => setTimeout(resolve, LEDGER_CATCHUP_RETRY_MS));
              // Summed, not replaced: each pass reports only what *it* newly
              // credited, so a revive the first pass picked up would be lost by
              // taking the second one's tally on its own.
              const retry = await reconcileAfterPaywall();
              weeks += retry.weeks;
              revives += retry.revives;
            }
            if (outcome === 'purchased') {
              track(EVENTS.PURCHASE_COMPLETED, {
                trigger,
                source,
                ...outOfWeeksProps,
                surface: 'revenuecat',
                outcome: 'purchased',
                weeks_granted: weeks,
                revives_granted: revives,
              });
            } else {
              track(EVENTS.PURCHASE_RESTORE_COMPLETED, {
                source: 'revenuecat_paywall',
                surface: 'revenuecat',
                trigger,
                // `source` already names the restore surface on this event.
                buy_source: source,
                outcome: 'restored',
                weeks,
                revives,
              });
            }
          } else if (outcome === 'cancelled') {
            track(EVENTS.PAYWALL_DISMISSED, { trigger, source, surface: 'revenuecat', outcome, ...outOfWeeksProps });
          } else if (outcome === 'error') {
            track(EVENTS.PURCHASE_FAILED, {
              trigger,
              source,
              surface: 'revenuecat',
              error_code: 'unknown',
              ...purchaseErrorProps(error),
            });
            // Only a genuine failure suppresses the review ask — deliberately
            // *not* `cancelled`. Dismissing a full-screen paywall is ordinary
            // browsing, and treating that as a failed purchase would mute the
            // review prompt for most players who ever glance at this screen.
            notePurchaseFailed();
            if (notePurchaseAttemptFailed()) explainPurchasesUnavailable();
          }
          settle(IDLE);
        })
        .catch((err: unknown) => {
          track(EVENTS.PURCHASE_FAILED, {
            trigger,
            source,
            surface: 'revenuecat',
            error_code: 'unknown',
            ...purchaseErrorProps(purchaseErrorDetails('unexpected', err)),
          });
          notePurchaseFailed();
          if (notePurchaseAttemptFailed()) explainPurchasesUnavailable();
          settle(IDLE);
        });
    },
    [enter, reconcileAfterPaywall],
  );

  const closeSheet = useCallback(() => enter(IDLE), [enter]);

  return {
    isOpen: runIsLive && flow.kind !== 'idle',
    sheetTrigger: runIsLive && flow.kind === 'sheet' ? flow.trigger : null,
    open,
    closeSheet,
  };
}
