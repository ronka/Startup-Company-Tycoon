import { StyleSheet, View } from 'react-native';

import { BottomSheet } from '@/components/game/bottom-sheet';
import { PrimaryButton } from '@/components/game/primary-button';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { FirstSessionAskVariant } from '@/state/first-session-ask';

/** The notification tomorrow's 9am reminder would carry, as of now. */
export interface TomorrowPreview {
  title: string;
  body: string;
}

/**
 * The first-session notification soft ask: one plain question before iOS's
 * one-shot permission dialog, so the dialog only ever appears to a player who
 * just said yes. Shown once per install (see `first-session-ask.ts`).
 *
 * Two variants. `investors_check_in` is the original copy every existing
 * install keeps. `come_back_tomorrow` (new installs, the `d1_hook_v1` cohort)
 * makes the reason concrete: it shows the very notification that would land
 * at 9am tomorrow, so the yes is to "tell me how this turns out", not to
 * notifications in general.
 *
 * Saying yes only closes the sheet. The chrome mounts the OS ask from
 * `onDismissed`, once the sheet has finished sliding away — presenting the
 * system dialog into the sheet's dismissal frame hangs iOS
 * (docs/bug-stuck-decision-modal.md).
 */
export function FirstSessionAskSheet({
  visible,
  companyName,
  variant = 'investors_check_in',
  tomorrow,
  onAccept,
  onDecline,
  onDismissed,
}: {
  visible: boolean;
  companyName: string;
  variant?: FirstSessionAskVariant;
  /** Only used by `come_back_tomorrow`; without it that variant falls back to a generic preview. */
  tomorrow?: TomorrowPreview | null;
  onAccept: () => void;
  onDecline: () => void;
  /** The sheet has finished animating away (iOS). */
  onDismissed?: () => void;
}) {
  const theme = useTheme();
  if (variant === 'come_back_tomorrow') {
    const preview = tomorrow ?? { title: companyName, body: `${companyName} keeps building overnight — see what changed.` };
    return (
      <BottomSheet visible={visible} onClose={onDecline} onDismissed={onDismissed}>
        <View style={styles.header}>
          <ThemedText type="sectionLabel" style={{ color: theme.warning }}>
            Come back tomorrow
          </ThemedText>
          <ThemedText type="sheetTitle">{companyName} doesn&apos;t stop when you put the phone down</ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            Your free weeks refill overnight, and there&apos;s news waiting in the morning. Want the heads-up?
          </ThemedText>
        </View>
        {/* A lock-screen-style preview of tomorrow's 9am reminder. */}
        <View
          style={[styles.preview, { backgroundColor: theme.backgroundElement, borderColor: theme.border }]}
          accessibilityLabel={`Tomorrow at 9 AM: ${preview.title}. ${preview.body}`}
        >
          <View style={styles.previewRow}>
            <ThemedText type="smallBold">{preview.title}</ThemedText>
            <ThemedText type="footnote" themeColor="textMuted">
              Tomorrow, 9:00
            </ThemedText>
          </View>
          <ThemedText type="small" themeColor="textSecondary">
            {preview.body}
          </ThemedText>
        </View>
        <PrimaryButton label="Remind me tomorrow at 9" onPress={onAccept} />
        <PrimaryButton label="Not now" variant="ghost" onPress={onDecline} />
      </BottomSheet>
    );
  }
  return (
    <BottomSheet visible={visible} onClose={onDecline} onDismissed={onDismissed}>
      <View style={styles.header}>
        <ThemedText type="sheetTitle">Your investors check in every morning — want a heads-up?</ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          We&apos;ll nudge you when there&apos;s news at {companyName} and when your weeks are back. Nothing else.
        </ThemedText>
      </View>
      <PrimaryButton label="Yes, keep me posted" onPress={onAccept} />
      <PrimaryButton label="Not now" variant="ghost" onPress={onDecline} />
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    gap: Spacing.one,
  },
  preview: {
    gap: Spacing.half,
    padding: Spacing.three,
    borderRadius: Radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: Spacing.two,
  },
});
