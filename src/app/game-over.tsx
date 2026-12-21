import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Redirect, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Animated, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EVENTS, track } from '@/analytics/events';
import { retireAllHints } from '@/components/game/first-run-hint';
import { GameOverLeaderboardCard } from '@/components/game/game-over-leaderboard-card';
import { PaywallFooter } from '@/components/game/paywall-footer';
import { PrimaryButton } from '@/components/game/primary-button';
import { Sparkline } from '@/components/game/sparkline';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { randomReviveReason } from '@/game/revive-reasons';
import type { GameOverReason, GameState } from '@/game/types';
import { useTheme } from '@/hooks/use-theme';
import { formatCount, formatMoney } from '@/lib/format';
import { buildShareText } from '@/lib/share-card';
import { shareRunText } from '@/lib/share-run';
import {
  purchaseErrorProps,
  purchasesClient,
  purchasesAvailable,
  REVIVE_PRICE_LABEL,
  type PurchaseErrorCode,
} from '@/purchases';
import { useGame } from '@/state/game-store';
import { canRedeemRevive } from '@/state/revive';
import { bestScore } from '@/state/run-history';
import { notePurchaseFailed, requestReviewOnce } from '@/state/store-review';

/**
 * How long the personal-best review ask waits after this screen mounts. Longer
 * than the chrome's 350ms arming delays because this beat is a read, not a
 * transition: the score wants to land and be seen before anything is asked of the
 * player. Also keeps the sheet well clear of the modal presentation itself.
 */
const REVIEW_ARM_MS = 1200;

/**
 * How long the result gets to itself before the bailout card rises into view.
 * Short enough not to feel like a hang, long enough that the offer reads as a
 * second beat rather than part of the scoreboard.
 */
const OFFER_ARM_MS = 700;

/** Height of the valuation curve. Dropped to `CHART_HEIGHT_COMPACT` beside the bailout offer. */
const CHART_HEIGHT = 132;
const CHART_HEIGHT_COMPACT = 88;

const OUTCOME_WORD: Record<GameOverReason, string> = {
  bankruptcy: 'Bankrupt',
  acquired: 'Acquired',
  ipo: 'IPO',
};

/**
 * SF Symbols with the Android/web fallbacks this app pairs them with (same
 * shape `StatTile` takes). Equity is the Money tab's pie chart and customers
 * are HQ's two-person glyph on purpose: the ending should read as the same app
 * the run was played in.
 */
const OUTCOME_ICON: Record<GameOverReason, SymbolViewProps['name']> = {
  ipo: { ios: 'bell.fill', android: 'notifications_active', web: 'notifications_active' },
  acquired: { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' },
  bankruptcy: { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' },
};

const STAT_ICON = {
  valuation: { ios: 'building.columns.fill', android: 'account_balance', web: 'account_balance' },
  cash: { ios: 'banknote.fill', android: 'payments', web: 'payments' },
  stake: { ios: 'chart.pie.fill', android: 'pie_chart', web: 'pie_chart' },
  customers: { ios: 'person.2.fill', android: 'groups', web: 'groups' },
  team: { ios: 'briefcase.fill', android: 'work', web: 'work' },
} satisfies Record<string, SymbolViewProps['name']>;

/**
 * What the ending was, in numbers.
 *
 * The engine stores only the product (`finalScore` = founder equity × exit
 * valuation, see `scoreFor`), so the exit price is recovered by dividing —
 * the same inversion run history does. That also picks up an acquisition's
 * premium over the live valuation for free.
 *
 * `exitValuation` is null where there isn't one: a bankruptcy has no exit
 * price and scores a flat zero, and a founder diluted to nothing has no stake
 * to divide by.
 */
function exitFacts(state: GameState) {
  const take = state.finalScore ?? 0;
  const isBankruptcy = state.gameOver === 'bankruptcy';
  const exitValuation = isBankruptcy || state.founderEquity <= 0 ? null : take / state.founderEquity;
  const percent = state.founderEquity * 100;
  return {
    take,
    isBankruptcy,
    exitValuation,
    // A sliver of a stake rounds to "0%", which would read as owning nothing.
    stakeLabel: percent < 0.5 ? '<1%' : `${Math.round(percent)}%`,
  };
}

function headcountTotal(state: GameState): number {
  return Object.values(state.headcount).reduce((sum, n) => sum + n, 0);
}

export default function GameOverScreen() {
  const { state, revivePool, creditRevivePurchase, redeemRevive, runHistory, lastRunWasBest } = useGame();
  const router = useRouter();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [chartWidth, setChartWidth] = useState(0);

  const reason = state?.gameOver ?? null;
  const isBankruptcy = reason === 'bankruptcy';
  const best = runHistory ? bestScore(runHistory) : null;
  // The bailout is offered only on bankruptcy, and only where real purchases
  // work (iOS custom builds) — see `purchasesAvailable`. A revive already sitting
  // in the pool (a purchase that paid but never got redeemed, e.g. app killed
  // mid-flow) is claimable here too, even off the purchase path.
  const hasToken = revivePool ? canRedeemRevive(revivePool) : false;
  const canBailout = isBankruptcy && (purchasesAvailable || hasToken);

  // Random windfall flavor, picked once per mount so the pitch and the news-log
  // entry match. Cosmetic only — the cash granted is fixed in the engine.
  const [windfallReason] = useState(() => randomReviveReason());
  const [revivePrice, setRevivePrice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [errorCode, setErrorCode] = useState<PurchaseErrorCode | null>(null);
  // Set the instant we redeem, so the `!gameOver` re-render doesn't bounce to
  // `/` before the replace below has moved us to the live game.
  const [redeeming, setRedeeming] = useState(false);
  const [offerSlide] = useState(() => new Animated.Value(0));

  /**
   * Whether this run is over for good, as opposed to merely showing its ending.
   * A bailout still on the table means it isn't: the player can pay to carry on,
   * so `startFresh` is what settles it on that path.
   *
   * Waits for `revivePool` to resolve, or an unredeemed token would be missed in
   * the beat before the bailout offer appears.
   */
  const roundEndedForGood = reason !== null && revivePool !== null && !canBailout;

  // First-run hints are exactly that — first *run*. Retire the whole pass once
  // the round is settled, so the next company isn't taught the same lessons
  // again. A first-run player who pays to revive is continuing that run, not
  // ending it, and pulling their hints mid-game would be a strange thing to buy.
  // Idempotent, and Settings → Replay intro (and the debug reset) still bring
  // them back.
  useEffect(() => {
    if (roundEndedForGood) retireAllHints();
  }, [roundEndedForGood]);

  useEffect(() => {
    if (!reason) return;
    track(EVENTS.GAME_OVER_VIEWED, {
      reason,
      final_score: Math.round(state?.finalScore ?? 0),
      weeks: state?.week,
      is_new_best: lastRunWasBest,
    });
  }, [reason, state?.finalScore, state?.week, lastRunWasBest]);

  // The strongest "this player is happy" state the app can observe: a run that
  // survived *and* set a personal best — the same beat the "New personal best!"
  // line below celebrates. Never on bankruptcy, and never while the bailout pitch
  // is on screen, which would put an ask for a favour next to an ask for money.
  //
  // Armed rather than immediate, and the timer is cleared on unmount: this screen
  // is a modal, `startFresh` replaces it with `/onboarding`, and a stray timer
  // firing the system sheet mid-navigation is exactly this repo's documented
  // modal-hang class (docs/bug-stuck-decision-modal.md).
  const reviewDue = reason !== null && reason !== 'bankruptcy' && lastRunWasBest;
  useEffect(() => {
    if (!reviewDue) return;
    const timer = setTimeout(() => {
      requestReviewOnce('run_ended_best');
    }, REVIEW_ARM_MS);
    return () => clearTimeout(timer);
  }, [reviewDue]);

  // The offer is the screen's second beat: the result lands on its own, then
  // the bailout card rises from the bottom edge. A player holding a token has
  // already paid, so their claim button doesn't make them wait for the beat.
  useEffect(() => {
    if (!canBailout) return;
    const timer = setTimeout(
      () => {
        Animated.spring(offerSlide, {
          toValue: 1,
          useNativeDriver: true,
          damping: 18,
          stiffness: 140,
        }).start();
        if (!hasToken) {
          track(EVENTS.PAYWALL_SHOWN, { trigger: 'bankruptcy', surface: 'game_over' });
        }
      },
      hasToken ? 0 : OFFER_ARM_MS,
    );
    return () => clearTimeout(timer);
  }, [canBailout, hasToken, offerSlide]);

  // Load the live store price and record the bailout paywall attempt. Its
  // confirmed impression is emitted above only when the delayed card appears.
  useEffect(() => {
    if (!canBailout || hasToken) return;
    track(EVENTS.PAYWALL_PRESENTATION_ATTEMPTED, { trigger: 'bankruptcy', surface: 'game_over' });
    let cancelled = false;
    purchasesClient
      .getRevivePrice()
      .then((price) => {
        if (!cancelled) setRevivePrice(price ?? REVIVE_PRICE_LABEL);
      })
      .catch(() => {
        if (!cancelled) setRevivePrice(REVIVE_PRICE_LABEL);
      });
    return () => {
      cancelled = true;
    };
  }, [canBailout, hasToken]);

  // Reached only when a run has actually ended — but not while we're redeeming
  // (gameOver has just cleared and we're already navigating to `/hq` ourselves).
  if (!state || !state.gameOver) {
    if (redeeming) return null;
    return <Redirect href="/" />;
  }

  const startFresh = () => {
    // Walking away from the bailout ends the round for good, so this is the
    // other place the first-run pass retires (the mount effect above skips it
    // while a bailout is still being offered). A no-op when that effect has
    // already run.
    retireAllHints();
    if (canBailout && !hasToken) {
      track(EVENTS.PAYWALL_DISMISSED, {
        trigger: 'bankruptcy',
        surface: 'game_over',
        outcome: 'dismissed',
      });
    }
    // This screen is presented as a modal (see app/_layout.tsx). *Pushing*
    // onboarding would stack it inside this modal's sheet container, so it
    // would open in a bottom sheet instead of full screen — hence a replace,
    // which swaps this route out of the root stack and lets onboarding render
    // with its own (full-screen) presentation.
    //
    // Replace rather than `dismissAll()` + `push` because this screen is
    // usually the *only* route there is: launch runs `replace('/hq')`, and the
    // tab guards reach here via `<Redirect>`, which is also a replace. On that
    // single-route stack `dismissAll()` dispatches POP_TO_TOP at a navigator
    // with nothing to pop — it no-ops, warns, and leaves onboarding to be
    // pushed inside the modal after all.
    router.replace('/onboarding');
  };

  const handleShare = () => {
    // The guard above proves `gameOver` is set, but that narrowing doesn't
    // survive into a callback — pin it to a local.
    const endedWith = state.gameOver as GameOverReason;
    setSharing(true);
    const message = buildShareText({
      companyName: state.companyName,
      reason: endedWith,
      week: state.week,
      score: state.finalScore ?? 0,
      valuationHistory: state.valuationHistory,
    });
    shareRunText(message)
      .then((outcome) => {
        track(EVENTS.RUN_SHARED, {
          reason: endedWith,
          weeks: state.week,
          final_score: Math.round(state.finalScore ?? 0),
          is_new_best: lastRunWasBest,
          outcome,
        });
      })
      .finally(() => setSharing(false));
  };

  const finishRevive = () => {
    setRedeeming(true);
    // Redeem first (clears gameOver) so the tabs underneath stop redirecting
    // back to /game-over, then go straight to the live game.
    redeemRevive(windfallReason);
    // Named destination rather than `dismissAll()`, which lands somewhere
    // different depending on how deep the stack happens to be — and both
    // outcomes are wrong for a player who just paid for a bailout. On the
    // single-route stack this screen usually sits on, POP_TO_TOP has nothing
    // to pop, so the modal stays up while this component renders `null`
    // (`redeeming` is set): a blank screen. On a deeper stack it pops to `/`,
    // where `autoContinued` has already been spent for this launch, so the
    // start menu sits there instead of resuming. `/hq` is the intended
    // destination in both cases, so ask for it directly.
    router.replace('/hq');
  };

  const handleBailout = () => {
    setErrorCode(null);
    // Crash-recovery path: a paid-but-unredeemed token is already waiting —
    // claim it, no new charge.
    if (hasToken) {
      finishRevive();
      return;
    }
    setPending(true);
    track(EVENTS.PURCHASE_STARTED, { pack_id: 'revive', surface: 'game_over', trigger: 'bankruptcy' });
    purchasesClient
      .purchaseRevive()
      .then((result) => {
        setPending(false);
        if (result.status === 'success') {
          track(EVENTS.PURCHASE_COMPLETED, {
            pack_id: 'revive',
            price_label: revivePrice ?? REVIVE_PRICE_LABEL,
            outcome: 'purchased',
            surface: 'game_over',
            trigger: 'bankruptcy',
            revives_granted: 1,
          });
          creditRevivePurchase(result.transactionId);
          finishRevive();
        } else if (result.code === 'cancelled') {
          track(EVENTS.PURCHASE_CANCELLED, {
            pack_id: 'revive',
            surface: 'game_over',
            trigger: 'bankruptcy',
          });
          setErrorCode(result.code);
        } else {
          track(EVENTS.PURCHASE_FAILED, {
            pack_id: 'revive',
            error_code: result.code,
            surface: 'game_over',
            trigger: 'bankruptcy',
            ...purchaseErrorProps(result.details),
          });
          notePurchaseFailed();
          setErrorCode(result.code);
        }
      })
      .catch(() => {
        setPending(false);
        track(EVENTS.PURCHASE_FAILED, {
          pack_id: 'revive',
          error_code: 'unknown',
          surface: 'game_over',
          trigger: 'bankruptcy',
        });
        notePurchaseFailed();
        setErrorCode('unknown');
      });
  };

  const { take, exitValuation, stakeLabel } = exitFacts(state);
  /**
   * The offer owns the bottom of the screen when it's up, so the recap gives
   * ground: no stat grid, shorter curve. Without this the grid renders behind
   * the bailout card and its bottom row is simply cut off.
   */
  const compact = canBailout;
  // `?? []` for saves written before the series existed — same guard HQ uses.
  const history = state.valuationHistory ?? [];
  // The curve needs two points to be a line. In practice only a week-1
  // bankruptcy lands here, and its caption carries the week instead.
  const hasChart = history.length > 1;
  /** Green for an exit, red for a company that ran out of cash. */
  const curveColor = isBankruptcy ? theme.danger : theme.success;
  const caption = isBankruptcy
    ? `Out of runway in week ${state.week}`
    : `Your ${stakeLabel} of a ${exitValuation === null ? '—' : formatMoney(exitValuation)} exit`;

  return (
    <View style={[styles.screen, { backgroundColor: theme.background }]}>
      {/*
        Beat one: the run, then what it paid. The curve is the recap — 30-odd
        weeks of decisions the player actually made — and the money below it is
        its caption. Scrolls so a long stat grid can't be clipped by a short
        screen or a large text size.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[styles.result, { paddingTop: insets.top + Spacing.five }]}
        showsVerticalScrollIndicator={false}>
        <View style={styles.titleRow}>
          <SymbolView name={OUTCOME_ICON[state.gameOver]} size={14} tintColor={theme.textMuted} />
          <ThemedText type="sectionLabel" themeColor="textMuted" numberOfLines={1} style={styles.flex}>
            {state.companyName} · {OUTCOME_WORD[state.gameOver]}
          </ThemedText>
        </View>

        {hasChart ? (
          <View style={styles.chartBlock} onLayout={(event) => setChartWidth(event.nativeEvent.layout.width)}>
            {chartWidth > 0 ? (
              <Sparkline
                data={history}
                width={chartWidth}
                height={compact ? CHART_HEIGHT_COMPACT : CHART_HEIGHT}
                color={curveColor}
              />
            ) : null}
            <View style={styles.axisRow}>
              <ThemedText type="small" themeColor="textMuted">
                Week 0
              </ThemedText>
              <ThemedText type="small" themeColor="textMuted">
                Week {state.week}
              </ThemedText>
            </View>
          </View>
        ) : null}

        <ThemedText type="small" themeColor="textSecondary">
          {caption}
        </ThemedText>
        <ThemedText type="hero">{formatMoney(take)}</ThemedText>
        {lastRunWasBest ? (
          <ThemedText type="smallBold" themeColor="success">
            New personal best!
          </ThemedText>
        ) : best !== null && best > 0 ? (
          <ThemedText type="small" themeColor="textMuted">
            Personal best {formatMoney(best)}
          </ThemedText>
        ) : null}

        {compact ? null : (
          <View style={styles.grid}>
            {isBankruptcy ? (
              <StatTile icon={STAT_ICON.cash} label="Cash at the end" value={formatMoney(state.cash)} tone="danger" />
            ) : (
              <StatTile
                icon={STAT_ICON.valuation}
                label="Exit valuation"
                value={exitValuation === null ? '—' : formatMoney(exitValuation)}
              />
            )}
            <StatTile icon={STAT_ICON.stake} label="Your stake" value={stakeLabel} />
            <StatTile icon={STAT_ICON.customers} label="Customers" value={formatCount(state.customers)} />
            <StatTile icon={STAT_ICON.team} label="Team" value={formatCount(headcountTotal(state))} />
          </View>
        )}

        {/* Never beside the bailout offer: one ask at a time on this screen. */}
        {canBailout ? null : <GameOverLeaderboardCard isNewBest={lastRunWasBest} />}
      </ScrollView>

      {canBailout ? (
        /*
          Beat two: the offer, on its own surface at the bottom edge, arriving
          after the result has been read. Everything the purchase needs lives
          inside this card — pitch, price, the way out, and the compliance
          line — so the ending above stays an ending.
        */
        <Animated.View
          style={[
            styles.offer,
            {
              backgroundColor: theme.surface,
              borderColor: theme.border,
              paddingBottom: insets.bottom + Spacing.four,
              opacity: offerSlide,
              transform: [{ translateY: offerSlide.interpolate({ inputRange: [0, 1], outputRange: [40, 0] }) }],
            },
          ]}>
          <ThemedText type="small" themeColor="textSecondary" style={styles.centered}>
            🎩 {windfallReason}
          </ThemedText>
          <PrimaryButton
            label={hasToken ? 'Claim your inheritance' : `Take the money — ${revivePrice ?? REVIVE_PRICE_LABEL}`}
            loading={pending}
            disabled={pending}
            onPress={handleBailout}
          />
          {errorCode ? (
            <ThemedText type="small" themeColor="danger" style={styles.centered}>
              {errorCode === 'cancelled' ? 'Purchase cancelled.' : "Purchase didn't go through — try again."}
            </ThemedText>
          ) : null}
          <PrimaryButton label="New Game" variant="ghost" onPress={startFresh} disabled={pending} />
          {/*
            This screen is a paywall too, so it carries the same disclosure,
            restore control and terms links the week-pack sheet does. Hidden once
            a token is already in hand: there is nothing left to restore at that
            point, and the CTA above is already "claim it".
          */}
          {hasToken ? null : <PaywallFooter source="game_over" disclosure="One-time purchase" />}
        </Animated.View>
      ) : (
        // Share sits beside New Game rather than under the score: on a recap
        // worth showing off it's a real action, not a footnote.
        <View style={[styles.actions, { paddingBottom: insets.bottom + Spacing.four }]}>
          <PrimaryButton
            label={sharing ? 'Sharing…' : 'Share'}
            variant="secondary"
            disabled={sharing}
            accessibilityState={{ busy: sharing, disabled: sharing }}
            onPress={handleShare}
            style={styles.flex}
          />
          <PrimaryButton label="New Game" onPress={startFresh} style={styles.flex} />
        </View>
      )}
    </View>
  );
}

/** One number from the run, with the same icon treatment the HQ tiles use. */
function StatTile({
  icon,
  label,
  value,
  tone,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  value: string;
  tone?: 'danger';
}) {
  const theme = useTheme();
  const labelColor = tone === 'danger' ? theme.danger : theme.textMuted;

  return (
    <View style={[styles.tile, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <View style={styles.tileLabelRow}>
        <SymbolView name={icon} size={16} tintColor={labelColor} />
        <ThemedText type="small" themeColor={tone === 'danger' ? 'danger' : 'textMuted'} numberOfLines={1}>
          {label}
        </ThemedText>
      </View>
      <ThemedText type="cardValue" themeColor={tone === 'danger' ? 'danger' : 'text'} numberOfLines={1}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  centered: {
    textAlign: 'center',
  },
  /**
   * `flexGrow` + centring so a short recap (the compact bankruptcy one, or a
   * run too young to have a curve) sits in the middle of the space it has
   * rather than leaving a void above the buttons. Content taller than the
   * viewport has no slack to distribute, so it simply scrolls.
   */
  result: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: Spacing.four,
    paddingBottom: Spacing.four,
    gap: Spacing.two,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  chartBlock: {
    marginTop: Spacing.three,
    marginBottom: Spacing.three,
  },
  axisRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: Spacing.one,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
    marginTop: Spacing.three,
  },
  tile: {
    flexGrow: 1,
    flexBasis: '46%',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: Radius.md,
    padding: Spacing.three,
    gap: Spacing.half,
  },
  tileLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.one,
  },
  actions: {
    flexDirection: 'row',
    gap: Spacing.two,
    paddingHorizontal: Spacing.four,
  },
  offer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: Radius.sheet,
    borderTopRightRadius: Radius.sheet,
    padding: Spacing.four,
    gap: Spacing.two,
  },
});
