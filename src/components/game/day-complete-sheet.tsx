import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ActionTip } from '@/components/game/action-tip';
import { BottomSheet } from '@/components/game/bottom-sheet';
import { CliffhangerCardPreview } from '@/components/game/cliffhanger-card-preview';
import { PrimaryButton } from '@/components/game/primary-button';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { formatMoney } from '@/lib/format';
import type { PriceTeaser } from '@/purchases';
import type { ActionNow, CliffhangerTeaser, TomorrowAgenda } from '@/state/day-close';
import { outOfWeeksBuyLabel } from '@/state/out-of-weeks-offer';
import { formatClockCountdown, WEEK_REGEN_MS, WEEKS_BANK_CAP } from '@/state/week-budget';

/**
 * The end-of-day beat: shown once per local day when the week budget runs out,
 * in place of the footer's plain full stop. Names the run's score-in-progress
 * and the one concrete thing waiting tomorrow, so the day closes on a reason to
 * come back rather than on a locked door.
 *
 * Tone is fixed by PRD F12 (`plans/prd-endgame-and-depth.md`): diegetic, never
 * an energy meter, never a countdown, never guilt — and always dismissible,
 * since the daily limit is a pacing device and not a gate to pay past.
 */
export function DayCompleteSheet({
  visible,
  companyName,
  week,
  stake,
  agenda,
  cliffhangerCard,
  actionTip,
  onActionTip,
  onBuyWeeks,
  priceTeaser,
  allNighterOffer,
  onRemindMe,
  onDismiss,
  onDismissed,
  outOfWeeksPrice,
  nextFreeWeekAt,
}: {
  visible: boolean;
  companyName: string;
  week: number;
  /** Founder take-home at the current valuation — the run's score-in-progress. */
  stake: number;
  agenda: TomorrowAgenda | null;
  /** The pinned card behind a `cliffhanger` agenda: the panel's headline, with its choices and stakes. */
  cliffhangerCard?: CliffhangerTeaser | null;
  /** Something still worth doing today (a raise), shown as a tappable 💡 row. */
  actionTip?: ActionNow | null;
  onActionTip?: () => void;
  /** Present only where real purchases work; omit to render no purchase affordance. */
  onBuyWeeks?: () => void;
  /**
   * The live store price of the cheapest pack in the offering "Find out now"
   * opens, quoted on that button. Null (or absent) keeps the plain label.
   */
  priceTeaser?: PriceTeaser | null;
  /**
   * The install's first wall: the buy button becomes a free all-nighter
   * instead, on every platform (nothing is bought).
   */
  allNighterOffer?: { weeks: number; onClaim: () => void } | null;
  /**
   * Present only while the one-shot OS permission ask is still unspent. The
   * system dialog follows this tap and nothing else at the wall, so the player
   * knows what they're agreeing to before iOS asks.
   */
  onRemindMe?: () => void;
  onDismiss: () => void;
  /** The sheet has finished animating away — see `BottomSheet`'s `onDismissed`. */
  onDismissed?: () => void;
  /**
   * The live price of the cheapest pack in the out_of_weeks (`weeks`)
   * offering — quoted on the non-cliffhanger buy button. Never the cliffhanger
   * offering's price (`priceTeaser`). Null keeps a plain "buy weeks" label.
   */
  outOfWeeksPrice?: PriceTeaser | null;
  /** Epoch ms the next free week lands; the non-cliffhanger buy button sits beside its countdown. */
  nextFreeWeekAt?: number | null;
}) {
  // A pinned card turns the close into a cliffhanger: the panel ends on what
  // next week brings, and buying weeks becomes finding out.
  const cliffhanger = agenda?.kind === 'cliffhanger';
  const theme = useTheme();
  return (
    <BottomSheet visible={visible} onClose={onDismiss} onDismissed={onDismissed}>
      {cliffhanger && cliffhangerCard ? (
        <>
          {/* One focal point: the decision. "To be continued…" is its eyebrow
              (the banner's own warning label), not a second headline. */}
          <View style={styles.header}>
            <ThemedText type="sectionLabel" style={{ color: theme.warning }}>
              To be continued…
            </ThemedText>
            <CliffhangerCardPreview teaser={cliffhangerCard} size="prominent" />
          </View>
          {/* The number worth protecting overnight, as one quiet row — the
              company and week are already in the HUD behind the sheet. */}
          <View style={[styles.stakeRow, { borderColor: theme.border }]}>
            <ThemedText type="small" themeColor="textSecondary">
              Your stake
            </ThemedText>
            <ThemedText type="smallBold" style={styles.stakeValue}>
              {formatMoney(stake)}
            </ThemedText>
          </View>
        </>
      ) : (
        <>
          <View style={styles.header}>
            <ThemedText type="title">{cliffhanger ? 'To be continued…' : "That's the week planned out"}</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {companyName} — week {week}
            </ThemedText>
          </View>

          {/* The number worth protecting overnight — the run's score so far, not a
              spent-resource readout. */}
          <View style={styles.stake}>
            <ThemedText type="small" themeColor="textSecondary">
              Your stake
            </ThemedText>
            <ThemedText type="title">{formatMoney(stake)}</ThemedText>
          </View>

          {agenda ? (
            <View style={styles.agenda}>
              <ThemedText type="small" themeColor="textSecondary">
                {cliffhanger ? 'Next week' : 'Next up'}
              </ThemedText>
              <ThemedText type="smallBold">{agenda.line}</ThemedText>
            </View>
          ) : null}
        </>
      )}

      {actionTip && onActionTip ? <ActionTip action={actionTip} onPress={onActionTip} /> : null}

      <ThemedText type="footnote" themeColor="textMuted">
        A week comes back every {WEEK_REGEN_MS / 60_000} minutes — a full sprint of {WEEKS_BANK_CAP} in{' '}
        {(WEEKS_BANK_CAP * WEEK_REGEN_MS) / 3_600_000} hours.
      </ThemedText>

      {onRemindMe ? (
        <>
          <PrimaryButton label="Notify me when weeks are back" onPress={onRemindMe} />
          <PrimaryButton label="Back soon" variant="ghost" onPress={onDismiss} />
        </>
      ) : (
        <PrimaryButton label="Back soon" onPress={onDismiss} />
      )}
      {allNighterOffer ? (
        <PrimaryButton
          label={`First all-nighter's on us (+${allNighterOffer.weeks} weeks)`}
          variant="secondary"
          onPress={allNighterOffer.onClaim}
        />
      ) : onBuyWeeks && !cliffhanger ? (
        <>
          {/* out_of_weeks: the free option and the paid one side by side, so
              the button reads as a choice to pay rather than another freebie. */}
          <NextFreeWeekLine at={visible ? (nextFreeWeekAt ?? null) : null} />
          <PrimaryButton label={outOfWeeksBuyLabel(outOfWeeksPrice ?? null)} variant="secondary" onPress={onBuyWeeks} />
        </>
      ) : onBuyWeeks ? (
        <PrimaryButton label={buyLabel(cliffhanger, priceTeaser ?? null)} variant="secondary" onPress={onBuyWeeks} />
      ) : null}
    </BottomSheet>
  );
}

/**
 * "Find out now · 20 weeks for $1.99" when a live price is known; the plain
 * label otherwise. Cliffhanger only — the out_of_weeks label is
 * `outOfWeeksBuyLabel`.
 */
function buyLabel(cliffhanger: boolean, priceTeaser: PriceTeaser | null): string {
  if (!cliffhanger) return outOfWeeksBuyLabel(null);
  return priceTeaser ? `Find out now · ${priceTeaser.weeks} weeks for ${priceTeaser.priceLabel}` : 'Find out now';
}

/** "Next free week in 23m 10s — or skip the wait:", ticking each second while shown. */
function NextFreeWeekLine({ at }: { at: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [at]);
  if (at === null) return null;
  return (
    <ThemedText type="small" themeColor="textSecondary" style={styles.nextFreeWeek}>
      Next free week in <ThemedText type="smallBold">{formatClockCountdown(Math.max(0, at - now))}</ThemedText> — or
      skip the wait:
    </ThemedText>
  );
}

const styles = StyleSheet.create({
  header: {
    gap: Spacing.half,
  },
  stake: {
    gap: Spacing.half,
  },
  agenda: {
    gap: Spacing.half,
  },
  stakeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: Spacing.two,
  },
  stakeValue: {
    fontVariant: ['tabular-nums'],
  },
  nextFreeWeek: {
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
});
