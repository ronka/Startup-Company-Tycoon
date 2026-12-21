import { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';

import { EVENTS, track } from '@/analytics/events';
import { AppleSignInButton } from '@/components/game/apple-sign-in-button';
import { Card } from '@/components/game/card';
import { PrimaryButton } from '@/components/game/primary-button';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useGame } from '@/state/game-store';
import { useLeaderboard } from '@/state/leaderboard-provider';

/**
 * The leaderboard ask at the end of a run, where it replaced the automatic
 * week-5 sheet (Dec 2026): the player has a final score to post, and a new
 * personal best makes the case for itself. Inline rather than the shared join
 * sheet, because that sheet is mounted in the game layout under this modal.
 * Hidden for anyone already publishing or who opted out, and on builds
 * without Sign in with Apple.
 */
export function GameOverLeaderboardCard({ isNewBest }: { isNewBest: boolean }) {
  const { account } = useGame();
  const { canJoin, joined, prefs, rank, join } = useLeaderboard();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinedHere, setJoinedHere] = useState(false);

  const offer = canJoin && prefs !== null && prefs.optIn === 'unset' && !joined;

  useEffect(() => {
    if (!offer) return;
    track(EVENTS.LEADERBOARD_OPTIN_PROMPT_SHOWN, {
      source: 'game_over',
      rank: rank?.rank ?? null,
      is_new_best: isNewBest,
    });
    // Once per game-over screen; a rank landing later shouldn't log a second showing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer]);

  if (joinedHere) {
    return (
      <Card style={styles.card}>
        <ThemedText type="smallBold" themeColor="success">
          You&apos;re on the leaderboard.
        </ThemedText>
      </Card>
    );
  }
  if (!offer) return null;

  const handleJoin = () => {
    if (pending) return;
    setError(null);
    setPending(true);
    join('game_over')
      .then((outcome) => {
        if (outcome === 'joined') setJoinedHere(true);
        if (outcome === 'error') setError("Couldn't join right now — try again.");
      })
      .finally(() => setPending(false));
  };

  return (
    <Card style={styles.card}>
      <ThemedText type="smallBold">{isNewBest ? 'Post your best run' : 'See how this run stacks up'}</ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        {rank
          ? `This run would be #${rank.rank} of ${rank.total} on the global leaderboard.`
          : 'Put this run on the global leaderboard and compare it with other founders.'}{' '}
        Only the company name and its numbers are shown, never your name or Apple ID.
      </ThemedText>
      {account.status === 'signed-in' ? (
        <PrimaryButton label="Join leaderboard" variant="secondary" onPress={handleJoin} loading={pending} />
      ) : (
        <AppleSignInButton onPress={handleJoin} />
      )}
      {error ? (
        <ThemedText type="small" themeColor="danger">
          {error}
        </ThemedText>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: Spacing.two,
  },
});
