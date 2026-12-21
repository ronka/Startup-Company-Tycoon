/**
 * Thin React store wrapping the pure engine. The UI dispatches GameActions;
 * this delegates to the engine reducer and autosaves the serialized GameState
 * to AsyncStorage after every change. It holds no game logic of its own.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';

import {
  accountAvailable,
  deleteAccount as deleteAccountRequest,
  hasSessionToken,
  signInWithApple as signInWithAppleRequest,
  signOut as signOutOfAccount,
  syncEntitlements as syncEntitlementsRequest,
} from '@/account';
import { getCurrentRoute } from '@/analytics/current-route';
import { EVENTS, gameProps, track } from '@/analytics/events';
import { posthog, registerAnalyticsRelease } from '@/analytics/posthog';
import { totalHeadcount } from '@/game/balance';
import { newGame, normalizeSave, reduce } from '@/game/engine';
import { featuresUnlockedBy, newlyCompletedQuests, type QuestId } from '@/game/unlocks';
import { isCapstoneWeek, isMidpointWeek, syncArc } from '@/game/arcs';
import { standupCardForStreak, standupTierForStreak } from '@/game/events/standup';
import { ROUND_ORDER, type FocusId, type GameAction, type GameState } from '@/game/types';
import { deriveWeeklyStats } from '@/lib/derived-stats';
import { ROUND_CELEBRATION_TOTAL_MS } from '@/lib/round-celebration-timing';
import { isRunId, newRunId } from '@/lib/run-id';
import {
  configurePurchases,
  getStoreTransactions,
  reconcileOnLaunch,
  restorePurchases as restorePurchasesFromStore,
  syncPostHogAttribute,
  type LaunchReconciliation,
  type RestoreOutcome,
} from '@/purchases';
import { buildSyncPayload, mergeEntitlements, type ServerEntitlements } from '@/purchases/entitlement-sync';
import { arcMidpointEvent, arcPropsFor, arcSyncEvents, pinBeat } from '@/state/arc-analytics';
import { initialStreak, updateStreak, type StreakState } from '@/state/daily-streak';
import {
  initialRollBudget,
  isRollBudgetExhausted,
  refreshRollBudget,
  spendRoll,
  type RollBudget,
} from '@/state/roll-budget';
import { initialRunHistory, isNewBest, recordRun, type RunHistory } from '@/state/run-history';
import { finishedMissions, reviewMomentBlockedBy } from '@/state/review-ask';
import { maxWeekReached, milestonesCrossed } from '@/state/run-milestones';
import { markInstallDay, reportReviewSuppressed, requestReviewOnce } from '@/state/store-review';
import {
  canRedeemRevive,
  creditReviveTransaction,
  creditReviveTransactions,
  grantReviveToken,
  initialRevivePool,
  consumeReviveToken,
  type RevivePool,
} from '@/state/revive';
import {
  advanceFirstAllNighter,
  canClaimFirstAllNighter,
  creditFirstAllNighter,
  creditTransaction,
  creditTransactions,
  dateKey,
  FIRST_ALL_NIGHTER_WEEKS,
  initialFirstAllNighterStatus,
  parseFirstAllNighterStatus,
  grantPurchasedWeeks,
  initialPurchasedWeeksPool,
  INITIAL_FREE_WEEKS,
  initialWeekBudget,
  canSpendAnyWeek,
  isWeekBudgetExhausted,
  nextWeekRegenAt,
  refreshWeekBudget,
  spendWeekFromPools,
  weekBankFullAt,
  WEEKS_BANK_CAP,
  type FirstAllNighterStatus,
  type PurchasedWeeksPool,
  type WeekBudget,
} from '@/state/week-budget';
import { useWidgetSync } from '@/widgets/sync';

export const STORAGE_KEY = 'startup-tycoon/save/v3';
export const WEEK_BUDGET_STORAGE_KEY = 'startup-tycoon/week-budget/v1';
export const PURCHASED_WEEKS_STORAGE_KEY = 'startup-tycoon/purchased-weeks/v1';
export const REVIVE_STORAGE_KEY = 'startup-tycoon/revive/v1';
export const STREAK_STORAGE_KEY = 'startup-tycoon/streak/v1';
export const PROFILE_STORAGE_KEY = 'startup-tycoon/profile/v1';
export const RUN_HISTORY_STORAGE_KEY = 'startup-tycoon/run-history/v1';
export const ROLL_STORAGE_KEY = 'startup-tycoon/rolls/v1';
/** Local calendar day the closing panel was last shown for. Written by `game-chrome.tsx`; read here as "has this install ever hit a wall". */
export const DAY_COMPLETE_STORAGE_KEY = 'startup-tycoon/day-complete/last-shown';
/** The install's one free all-nighter — a `FirstAllNighterStatus` string. */
export const FIRST_ALL_NIGHTER_STORAGE_KEY = 'startup-tycoon/first-all-nighter/v1';
/**
 * Set when a guided run finishes its last mission; cleared once the
 * `missions_complete` review ask is spent or suppressed. Persisted so a kill
 * between the mission and the next recap doesn't lose the moment.
 */
export const MISSIONS_REVIEW_PENDING_KEY = 'startup-tycoon/store-review/missions-pending';

/** The guided ladder's final mission (`unlocks.ts`): finishing it arms the `missions_complete` review ask. */
const FINAL_MISSION_ID: QuestId = 'customers';

/**
 * Leftovers of the `initial-free-weeks-v1` experiment (Sep 2026), which shipped
 * its 10-week variant as `INITIAL_FREE_WEEKS`. Enrolled installs still carry
 * the assignment marker and three persisted super properties that would
 * otherwise tag every future event. Idempotent, so it simply runs every launch.
 */
const LEGACY_INITIAL_WEEKS_STORAGE_KEY = 'startup-tycoon/experiment/initial-free-weeks-v1';
const LEGACY_INITIAL_WEEKS_PROPS = ['initial_weeks_experiment', 'initial_weeks_variant', 'initial_weeks'];

function clearInitialWeeksExperiment(): void {
  AsyncStorage.removeItem(LEGACY_INITIAL_WEEKS_STORAGE_KEY).catch(() => {});
  for (const prop of LEGACY_INITIAL_WEEKS_PROPS) posthog.unregister(prop).catch(() => {});
}

/** Where a regen credit was noticed — the `source` on `week_regen_credited`. */
type RegenSource = 'launch' | 'resume' | 'live';

/**
 * `week_regen_credited` for a `refreshWeekBudget` that credited weeks. Skips
 * the one-off conversion of a midnight-refill save, which isn't regen. Callers
 * dedupe (see `regenCreditedFromRef`), since the same stale budget can be
 * refreshed from more than one path.
 */
function trackRegen(before: WeekBudget, after: WeekBudget, source: RegenSource): void {
  if (before.regenFrom === undefined || after.weeksRemaining <= before.weeksRemaining) return;
  track(EVENTS.WEEK_REGEN_CREDITED, {
    weeks_gained: after.weeksRemaining - before.weeksRemaining,
    weeks_remaining: after.weeksRemaining,
    reached_cap: after.weeksRemaining >= WEEKS_BANK_CAP,
    source,
  });
}

/**
 * Load the persisted week budget, refreshed against "now". A brand-new install
 * (no save, no budget) gets the `INITIAL_FREE_WEEKS` first grant; a save
 * without a budget is a legacy/corrupt existing install and gets a full bank.
 * `resetAll` never comes through here — it resets to a full bank in memory —
 * so resetting can't farm the first grant.
 * Exported for tests; application code calls it only during provider hydration.
 */
export async function loadWeekBudget(isNewInstall: boolean): Promise<WeekBudget> {
  const now = new Date();
  clearInitialWeeksExperiment();
  const raw = await AsyncStorage.getItem(WEEK_BUDGET_STORAGE_KEY);
  if (raw) {
    const saved = JSON.parse(raw) as WeekBudget;
    const refreshed = refreshWeekBudget(saved, now);
    trackRegen(saved, refreshed, 'launch');
    return refreshed;
  }
  // No save and no budget is a true first launch: the one place the install
  // day is stamped (a save cleared later still leaves its budget behind).
  if (isNewInstall) markInstallDay().catch(() => {});
  return initialWeekBudget(now, isNewInstall ? INITIAL_FREE_WEEKS : WEEKS_BANK_CAP);
}

/**
 * The revision of the intro story this build ships. Bump it when the intro is
 * revamped enough that existing players should see it again; profiles stamped
 * with an older version replay the full sequence.
 */
export const ONBOARDING_VERSION = 2;

/** The player's own profile — set once, survives every `NEW_GAME` (unlike `GameState`, which is fully replaced). */
export interface PlayerProfile {
  ceoName: string;
  /**
   * Which intro revision this player has completed. Absent (legacy profiles,
   * or after "Replay intro") means they've never seen the current one, so the
   * full story sequence plays instead of jumping straight to name entry.
   */
  onboardingVersion?: number;
}

/**
 * Cross-device purchase recovery (Sign in with Apple + the Neon entitlement
 * ledger). `appleUserId` is only ever populated by a *fresh* sign-in in this
 * session — a relaunch that finds a persisted session token sets `signed-in`
 * without it, since our own opaque session token doesn't carry it. That's
 * fine: the UI only needs to know *whether* an account is linked, never the
 * id itself.
 */
export interface AccountState {
  status: 'signed-out' | 'signed-in';
  appleUserId?: string;
}

type StoreAction =
  | GameAction
  | { type: 'HYDRATE'; state: GameState | null }
  | { type: 'SET_STATE'; state: GameState }
  /** Store-only: marks guided-run quests done so their unlocks stick. The engine never sees it. */
  | { type: 'RECORD_QUESTS'; questIds: QuestId[] }
  /** Store-only: starts the chapter the run moved into (freezing its baseline) and records missions met. See `syncArc`. */
  | { type: 'SYNC_ARC' };

/** Exported for testing the store-layer dispatch path without rendering a `GameProvider`. */
export function storeReducer(state: GameState | null, action: StoreAction): GameState | null {
  switch (action.type) {
    case 'HYDRATE':
      // Saves from before the leaderboard have no run id; give them one here,
      // the single place every loaded save passes through. The autosave then
      // persists it, so the id is stable from this launch on.
      return action.state && !isRunId(action.state.runId) ? { ...action.state, runId: newRunId() } : action.state;
    case 'SET_STATE':
      return action.state;
    case 'NEW_GAME': {
      const run = { ...newGame(action.companyName, action.seed, action.focus, action.logo), runId: newRunId() };
      // The schedule is stamped here, not in `newGame()`, so the engine and its
      // sim snapshot never see it.
      return action.guided ? { ...run, unlockSchedule: 'guided-ui', questsDone: [] } : run;
    }
    case 'RECORD_QUESTS': {
      if (!state) return state;
      const done = state.questsDone ?? [];
      const added = action.questIds.filter((id) => !done.includes(id));
      return added.length ? { ...state, questsDone: [...done, ...added] } : state;
    }
    case 'SYNC_ARC':
      return state ? syncArc(state) : state;
    default:
      return state === null ? state : reduce(state, action);
  }
}

/**
 * Emit the analytics event for a single non-TICK game action, tagged with the
 * action's own params and the run context as it stood just before the action.
 * TICK is handled separately (rate-limit + post-tick diff); this covers every
 * other player decision from one place.
 */
/**
 * Delay before the funding-round review ask. A raise now throws the
 * round-closed confetti, so the ask waits for the party to finish rather than
 * landing on top of it. That also keeps it clear of the term sheet sheet's
 * dismissal: iOS hangs when one modal presents into another's transition
 * (docs/bug-stuck-decision-modal.md).
 */
const FUNDING_REVIEW_ARM_MS = ROUND_CELEBRATION_TOTAL_MS + 500;

/**
 * A Series A or B raise is the app's best-populated success beat — most runs that
 * survive the early weeks reach one, unlike a finished run or a long streak.
 *
 * `state` here is the **pre-action** snapshot (see `dispatchWithSnapshot`), so
 * `ROUND_ORDER[state.roundsRaised]` names the round being raised right now. Matched
 * by name rather than by a `roundsRaised >= n` count so inserting a round into
 * `ROUND_ORDER` can't silently re-point this at the wrong one. Seed is excluded: it
 * arrives too early to read as an achievement.
 */
function armFundingRoundReviewAsk(state: GameState): void {
  const round = ROUND_ORDER[state.roundsRaised];
  if (round !== 'seriesA' && round !== 'seriesB') return;
  // A raise taken *out of* insolvency is a rescue, not a victory lap — the
  // insolvency banner is still on the HQ tab and the run is still in trouble.
  // Pre-action state again: the raise lands cash, but the player's read of the
  // moment was formed by the state they were in when they tapped.
  //
  // Reading `pendingEvent` off the pre-action snapshot is sound here specifically
  // because `ACCEPT_FUNDING_OFFER` never draws a card: what's pending before the raise is
  // what's pending after it. Any future action that both raises and draws would
  // need a live read instead.
  const blockedBy = reviewMomentBlockedBy({
    insolvent: deriveWeeklyStats(state).insolvent,
    modalBusy: state.pendingEvent !== null,
  });
  if (blockedBy) {
    reportReviewSuppressed('funding_round', blockedBy);
    return;
  }
  setTimeout(() => {
    requestReviewOnce('funding_round');
  }, FUNDING_REVIEW_ARM_MS);
}

/**
 * Fast-path guard for the debounced auto-sync effect: a stand-in for "has
 * anything worth pushing changed" without needing a `getStoreTransactions()`
 * round trip just to find out. `weeksSpent`/`revivesSpent` plus the sorted
 * union of both pools' locally-known transaction ids is the entire payload
 * that can change between two pool states (see the plan's Task 7 guard note).
 */
function pushSignature(purchased: PurchasedWeeksPool, revives: RevivePool): string {
  const ids = [...new Set([...purchased.grantedTransactionIds, ...revives.grantedTransactionIds])].sort();
  return JSON.stringify({ weeksSpent: purchased.weeksSpent ?? 0, revivesSpent: revives.tokensSpent ?? 0, ids });
}

function captureAction(action: GameAction, state: GameState): void {
  const base = gameProps(state);
  switch (action.type) {
    case 'SET_PENDING_HIRES':
      track(EVENTS.HIRES_CHANGED, { ...base, role: action.role, delta: action.delta });
      break;
    case 'SET_MORALE_LEVER':
      track(EVENTS.MORALE_LEVER_TOGGLED, { ...base, active: action.active });
      break;
    case 'HIRE_CLEVEL':
      track(EVENTS.CLEVEL_HIRED, { ...base, role: action.role, candidate_id: action.candidateId });
      break;
    case 'FIRE_CLEVEL':
      track(EVENTS.CLEVEL_FIRED, { ...base, role: action.role });
      break;
    case 'ACCEPT_FUNDING_OFFER': {
      // Keeps the `funding_round_raised` name so existing funnels still count raises.
      const offer = state.fundingOffers?.find((o) => o.id === action.offerId);
      track(EVENTS.FUNDING_ROUND_RAISED, {
        ...base,
        round: ROUND_ORDER[state.roundsRaised] ?? null,
        investor_id: offer?.investorId ?? null,
        amount: offer ? Math.round(offer.amount) : null,
        dilution: offer?.dilution ?? null,
        is_bridge: offer?.isBridge ?? null,
        offers_on_table: state.fundingOffers?.length ?? 0,
      });
      break;
    }
    case 'DECLINE_FUNDING_OFFER': {
      const offer = state.fundingOffers?.find((o) => o.id === action.offerId);
      track(EVENTS.FUNDING_OFFER_DECLINED, {
        ...base,
        round: offer?.round ?? null,
        investor_id: offer?.investorId ?? null,
        amount: offer ? Math.round(offer.amount) : null,
        dilution: offer?.dilution ?? null,
      });
      break;
    }
    case 'GO_PUBLIC':
      track(EVENTS.RUN_ENDED_IPO, base);
      break;
    case 'ANSWER_EVENT':
      track(EVENTS.EVENT_DECISION_MADE, {
        ...base,
        choice_index: action.choiceIndex,
        card_id: state.pendingEvent?.id ?? null,
        card_title: state.pendingEvent?.title ?? null,
      });
      break;
    case 'SET_FOCUS':
      track(EVENTS.FOCUS_CHANGED, { ...base, focus: action.focus, previous_focus: state.focus });
      break;
    case 'SET_COMPANY_LOGO':
      track(EVENTS.COMPANY_LOGO_CHANGED, { ...base, logo: action.logo, had_logo: state.companyLogo != null });
      break;
    default:
      break;
  }
}

interface GameContextValue {
  /** Current run, or null when no game exists (fresh install / clean slate). */
  state: GameState | null;
  /**
   * State as it was immediately before the most recent TICK, for "vs last
   * week" deltas and animations. Null until a tick has happened this
   * session; unaffected by non-tick actions (hiring, answering events, ...)
   * so the UI's delta baseline only shifts on an actual week advancing.
   * UI-only — never touches the pure engine's GameState shape.
   */
  previousState: GameState | null;
  /** True until the whole initial load resolves — including the launch purchase reconciliation. */
  loading: boolean;
  /**
   * True as soon as the autosave read settles (found, missing, or failed) —
   * strictly earlier than `loading`, which also waits on a RevenueCat network
   * round trip. This is the signal for "we now know whether a run exists", so
   * launch routing (`src/app/index.tsx`) and the splash gate can act on the
   * save without being held behind the store call.
   */
  saveLoaded: boolean;
  dispatch: (action: GameAction) => void;
  /** `focus` is the onboarding founder type; omitted, the run starts on `core`. `logo` is the emoji picked at founding. */
  startNewGame: (companyName: string, focus?: FocusId, seed?: number, logo?: string) => void;
  /** Wipe the autosave and clear in-memory state. */
  clearSave: () => void;
  /**
   * Full factory reset: wipes the current run *and* the player's profile (CEO
   * name), streak, week budget, and purchased-weeks pool, and removes their
   * persisted keys. Unlike `clearSave`, the next onboarding starts from
   * scratch — both name and company are asked again. Purchased weeks are not
   * special-cased here: the design already accepts local week-loss on
   * reinstall (anonymous RC IDs), and `resetAll` is the in-app equivalent —
   * Task 5's launch reconciliation re-credits any still-owed weeks from
   * RevenueCat once that lands.
   */
  resetAll: () => void;
  /**
   * The player's own profile (CEO name): null until the initial load resolves,
   * and also doubles as "never set" — this player's very first run ever.
   * Outlives `NEW_GAME`; not cleared by `clearSave()`.
   */
  profile: PlayerProfile | null;
  /** Sets the CEO name once and persists it; never asked again after this. */
  setCeoName: (name: string) => void;
  /** Stamps the profile as having completed the current intro revision, so it isn't replayed. */
  markOnboardingSeen: () => void;
  /** Clears the intro stamp so the full story plays again (Settings → Replay intro, QA). */
  replayOnboarding: () => void;
  /**
   * The daily week budget (PRD F12): null until the initial load resolves.
   * `TICK` is rejected once `weeksRemaining` hits 0, unless
   * `devFreePlay` is on. Everything else (hiring, raising, answering a
   * decision, browsing tabs) stays fully usable at zero.
   */
  weekBudget: WeekBudget | null;
  /**
   * The daily hire-roll budget: null until the initial load resolves. One
   * pool shared across all three C-level seats, which is what makes "which
   * seat do I spend this on?" a real decision. `ROLL_CANDIDATES` is rejected
   * once `rollsRemaining` hits 0 unless `devFreePlay` is on; the last rolled
   * offer stays hireable at zero, so an empty budget never leaves the player
   * with nothing to do.
   */
  rollBudget: RollBudget | null;
  /**
   * IAP-purchased weeks (separate from the free daily budget): cap-exempt,
   * never expire, and outlive `NEW_GAME` / game over. Spent only after the
   * free budget is exhausted. Null until the initial load resolves.
   */
  purchasedWeeks: PurchasedWeeksPool | null;
  /** Dev-only grant with no transaction ledger involved (debug menu). */
  grantPurchasedWeeks: (amount: number) => void;
  /**
   * Credits a completed IAP by its transaction ID (Task 5): the weeks and
   * the granted-tx ledger update in the same write, so a purchase can never
   * end up marked granted without its weeks landing too. Idempotent per
   * transaction ID.
   */
  creditPurchase: (weeksGranted: number, transactionId: string) => void;
  /**
   * Bankruptcy-bailout (revive) token pool: cap-free consumables bought via
   * IAP, redeemed on the game-over screen. Null until the initial load resolves.
   */
  revivePool: RevivePool | null;
  /** Dev-only grant of one revive token with no transaction ledger (debug menu). */
  grantReviveToken: () => void;
  /**
   * Credits a completed revive IAP by its transaction ID: the token and the
   * granted-tx ledger update in the same write. Idempotent per transaction ID.
   */
  creditRevivePurchase: (transactionId: string) => void;
  /**
   * The player-initiated "Restore Purchases" pass required by App Review
   * (Guideline 3.1.1), backing the control on every screen that sells
   * something. Asks the store what this Apple ID has bought, credits anything
   * the ledgers haven't seen — weeks and revive tokens alike, each into its own
   * pool in one atomic write — and reports what landed so the UI can say
   * exactly what the player got back. Idempotent: already-credited
   * transactions are skipped, so repeated taps never double-grant.
   */
  restorePurchases: () => Promise<RestoreOutcome>;
  /**
   * Credits whatever a just-closed RevenueCat paywall bought.
   *
   * The hosted paywall reports only *how it closed* — never a transaction — so
   * this is how a purchase made on it actually reaches the pools. It runs the
   * exact `getCustomerInfo()`-against-the-ledger diff the launch pass runs, and
   * credits through the same atomic primitives, which is what keeps the hosted
   * paywall from becoming a second crediting path with its own rules.
   *
   * Deliberately not `restorePurchases()`: that calls the SDK's
   * `restorePurchases()`, which refreshes the StoreKit receipt and can put an
   * Apple ID sign-in prompt on screen the instant a purchase completes.
   *
   * Returns what landed. Idempotent — anything already in the ledger is skipped.
   */
  reconcileAfterPaywall: () => Promise<{ weeks: number; revives: number }>;
  /**
   * Cross-device purchase recovery (Sign in with Apple): `signed-out` until
   * the initial load resolves *and* on every platform where it isn't
   * available (`accountAvailable` is false off iOS custom builds).
   */
  account: AccountState;
  /**
   * Native Apple sign-in, then `/api/auth/apple`, then an immediate sync
   * pass (`firstLink: true`) so a device that's been playing signed-out
   * doesn't lose local purchases to a server that's never heard of them.
   * Resolves to the outcome rather than throwing — a cancelled sign-in is
   * not an error.
   */
  signInWithApple: () => Promise<'signed-in' | 'cancelled' | 'error'>;
  /** Clears the local session token and local `account` state only — the server account and its balance survive (see the plan). */
  signOut: () => void;
  /** Deletes the server account (Guideline 5.1.1(v)), then signs out locally. No-op (returns `'error'`) if not signed in. */
  deleteAccount: () => Promise<'ok' | 'error'>;
  /**
   * Redeem one revive token: consume it and dispatch the `REVIVE` engine action
   * (restore cash, clear the fuse, un-end the run) with the given windfall
   * `reason` flavor. No-op if no token is available or no run is active.
   */
  redeemRevive: (reason: string) => void;
  /**
   * True while the install sits at its *first* wall with the free all-nighter
   * unclaimed — the closing panel swaps its buy button for "+3 weeks on us".
   */
  firstAllNighterOffered: boolean;
  /**
   * Credits the free all-nighter (`FIRST_ALL_NIGHTER_WEEKS` to the free
   * budget, never the purchased pool) and retires the offer. Returns whether
   * anything was credited; a double tap credits once.
   */
  claimFirstAllNighter: () => boolean;
  /** A guided run finished its missions and the `missions_complete` review ask is waiting for a recap to ride. */
  missionsReviewArmed: boolean;
  /** Disarms the `missions_complete` ask once it's been asked or suppressed. */
  settleMissionsReview: () => void;
  /** Dev-only escape hatch so playtesting is never rate-limited. Not persisted. */
  devFreePlay: boolean;
  setDevFreePlay: (freePlay: boolean) => void;
  /** Dev-only: drop the current run straight into bankruptcy game-over, to exercise the bailout flow. */
  devForceBankruptcy: () => void;
  /** Daily-play streak (PRD F12); null until the initial load resolves. */
  streak: StreakState | null;
  /**
   * Every completed run (bankruptcy, acquisition, or IPO), newest first;
   * null until the initial load resolves. Outlives `NEW_GAME` and revive —
   * only `resetAll` clears it.
   */
  runHistory: RunHistory | null;
  /**
   * True when the run that just ended (the current `gameOver` state, if any)
   * set a new personal best. Set the instant the run is recorded; cleared on
   * `NEW_GAME` and `resetAll`.
   */
  lastRunWasBest: boolean;
}

const GameContext = createContext<GameContextValue | null>(null);

export function GameProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(storeReducer, null);
  const [previousState, setPreviousState] = useState<GameState | null>(null);
  const [loading, setLoading] = useState(true);
  // Resolves ahead of `loading`, as soon as the autosave read settles — see the
  // context type above and the mount effect below.
  const [saveLoaded, setSaveLoaded] = useState(false);
  const [weekBudget, setWeekBudget] = useState<WeekBudget | null>(null);
  const [rollBudget, setRollBudget] = useState<RollBudget | null>(null);
  const [purchasedWeeks, setPurchasedWeeks] = useState<PurchasedWeeksPool | null>(null);
  // Synchronous mirror of `purchasedWeeks`, for the same reason as
  // `revivePoolRef` below: `restorePurchases` has to read the *current*
  // granted-tx ledger before its store round-trip, and reading committed React
  // state would let a purchase completing in the same beat go unseen — the
  // restore would then re-report those weeks as "newly restored" even though
  // `creditTransactions` correctly refuses to grant them twice.
  const purchasedWeeksRef = useRef<PurchasedWeeksPool | null>(null);
  const [revivePool, setRevivePool] = useState<RevivePool | null>(null);
  // A synchronous mirror of `revivePool` so a purchase-success handler that
  // credits a token and then immediately redeems it (same tick, before React
  // re-renders) reads the just-credited token instead of a stale value. Kept
  // in sync on commit below, and updated eagerly by `applyRevivePool`.
  const revivePoolRef = useRef<RevivePool | null>(null);
  const [accountState, setAccountState] = useState<AccountState>({ status: 'signed-out' });
  // Synchronous mirror, same reason as `purchasedWeeksRef`/`revivePoolRef`:
  // `performSync` needs the *current* signed-in status, and reading committed
  // React state could race a sign-in/sign-out that just happened in the same
  // handler.
  const accountStateRef = useRef<AccountState>({ status: 'signed-out' });
  // The serialized signature (weeksSpent, revivesSpent, sorted union of both
  // pools' granted-tx ids) of the last entitlements push that actually
  // landed. The debounced auto-sync effect below fires on every pool change
  // — including the one *this* sync's own merge just wrote back — so without
  // this guard it would loop forever. A ref, not state, so back-to-back
  // changes within one handler compare against the truth (see the plan).
  const lastPushedPayloadRef = useRef<string | null>(null);
  const [devFreePlay, setDevFreePlay] = useState(false);
  // Null (not `initialStreak`) until the load resolves: null also doubles as
  // "no streak was ever saved", which the standup-injection effect below
  // treats as this player's very first session, distinct from "already
  // credited today".
  const [streak, setStreak] = useState<StreakState | null>(null);
  // Null until the load resolves; also doubles as "no profile was ever saved".
  const [profile, setProfileState] = useState<PlayerProfile | null>(null);
  // Null until the load resolves; also doubles as "no history was ever saved".
  const [runHistory, setRunHistory] = useState<RunHistory | null>(null);
  // Whether the run that just ended (the current `gameOver` state, if any) set
  // a new personal best. Set in the game-over transition below; cleared on
  // `NEW_GAME` so it never bleeds into the next run's game-over screen.
  const [lastRunWasBest, setLastRunWasBest] = useState(false);
  // The install's one free all-nighter. Null until the load resolves.
  const [firstAllNighter, setFirstAllNighter] = useState<FirstAllNighterStatus | null>(null);
  // Synchronous latch so two taps in one render credit the gift once.
  const firstAllNighterClaimingRef = useRef(false);
  // The `wallHitAt` of the wall the gift was claimed at, so the return past it
  // reports `returned_via: 'first_all_nighter'` rather than 'regen'.
  const allNighterWallRef = useRef<number | null>(null);
  const [missionsReviewArmed, setMissionsReviewArmed] = useState(false);
  // Set by the TICK that empties both pools; read (and cleared) by the diff
  // effect's `week_advanced`, which carries the `first_wall_at` person property.
  const wallJustHitAtRef = useRef<string | null>(null);
  // `session_backgrounded`: when this foreground session began, and how many
  // weeks it advanced. Reset on every return from the background.
  // Null until the mount effect below stamps the launch.
  const sessionStartedAtRef = useRef<number | null>(null);
  const weeksThisSessionRef = useRef(0);

  // Updates the revive pool through both the synchronous ref mirror and React
  // state, so back-to-back reads within one handler (credit → redeem) are
  // consistent. Declared ahead of the mount effect (and every other effect)
  // below: both `performSync` and the debounced auto-sync effect need it —
  // and the same declared-before-use requirement — before they're defined.
  // `useCallback` with an empty dep array: it closes over only refs and a
  // `useState` setter, both stable across renders, so the identity genuinely
  // never needs to change — which is what lets `performSync` below (and the
  // effects that call it) list it as a dependency without re-running on
  // every render.
  const applyRevivePool = useCallback((updater: (prev: RevivePool) => RevivePool) => {
    const next = updater(revivePoolRef.current ?? initialRevivePool());
    revivePoolRef.current = next;
    setRevivePool(next);
  }, []);

  // The purchased-weeks counterpart to `applyRevivePool`, so a credit is
  // visible to the very next read in the same handler — which is exactly what
  // a "buy, then restore" sequence does.
  const applyPurchasedWeeks = useCallback((updater: (prev: PurchasedWeeksPool) => PurchasedWeeksPool) => {
    const next = updater(purchasedWeeksRef.current ?? initialPurchasedWeeksPool());
    purchasedWeeksRef.current = next;
    setPurchasedWeeks(next);
  }, []);

  /**
   * The single entitlements-sync pass every caller funnels through — launch,
   * sign-in, the debounced auto-sync effect, and restore — mirroring why
   * `applyReconciliation` further below is the one place a reconciliation
   * pass turns into credited pools.
   *
   * `skipIfUnchanged` is only ever `true` for the passive auto-sync trigger:
   * forced triggers (sign-in, restore) always hit the network, since they're
   * explicit player actions expecting a round trip. The guard runs *before*
   * `getStoreTransactions()` — a native round trip — so an unrelated pool
   * change (spending a week) doesn't cost one every time the debounce fires.
   *
   * Reads the *fresh* refs after the network call, not the pre-call
   * snapshot, before merging — the 8s request timeout is long enough for a
   * TICK to land in between, and merging against a stale snapshot would
   * silently drop a transaction id it added in that window (the exact
   * replace-instead-of-union failure `entitlement-sync.ts` warns about,
   * reintroduced through a different door). The *payload* pushed is still
   * built from the pre-call snapshot — an under-counted `weeksSpent` in that
   * race errs in the player's favour, same as the plan's sync-model note.
   */
  const performSync = useCallback(
    async (opts: { firstLink: boolean; skipIfUnchanged: boolean }): Promise<boolean> => {
      if (!accountAvailable || accountStateRef.current.status !== 'signed-in') return false;
      const purchasedBefore = purchasedWeeksRef.current ?? initialPurchasedWeeksPool();
      const revivesBefore = revivePoolRef.current ?? initialRevivePool();
      const signature = pushSignature(purchasedBefore, revivesBefore);
      if (opts.skipIfUnchanged && lastPushedPayloadRef.current === signature) return false;

      const storeTransactions = await getStoreTransactions();
      const payload = buildSyncPayload(purchasedBefore, revivesBefore, storeTransactions);
      const result = await syncEntitlementsRequest(payload);
      if (result.status !== 'ok') return false;

      const purchasedNow = purchasedWeeksRef.current ?? initialPurchasedWeeksPool();
      const revivesNow = revivePoolRef.current ?? initialRevivePool();
      const merged = mergeEntitlements(purchasedNow, revivesNow, result.entitlements, { firstLink: opts.firstLink });
      applyPurchasedWeeks(() => merged.purchased);
      applyRevivePool(() => merged.revives);
      lastPushedPayloadRef.current = pushSignature(merged.purchased, merged.revives);
      track(EVENTS.ENTITLEMENTS_SYNCED, {
        weeks: merged.purchased.weeksRemaining,
        revives: merged.revives.tokensRemaining,
      });
      return true;
    },
    [applyPurchasedWeeks, applyRevivePool],
  );

  /** Merges a bare `ServerEntitlements` (e.g. the `/api/auth/apple` response) without a network round trip — the sign-in fallback when the immediate post-auth sync fails. */
  const mergeServerEntitlements = (server: ServerEntitlements, opts: { firstLink: boolean }): void => {
    const purchasedNow = purchasedWeeksRef.current ?? initialPurchasedWeeksPool();
    const revivesNow = revivePoolRef.current ?? initialRevivePool();
    const merged = mergeEntitlements(purchasedNow, revivesNow, server, opts);
    applyPurchasedWeeks(() => merged.purchased);
    applyRevivePool(() => merged.revives);
  };

  // Load the autosave (and the daily week budget + streak, refreshed against
  // "now") once on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // False until the save read proves this is a new install. A failed read
      // must never make an existing install eligible for the first-day grant.
      let isNewInstall = false;
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        isNewInstall = raw === null;
        if (!cancelled && raw) {
          // Every save goes through `normalizeSave`: there is no version gate,
          // so the only safe assumption is that any save may predate the
          // current shape. It is a no-op on a current one.
          dispatch({ type: 'HYDRATE', state: normalizeSave(JSON.parse(raw) as GameState) });
        }
      } catch (err) {
        console.warn('[game-store] failed to load save', err);
      } finally {
        // Flipped here rather than with `loading` below: launch routing only
        // needs to know whether a run exists, and everything after this point
        // (week budget, purchases, streak, ...) would make it wait on a
        // network call before the player sees their game.
        if (!cancelled) setSaveLoaded(true);
      }
      try {
        const loadedWeekBudget = await loadWeekBudget(isNewInstall);
        if (!cancelled) setWeekBudget(loadedWeekBudget);
      } catch (err) {
        console.warn('[game-store] failed to load week budget', err);
        if (!cancelled) setWeekBudget(initialWeekBudget(new Date()));
      }
      try {
        let status = parseFirstAllNighterStatus(await AsyncStorage.getItem(FIRST_ALL_NIGHTER_STORAGE_KEY));
        if (status === null) {
          // First launch with this code: a closing panel already on record
          // means a wall veteran, who doesn't get a "first wall" gift.
          const daySeen = await AsyncStorage.getItem(DAY_COMPLETE_STORAGE_KEY);
          status = initialFirstAllNighterStatus(daySeen !== null);
        }
        if (!cancelled) setFirstAllNighter(status);
      } catch (err) {
        console.warn('[game-store] failed to load first all-nighter', err);
        // Fail closed: a read error must not hand out a gift.
        if (!cancelled) setFirstAllNighter('ineligible');
      }
      try {
        const pending = await AsyncStorage.getItem(MISSIONS_REVIEW_PENDING_KEY);
        if (!cancelled) setMissionsReviewArmed(pending !== null);
      } catch {
        // Losing an armed review ask is harmless.
      }
      try {
        const raw = await AsyncStorage.getItem(ROLL_STORAGE_KEY);
        const saved = raw ? (JSON.parse(raw) as RollBudget) : null;
        const refreshed = refreshRollBudget(saved ?? initialRollBudget(new Date()), new Date());
        if (!cancelled) setRollBudget(refreshed);
      } catch (err) {
        console.warn('[game-store] failed to load roll budget', err);
        if (!cancelled) setRollBudget(initialRollBudget(new Date()));
      }
      let loadedPurchasedWeeks = initialPurchasedWeeksPool();
      try {
        const raw = await AsyncStorage.getItem(PURCHASED_WEEKS_STORAGE_KEY);
        const saved = raw ? (JSON.parse(raw) as PurchasedWeeksPool) : null;
        loadedPurchasedWeeks = saved ?? initialPurchasedWeeksPool();
        if (!cancelled) setPurchasedWeeks(loadedPurchasedWeeks);
      } catch (err) {
        console.warn('[game-store] failed to load purchased weeks', err);
        if (!cancelled) setPurchasedWeeks(loadedPurchasedWeeks);
      }
      let loadedRevivePool = initialRevivePool();
      try {
        const raw = await AsyncStorage.getItem(REVIVE_STORAGE_KEY);
        const saved = raw ? (JSON.parse(raw) as RevivePool) : null;
        loadedRevivePool = saved ?? initialRevivePool();
        if (!cancelled) setRevivePool(loadedRevivePool);
      } catch (err) {
        console.warn('[game-store] failed to load revive pool', err);
        if (!cancelled) setRevivePool(loadedRevivePool);
      }
      // Reconciled locally (not via functional setState updates) because the
      // account sync pass below needs the *result* synchronously, in the same
      // pass — and because `purchasedWeeksRef`/`revivePoolRef` are otherwise
      // still null at this point (they're only assigned by the persistence
      // effects, after commit), which would make a `performSync` call here
      // read `initialPurchasedWeeksPool()` instead of what was just loaded.
      let reconciledPurchasedWeeks = loadedPurchasedWeeks;
      let reconciledRevivePool = loadedRevivePool;
      try {
        // No-ops off iOS / in Expo Go (see src/purchases/index.native.ts).
        // Crash-safe delivery (Task 5): diffs RC's transaction history against
        // what's already been granted (the ledger just loaded above) and
        // credits anything still owed, so a purchase interrupted mid-flow
        // (e.g. app killed right after payment) self-heals on the next
        // launch instead of losing the weeks. `creditTransactions` folds the
        // credit and the ledger update into the *same* persisted object, so
        // there's no window where one could land without the other.
        configurePurchases();
        syncPostHogAttribute(posthog.getDistinctId()).catch(() => {});
        const { newlyGrantedWeeks, newlyGrantedRevives } = await reconcileOnLaunch(
          new Set(loadedPurchasedWeeks.grantedTransactionIds),
          new Set(loadedRevivePool.grantedTransactionIds),
        );
        if (newlyGrantedWeeks.length > 0) {
          reconciledPurchasedWeeks = creditTransactions(loadedPurchasedWeeks, newlyGrantedWeeks);
        }
        if (newlyGrantedRevives.length > 0) {
          reconciledRevivePool = creditReviveTransactions(loadedRevivePool, newlyGrantedRevives);
        }
      } catch (err) {
        console.warn('[game-store] failed to reconcile purchases', err);
      }
      if (!cancelled) {
        purchasedWeeksRef.current = reconciledPurchasedWeeks;
        revivePoolRef.current = reconciledRevivePool;
        setPurchasedWeeks(reconciledPurchasedWeeks);
        setRevivePool(reconciledRevivePool);
      }
      // Cross-device purchase recovery: order matters here — RC reconciliation
      // (just above) credits any pending local transactions first, then this
      // sync pushes them up and pulls the server's truth down. `firstLink:
      // false` because this is a *returning* signed-in device, not a fresh
      // link — see `performSync`.
      //
      // `performSync` is deliberately NOT awaited: it can involve an 8s
      // network timeout, and this whole IIFE still has to reach the
      // `finally` below that flips `loading` false. Awaiting it here would
      // hold every `loading`-gated effect — the autosave effect included —
      // hostage to that round trip, breaking exactly the offline guarantee
      // the plan calls out in §12 ("nothing blocks, nothing throws").
      // `hasSessionToken()` is a local SecureStore read, not a network call,
      // so it's fine to await.
      try {
        if (!cancelled && accountAvailable && (await hasSessionToken())) {
          accountStateRef.current = { status: 'signed-in' };
          if (!cancelled) setAccountState(accountStateRef.current);
          performSync({ firstLink: false, skipIfUnchanged: false }).catch((err) =>
            console.warn('[game-store] failed to sync entitlements on launch', err),
          );
        }
      } catch (err) {
        console.warn('[game-store] failed to check for a session on launch', err);
      }
      try {
        const raw = await AsyncStorage.getItem(STREAK_STORAGE_KEY);
        if (!cancelled && raw) setStreak(JSON.parse(raw) as StreakState);
      } catch (err) {
        console.warn('[game-store] failed to load streak', err);
      }
      try {
        const raw = await AsyncStorage.getItem(PROFILE_STORAGE_KEY);
        if (!cancelled && raw) setProfileState(JSON.parse(raw) as PlayerProfile);
      } catch (err) {
        console.warn('[game-store] failed to load profile', err);
      }
      try {
        const raw = await AsyncStorage.getItem(RUN_HISTORY_STORAGE_KEY);
        if (!cancelled) setRunHistory(raw ? (JSON.parse(raw) as RunHistory) : initialRunHistory());
      } catch (err) {
        console.warn('[game-store] failed to load run history', err);
        if (!cancelled) setRunHistory(initialRunHistory());
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `performSync` is stable (see its own `useCallback`), so including it
    // doesn't turn this into a run-on-every-render effect — it still only
    // ever runs once, on mount.
  }, [performSync]);

  // Autosave after every change (once the initial load has settled).
  useEffect(() => {
    if (loading) return;
    if (state === null) {
      AsyncStorage.removeItem(STORAGE_KEY).catch(() => {});
      return;
    }
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch((err) =>
      console.warn('[game-store] failed to save', err),
    );
  }, [state, loading]);

  // Free weeks regenerate on a clock, so the budget has to be re-read while
  // the app is open (polled, only while below the cap) and on every return
  // from the background, where JS timers don't run. `refreshWeekBudget` hands
  // back the same object until a week actually lands, so the poll is free
  // otherwise. The setter only applies the result to the budget it was
  // computed from, and the ref keeps the event to one per credited budget:
  // resume and the poll can both fire on the same stale closure.
  const regenCreditedFromRef = useRef<WeekBudget | null>(null);
  useEffect(() => {
    if (loading || weekBudget === null || weekBudget.regenFrom == null) return;
    const check = (source: RegenSource) => {
      if (regenCreditedFromRef.current === weekBudget) return;
      const next = refreshWeekBudget(weekBudget, new Date());
      if (next === weekBudget) return;
      regenCreditedFromRef.current = weekBudget;
      trackRegen(weekBudget, next, source);
      setWeekBudget((prev) => (prev === weekBudget ? next : prev));
    };
    const timer = setInterval(() => check('live'), 15_000);
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') check('resume');
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [loading, weekBudget]);

  // Persist the week budget alongside the save whenever it changes.
  useEffect(() => {
    if (loading || weekBudget === null) return;
    AsyncStorage.setItem(WEEK_BUDGET_STORAGE_KEY, JSON.stringify(weekBudget)).catch((err) =>
      console.warn('[game-store] failed to save week budget', err),
    );
  }, [weekBudget, loading]);

  // Persist the free all-nighter status whenever it changes.
  useEffect(() => {
    if (loading || firstAllNighter === null) return;
    AsyncStorage.setItem(FIRST_ALL_NIGHTER_STORAGE_KEY, firstAllNighter).catch((err) =>
      console.warn('[game-store] failed to save first all-nighter', err),
    );
  }, [firstAllNighter, loading]);

  // `session_backgrounded`: the nearest thing to a quit event. Its own
  // mount-once listener (not the week-regen one, which only subscribes below
  // the bank cap and resubscribes on every budget change), reading the latest
  // values through a ref.
  const sessionLatestRef = useRef({ state, weekBudget, purchasedWeeks, devFreePlay, profile });
  useEffect(() => {
    sessionLatestRef.current = { state, weekBudget, purchasedWeeks, devFreePlay, profile };
  });
  useEffect(() => {
    sessionStartedAtRef.current = Date.now();
    let backgrounded = false;
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') {
        if (backgrounded) {
          sessionStartedAtRef.current = Date.now();
          weeksThisSessionRef.current = 0;
        }
        backgrounded = false;
        return;
      }
      if (status !== 'background' || backgrounded) return;
      backgrounded = true;
      const latest = sessionLatestRef.current;
      const run = latest.state;
      track(EVENTS.SESSION_BACKGROUNDED, {
        ...(run ? gameProps(run) : {}),
        session_seconds: Math.round((Date.now() - (sessionStartedAtRef.current ?? Date.now())) / 1_000),
        weeks_this_session: weeksThisSessionRef.current,
        at_wall: isWeekBudgetExhausted(latest.weekBudget, latest.purchasedWeeks, latest.devFreePlay),
        free_weeks_remaining: latest.weekBudget?.weeksRemaining ?? null,
        purchased_weeks_remaining: latest.purchasedWeeks?.weeksRemaining ?? null,
        pending_event_id: run?.pendingEvent?.id ?? null,
        game_over: run?.gameOver ?? null,
        route: getCurrentRoute(),
        // A run exists, or the current intro has been completed.
        onboarding_done: run !== null || latest.profile?.onboardingVersion === ONBOARDING_VERSION,
      });
    });
    return () => subscription.remove();
  }, []);

  // Credit rolls the run has earned from events (the golden standup streak).
  // The engine can only count them — the budget is keyed to a real calendar
  // day, which `src/game/` never sees — so the handoff is a monotone counter
  // and this effect credits whatever it has not credited yet. Crediting a
  // difference rather than reacting to an event makes it idempotent: a
  // re-render, a reload mid-grant, or a double commit all land the same rolls.
  const creditedRollGrantsRef = useRef<number | null>(null);
  useEffect(() => {
    if (loading || rollBudget === null || state === null) return;
    const earned = state.rollGrantsEarned;
    const credited = creditedRollGrantsRef.current;
    creditedRollGrantsRef.current = earned;
    // First observation of a run (hydrate, new game, revive) sets the
    // baseline without crediting — those grants were spent in an earlier
    // session, and their rolls went into that session's budget.
    if (credited === null || earned <= credited) return;
    const owed = earned - credited;
    // Deliberately *not* clamped to `ROLLS_BANK_CAP`. The cap exists to stop a
    // week-long absence banking into a pile — it is a rule about the free daily
    // allowance. This roll was earned by picking it over cash and morale, and
    // clamping would silently make that a dead choice for anyone sitting at the
    // cap. Same reasoning that makes `PurchasedWeeksPool` cap-exempt.
    setRollBudget((prev) => (prev === null ? prev : { ...prev, rollsRemaining: prev.rollsRemaining + owed }));
  }, [state, rollBudget, loading]);

  // Persist the hire-roll budget whenever it changes. Its own key and its own
  // effect, exactly like the week budget: the two allowances refresh on the
  // same day boundary but are otherwise unrelated pools.
  useEffect(() => {
    if (loading || rollBudget === null) return;
    AsyncStorage.setItem(ROLL_STORAGE_KEY, JSON.stringify(rollBudget)).catch((err) =>
      console.warn('[game-store] failed to save roll budget', err),
    );
  }, [rollBudget, loading]);

  // Persist the purchased-weeks pool whenever it changes, and keep the ref
  // mirror in sync with each committed value.
  useEffect(() => {
    purchasedWeeksRef.current = purchasedWeeks;
    if (loading || purchasedWeeks === null) return;
    AsyncStorage.setItem(PURCHASED_WEEKS_STORAGE_KEY, JSON.stringify(purchasedWeeks)).catch((err) =>
      console.warn('[game-store] failed to save purchased weeks', err),
    );
  }, [purchasedWeeks, loading]);

  // Persist the revive-token pool whenever it changes, and keep the ref mirror
  // in sync with each committed value.
  useEffect(() => {
    revivePoolRef.current = revivePool;
    if (loading || revivePool === null) return;
    AsyncStorage.setItem(REVIVE_STORAGE_KEY, JSON.stringify(revivePool)).catch((err) =>
      console.warn('[game-store] failed to save revive pool', err),
    );
  }, [revivePool, loading]);

  // Debounced auto-sync: any purchased-pool or revive-pool change (a
  // purchase or a spend) pushes and pulls entitlements, ~2s after the last
  // change settles. `performSync`'s own `skipIfUnchanged` guard (via
  // `lastPushedPayloadRef`) is what actually breaks the feedback loop this
  // sync's own merge would otherwise cause — see the plan's Task 7 note.
  useEffect(() => {
    if (loading || accountState.status !== 'signed-in' || purchasedWeeks === null || revivePool === null) return;
    const timer = setTimeout(() => {
      performSync({ firstLink: false, skipIfUnchanged: true }).catch((err) =>
        console.warn('[game-store] auto-sync failed', err),
      );
    }, 2000);
    return () => clearTimeout(timer);
  }, [purchasedWeeks, revivePool, accountState.status, loading, performSync]);

  // Persist the streak whenever it changes.
  useEffect(() => {
    if (loading || streak === null) return;
    AsyncStorage.setItem(STREAK_STORAGE_KEY, JSON.stringify(streak)).catch((err) =>
      console.warn('[game-store] failed to save streak', err),
    );
  }, [streak, loading]);

  // Persist the profile whenever it changes. Guarded against null so a save
  // never clobbers an already-stored profile before the load resolves.
  useEffect(() => {
    if (loading || profile === null) return;
    AsyncStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile)).catch((err) =>
      console.warn('[game-store] failed to save profile', err),
    );
  }, [profile, loading]);

  // Persist the run history whenever it changes.
  useEffect(() => {
    if (loading || runHistory === null) return;
    AsyncStorage.setItem(RUN_HISTORY_STORAGE_KEY, JSON.stringify(runHistory)).catch((err) =>
      console.warn('[game-store] failed to save run history', err),
    );
  }, [runHistory, loading]);

  // Mirror the run onto the iOS home screen widget. A no-op everywhere else
  // (web, Android, Expo Go) — `@/widgets/sync` resolves to a stub off native
  // and guards on the platform within it, so `expo-widgets` is never loaded
  // where it doesn't exist. It pushes on `loading → false` and on app
  // background, deduped and debounced in between; see `src/widgets/sync.native.ts`.
  useWidgetSync(state, weekBudget, purchasedWeeks, loading);

  // Morning Standup injection (Task 15): the first time this local day sees
  // a live, uninterrupted run (a game exists, isn't over, and has no other
  // decision card already pending — never clobber a real one), credit the
  // streak and drop the day's Standup card straight into `pendingEvent`,
  // reusing the exact same DecisionModal/ANSWER_EVENT path as any drawn
  // card. Runs on every state change, but the date-key guard makes it a
  // true no-op the rest of the day.
  useEffect(() => {
    if (loading || !state || state.gameOver || state.pendingEvent) return;
    const today = dateKey(new Date());
    if (streak !== null && streak.lastPlayedDate === today) return;
    // Defer the injection to a later frame instead of dispatching in the same
    // commit that cleared `pendingEvent`. When the player answers a card that
    // was hydrated as pending, `pendingEvent` flips true→false → the
    // DecisionModal starts dismissing; injecting the Standup card synchronously
    // flips it false→true mid-dismiss, and iOS hangs the modal (present-while-
    // dismiss on the same <Modal> — see docs/bug-stuck-decision-modal.md). The
    // timeout lets the dismiss animation finish first. The effect re-runs (and
    // clears this timer) on every state change, so the captured `state` is
    // always current when the timer fires — no stale-closure SET_STATE.
    const timer = setTimeout(() => {
      const updatedStreak = streak === null ? initialStreak(new Date()) : updateStreak(streak, new Date());
      setStreak(updatedStreak);
      track(EVENTS.DAILY_STREAK_CREDITED, { streak_days: updatedStreak.streakDays });
      track(EVENTS.DAILY_STANDUP_SHOWN, {
        streak_days: updatedStreak.streakDays,
        tier: standupTierForStreak(updatedStreak.streakDays),
      });
      dispatch({ type: 'SET_STATE', state: { ...state, pendingEvent: standupCardForStreak(updatedStreak.streakDays) } });
    }, 400);
    return () => clearTimeout(timer);
  }, [loading, state, streak]);

  // Capture engine-driven transitions the store never dispatches directly.
  // The engine stays pure (no analytics under src/game/) — instead we diff the
  // serialized GameState against the previous render's and emit the deltas.
  const prevStateRef = useRef<GameState | null>(null);
  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = state;
    if (loading || !state) return;

    // Keep run context on every subsequent event (incl. UI-only ones) so any
    // capture can be broken down by where the player is in the run.
    posthog.register({ week: state.week, stage: state.stage, era: state.era }).catch(() => {});

    if (!prev) return; // first observed state (hydrate / new game) — nothing to diff

    // Don't diff across two different runs. Starting a new game replaces the
    // whole GameState in place (e.g. growth→garage), which would otherwise read
    // as a stage/era regression. A run is identified by its immutable seed.
    if (prev.createdWithSeed !== state.createdWithSeed || state.week < prev.week) return;

    // A week actually advanced (week only ever increases via TICK).
    if (state.week > prev.week) {
      weeksThisSessionRef.current += state.week - prev.week;
      // The TICK that emptied both pools stamps this; the person property is
      // `$set_once`, so only the install's very first wall sticks.
      const wallAt = wallJustHitAtRef.current;
      wallJustHitAtRef.current = null;
      track(EVENTS.WEEK_ADVANCED, {
        ...gameProps(state),
        ...(wallAt ? { hit_wall: true, $set_once: { first_wall_at: wallAt, first_wall_week: state.week } } : {}),
      });
      const milestones = milestonesCrossed(prev.week, state.week);
      if (milestones.length > 0) {
        const best = maxWeekReached(runHistory?.runs.map((run) => run.weeks) ?? [], state.week);
        for (const milestone of milestones) {
          track(EVENTS.RUN_MILESTONE, {
            ...gameProps(state),
            milestone,
            guided: state.unlockSchedule === 'guided-ui',
            $set: { max_week_reached: best },
          });
        }
      }
    }
    if (state.cliffhangerCardId && state.cliffhangerCardId !== prev.cliffhangerCardId) {
      track(EVENTS.CLIFFHANGER_PINNED, {
        card_id: state.cliffhangerCardId,
        week: state.week,
        ...arcPropsFor(state),
        beat: pinBeat(prev, state),
      });
    }
    if (prev.cliffhangerCardId && state.pendingEvent?.id === prev.cliffhangerCardId) {
      // The card belongs to the chapter it was pinned in, which is the week before it lands.
      track(EVENTS.CLIFFHANGER_LANDED, { card_id: prev.cliffhangerCardId, week: state.week, ...arcPropsFor(prev) });
    }
    const midpoint = arcMidpointEvent(prev, state);
    if (midpoint) track(EVENTS.ARC_MIDPOINT, midpoint.props);
    // Term sheets that arrived or lapsed this week. A raise or the run ending
    // clears the table, so only diff when neither happened — those offers
    // were withdrawn, not expired.
    if (state.week > prev.week && state.roundsRaised === prev.roundsRaised && !state.gameOver) {
      const prevOffers = prev.fundingOffers ?? [];
      const nextOffers = state.fundingOffers ?? [];
      const nextIds = new Set(nextOffers.map((o) => o.id));
      const prevIds = new Set(prevOffers.map((o) => o.id));
      for (const offer of nextOffers) {
        if (prevIds.has(offer.id)) continue;
        track(EVENTS.FUNDING_OFFER_RECEIVED, {
          round: offer.round,
          investor_id: offer.investorId,
          amount: Math.round(offer.amount),
          dilution: offer.dilution,
          is_bridge: offer.isBridge,
          week: state.week,
        });
      }
      for (const offer of prevOffers) {
        if (nextIds.has(offer.id)) continue;
        track(EVENTS.FUNDING_OFFER_EXPIRED, { round: offer.round, investor_id: offer.investorId, week: state.week });
      }
    }
    if (state.stage !== prev.stage) {
      track(EVENTS.STAGE_ADVANCED, { from: prev.stage, to: state.stage, week: state.week });
    }
    if (state.era !== prev.era) {
      track(EVENTS.ERA_CHANGED, { from: prev.era, to: state.era, week: state.week });
    }
    if (state.trend.phase !== prev.trend.phase || state.trend.id !== prev.trend.id) {
      track(EVENTS.TREND_PHASE_CHANGED, {
        trend_id: state.trend.id,
        phase: state.trend.phase,
        week: state.week,
      });
    }
    // The run just ended (null → reason). Fires exactly once per run,
    // including a second bankruptcy after a revive (which clears `gameOver`
    // in between, so this is a fresh null→reason transition).
    if (state.gameOver && !prev.gameOver) {
      const score = Math.round(state.finalScore ?? 0);
      track(EVENTS.GAME_OVER, {
        ...gameProps(state),
        reason: state.gameOver,
        final_score: score,
        $set: { last_game_over_reason: state.gameOver },
      });
      const historyBeforeRecording = runHistory ?? initialRunHistory();
      const newBest = isNewBest(historyBeforeRecording, score);
      setLastRunWasBest(newBest);
      if (newBest) {
        track(EVENTS.NEW_BEST_SCORE, { score, reason: state.gameOver, weeks: state.week });
      }
      // An acquisition exits *above* the live valuation (the acquirer's premium,
      // see `acquisitionOfferValuationFor`), so recording the live number would
      // contradict the score shown beside it on the history screen. Score is
      // equity × exit valuation, so invert it for the two exit outcomes; a
      // bankruptcy scores a flat 0 and has no exit price, so record what the
      // company was actually worth when it died.
      const exitValuation =
        state.gameOver !== 'bankruptcy' && state.founderEquity > 0
          ? Math.round(score / state.founderEquity)
          : Math.round(deriveWeeklyStats(state).valuation);
      setRunHistory(
        recordRun(historyBeforeRecording, {
          endedOnDateKey: dateKey(new Date()),
          reason: state.gameOver,
          weeks: state.week,
          score,
          seed: state.createdWithSeed,
          companyName: state.companyName,
          exitValuation,
          founderEquity: state.founderEquity,
          customers: Math.round(state.customers),
          employees:
            totalHeadcount(state.headcount) +
            Object.values(state.cLevels).filter((slot) => slot.hired).length,
          era: state.era,
          focus: state.focus,
        }),
      );
    }
  }, [state, loading, runHistory]);

  // Guided first weeks: record every quest the run has just met, so its unlocks
  // stick, and capture the quest/unlock analytics exactly once per run.
  useEffect(() => {
    if (loading || !state || state.gameOver) return;
    const questIds = newlyCompletedQuests(state);
    if (!questIds.length) return;
    for (const quest of questIds) track(EVENTS.QUEST_COMPLETED, { quest, week: state.week });
    for (const feature of featuresUnlockedBy(questIds)) track(EVENTS.FEATURE_UNLOCKED, { feature, week: state.week });
    // The ladder's last rung: arm the review ask for the next Week in Review
    // dismissal (game-chrome.tsx), never this tick's own frame.
    if (finishedMissions(questIds, FINAL_MISSION_ID)) {
      // Armed once the flag is written (or failed to be): either way the
      // in-memory arm holds for this launch.
      AsyncStorage.setItem(MISSIONS_REVIEW_PENDING_KEY, new Date().toISOString())
        .catch(() => {})
        .then(() => setMissionsReviewArmed(true));
    }
    dispatch({ type: 'RECORD_QUESTS', questIds });
  }, [state, loading]);

  // Chapters: start the arc the run just moved into (its baseline frozen now,
  // so goals never chase the player) and record missions met. Same shape as
  // the quest effect above; `syncArc` returns the same object when nothing
  // changed, so this settles after one dispatch.
  useEffect(() => {
    if (loading || !state || state.gameOver) return;
    const next = syncArc(state);
    if (next === state) return;
    for (const event of arcSyncEvents(state, next)) {
      track(event.name === 'arc_started' ? EVENTS.ARC_STARTED : EVENTS.ARC_MISSION_COMPLETED, event.props);
    }
    dispatch({ type: 'SYNC_ARC' });
  }, [state, loading]);

  const dispatchWithSnapshot = (action: GameAction) => {
    if (action.type === 'TICK') {
      // Mirrors tick()'s own frozen conditions so the delta baseline only
      // shifts when a tick will actually advance the week.
      if (!state || state.gameOver || state.pendingEvent) return;
      // Store-layer-only rate limit (PRD F12) — the engine never sees this.
      // Purchased weeks (IAP week-packs) top up the free budget rather than
      // replacing it: spend order is free-first via `spendWeekFromPools`.
      // Launch now routes straight into the run off `saveLoaded`, which lands a
      // frame or two ahead of the pools finishing their own reads. Ticking in
      // that window would advance the week without spending anything, so hold
      // the tap instead of handing out a free week.
      if (!devFreePlay && (weekBudget === null || purchasedWeeks === null)) return;
      const now = new Date();
      // A week may have landed since the last poll; a tap one second after it
      // shouldn't hit the wall. Only committed below, on a successful spend —
      // committing on the blocked path would replace the object the wall
      // latch is keyed to.
      const freshBudget = weekBudget ? refreshWeekBudget(weekBudget, now) : null;
      if (isWeekBudgetExhausted(freshBudget, purchasedWeeks, devFreePlay)) {
        // The player hit the wall — a key retention/monetization signal.
        const nextWeekAt = freshBudget ? nextWeekRegenAt(freshBudget) : null;
        track(EVENTS.WEEK_ADVANCE_BLOCKED, {
          ...gameProps(state),
          free_weeks_remaining: freshBudget?.weeksRemaining ?? 0,
          purchased_weeks_remaining: purchasedWeeks?.weeksRemaining ?? 0,
          refill_model: 'regen',
          next_week_at: nextWeekAt?.toISOString() ?? null,
          full_at: freshBudget ? (weekBankFullAt(freshBudget)?.toISOString() ?? null) : null,
          minutes_until_next_week: nextWeekAt ? Math.ceil((nextWeekAt.getTime() - now.getTime()) / 60_000) : null,
          local_date: dateKey(now),
        });
        return;
      }
      setPreviousState(state);
      let hitWall = false;
      if (!devFreePlay && freshBudget && purchasedWeeks) {
        if (weekBudget && freshBudget !== weekBudget && regenCreditedFromRef.current !== weekBudget) {
          regenCreditedFromRef.current = weekBudget;
          trackRegen(weekBudget, freshBudget, 'live');
        }
        const returningFromWall = freshBudget.wallHitAt != null;
        if (freshBudget.wallHitAt != null) {
          const viaAllNighter = allNighterWallRef.current === freshBudget.wallHitAt;
          allNighterWallRef.current = null;
          track(EVENTS.RETURNED_AFTER_WALL, {
            ...gameProps(state),
            minutes_since_wall: Math.round((now.getTime() - freshBudget.wallHitAt) / 60_000),
            free_weeks_available: freshBudget.weeksRemaining,
            purchased_weeks_available: purchasedWeeks.weeksRemaining,
            returned_via: viaAllNighter ? 'first_all_nighter' : freshBudget.weeksRemaining > 0 ? 'regen' : 'purchase',
            cliffhanger_card_id: state.cliffhangerCardId ?? null,
          });
        }
        const spent = spendWeekFromPools(freshBudget, purchasedWeeks, now);
        // Stamped by the spend that empties both pools rather than by the
        // blocked press: that press must leave the budget object alone.
        const wallHitAt = canSpendAnyWeek(spent.budget, spent.purchased) ? null : now.getTime();
        hitWall = wallHitAt !== null;
        if (hitWall) wallJustHitAtRef.current = now.toISOString();
        setWeekBudget({ ...spent.budget, wallHitAt });
        setPurchasedWeeks(spent.purchased);
        // The first wall offers the free all-nighter; getting past it
        // unclaimed retires the offer.
        setFirstAllNighter((prev) => (prev === null ? prev : advanceFirstAllNighter(prev, { returningFromWall, hitWall })));
      }
      dispatch(action);
      // The week that empties the pools pins next week's card, so the wall
      // can tease it — the cliffhanger. Raw `dispatch`, not a player action:
      // it batches into this commit and stays out of action analytics.
      //
      // Chapter beats pin too, wall or not: the capstone at week 10/20/30…
      // and the mid-chapter card at 15/25/… (`scheduledOnly`, so off the
      // wall nothing but a chapter beat is ever pinned). `state` is still
      // pre-tick here, hence `week + 1`.
      const landingWeek = state.week + 1;
      const chapterBeat = isCapstoneWeek(landingWeek) || isMidpointWeek(landingWeek);
      if (hitWall) dispatch({ type: 'PIN_CLIFFHANGER' });
      else if (chapterBeat) dispatch({ type: 'PIN_CLIFFHANGER', scheduledOnly: true });
      // `week_advanced` itself is emitted by the state-diff effect, with the
      // fresh post-tick numbers, once the reducer commits.
      return;
    }
    if (action.type === 'ROLL_CANDIDATES') {
      if (!state) return;
      // Same shape as the TICK gate above: a null budget means the read has
      // not landed yet, and spinning in that window would be a free roll.
      if (!devFreePlay && rollBudget === null) return;
      if (isRollBudgetExhausted(rollBudget, devFreePlay)) {
        // The second daily wall. Tracked like the first, and for the same
        // reason: it is where a session ends.
        track(EVENTS.ROLL_BLOCKED, { ...gameProps(state), role: action.role });
        return;
      }
      if (!devFreePlay && rollBudget) setRollBudget(spendRoll(rollBudget));
      // Reduced here rather than dispatched blind, so the event can carry the
      // tier the wheel actually landed on instead of guessing it from a diff.
      const next = reduce(state, action);
      track(EVENTS.CANDIDATES_ROLLED, {
        ...gameProps(state),
        role: action.role,
        tier: next.cLevels[action.role].offer?.tier ?? null,
      });
      dispatch({ type: 'SET_STATE', state: next });
      return;
    }
    // Every other game action carries its params + the pre-action run context.
    // (Outcomes like stage/era changes are emitted separately by the diff effect.)
    if (state) captureAction(action, state);
    if (action.type === 'ACCEPT_FUNDING_OFFER' && state) armFundingRoundReviewAsk(state);
    dispatch(action);
  };

  /**
   * The one place a reconciliation pass turns into credited weeks and revives.
   *
   * Every caller — the launch pass, a player-initiated restore, and the
   * post-paywall catch-up — differs only in *which* pass runs; the ledger read,
   * the two credits, and the tally are identical, so `pass` is the only
   * parameter. Keeping this single means "one crediting path, one ledger" is a
   * property of the code rather than a convention three call sites have to
   * remember.
   *
   * Ledgers are read through the synchronous mirrors, never React state: a
   * purchase that completed moments ago must already be visible, or this pass
   * re-reports weeks a concurrent one has just credited (see `purchasedWeeksRef`).
   */
  const applyReconciliation = async (
    pass: (
      grantedWeekTransactionIds: ReadonlySet<string>,
      grantedReviveTransactionIds: ReadonlySet<string>,
    ) => Promise<LaunchReconciliation>,
  ): Promise<{ weeks: number; revives: number }> => {
    const weeksPool = purchasedWeeksRef.current ?? initialPurchasedWeeksPool();
    const revives = revivePoolRef.current ?? initialRevivePool();
    const { newlyGrantedWeeks, newlyGrantedRevives } = await pass(
      new Set(weeksPool.grantedTransactionIds),
      new Set(revives.grantedTransactionIds),
    );
    if (newlyGrantedWeeks.length > 0) {
      applyPurchasedWeeks((prev) => creditTransactions(prev, newlyGrantedWeeks));
    }
    if (newlyGrantedRevives.length > 0) {
      applyRevivePool((prev) => creditReviveTransactions(prev, newlyGrantedRevives));
    }
    return {
      weeks: newlyGrantedWeeks.reduce((sum, tx) => sum + tx.weeks, 0),
      revives: newlyGrantedRevives.length,
    };
  };

  const value: GameContextValue = {
    state,
    previousState,
    loading,
    saveLoaded,
    dispatch: dispatchWithSnapshot,
    startNewGame: (companyName: string, focus?: FocusId, seed?: number, logo?: string) => {
      setPreviousState(null);
      setLastRunWasBest(false);
      // Only players who have never finished a run get the guided first weeks;
      // a veteran's next run starts with everything open, as it always has.
      const guided = (runHistory?.runs.length ?? 0) === 0;
      track(EVENTS.GAME_STARTED, {
        company_name: companyName,
        is_returning_ceo: profile?.ceoName != null,
        seed: seed ?? null,
        focus: focus ?? 'core',
        logo: logo ?? null,
        guided,
        $set: { company_name: companyName },
        $set_once: { first_game_at: new Date().toISOString() },
      });
      dispatch({ type: 'NEW_GAME', companyName, seed, focus, logo, guided });
    },
    clearSave: () => {
      setPreviousState(null);
      track(EVENTS.SAVE_CLEARED);
      dispatch({ type: 'HYDRATE', state: null });
    },
    resetAll: () => {
      setPreviousState(null);
      setLastRunWasBest(false);
      setProfileState(null);
      setStreak(null);
      setWeekBudget(initialWeekBudget(new Date()));
      setRollBudget(initialRollBudget(new Date()));
      setRunHistory(initialRunHistory());
      // Deliberately *not* reset: the purchased-weeks and revive pools. Both
      // are paid entitlements ("a durable entitlement, not a daily allowance",
      // see `week-budget.ts`), so wiping them here would destroy something the
      // player bought. It would also re-grant it: each pool carries the
      // `grantedTransactionIds` ledger that is the only thing stopping a
      // reconciliation pass from crediting a purchase twice, and this reset
      // leaves the RevenueCat identity untouched (nothing calls `logOut`) — so
      // clearing the ledger let the next launch pass re-credit the player's
      // entire purchase history for free.
      track(EVENTS.APP_RESET);
      // Also clears the session token (see the plan: "Reset app" signs out
      // locally; the server account and its balance survive — deletion is
      // the separate, explicit `deleteAccount` action). Fire-and-forget:
      // `signOutOfAccount` never rejects (see `session-store.ts`).
      signOutOfAccount().catch(() => {});
      accountStateRef.current = { status: 'signed-out' };
      setAccountState(accountStateRef.current);
      lastPushedPayloadRef.current = null;
      // New anonymous identity so a fresh setup isn't attributed to the old player.
      posthog.reset();
      registerAnalyticsRelease();
      // State→null lets the autosave effect remove the save key, and the fresh
      // week budget / run history are written by their own effects. Profile
      // and streak are guarded against null-persist, so their keys never
      // auto-clear — remove them here.
      dispatch({ type: 'HYDRATE', state: null });
      Promise.all([
        AsyncStorage.removeItem(PROFILE_STORAGE_KEY),
        AsyncStorage.removeItem(STREAK_STORAGE_KEY),
        AsyncStorage.removeItem(RUN_HISTORY_STORAGE_KEY),
      ]).catch(() => {});
    },
    weekBudget,
    rollBudget,
    purchasedWeeks,
    grantPurchasedWeeks: (amount: number) => {
      applyPurchasedWeeks((prev) => grantPurchasedWeeks(prev, amount));
    },
    creditPurchase: (weeksGranted: number, transactionId: string) => {
      applyPurchasedWeeks((prev) => creditTransaction(prev, transactionId, weeksGranted));
    },
    revivePool,
    grantReviveToken: () => applyRevivePool(grantReviveToken),
    creditRevivePurchase: (transactionId: string) =>
      applyRevivePool((prev) => creditReviveTransaction(prev, transactionId)),
    restorePurchases: async (): Promise<RestoreOutcome> => {
      // A restore is just another idempotent reconciliation — the same pass the
      // launch and post-paywall paths run, differing only in that the store can
      // report the round-trip itself as failed. Everything after that is shared.
      let failed = false;
      const { weeks, revives } = await applyReconciliation(async (weekIds, reviveIds) => {
        const result = await restorePurchasesFromStore(weekIds, reviveIds);
        if (result.status === 'error') {
          failed = true;
          return { newlyGrantedWeeks: [], newlyGrantedRevives: [] };
        }
        return result.reconciliation;
      });
      if (failed) return { status: 'error' };
      // While signed in, also run a server sync pass — this is what actually
      // recovers cross-device purchases, since consumables drop off the
      // StoreKit receipt once finished (the RC-based reconciliation above can
      // only ever recover a purchase *this install* never finished
      // crediting). Diffed against the pre-sync remaining counts so the
      // outcome tally covers both sources honestly.
      let serverWeeks = 0;
      let serverRevives = 0;
      if (accountStateRef.current.status === 'signed-in') {
        const weeksBefore = purchasedWeeksRef.current?.weeksRemaining ?? 0;
        const revivesBefore = revivePoolRef.current?.tokensRemaining ?? 0;
        const synced = await performSync({ firstLink: false, skipIfUnchanged: false });
        if (synced) {
          serverWeeks = Math.max(0, (purchasedWeeksRef.current?.weeksRemaining ?? 0) - weeksBefore);
          serverRevives = Math.max(0, (revivePoolRef.current?.tokensRemaining ?? 0) - revivesBefore);
        }
      }
      const totalWeeks = weeks + serverWeeks;
      const totalRevives = revives + serverRevives;
      // "Nothing to restore" is a success, not a failure — consumables usually
      // leave nothing to recover (see `revenuecat.ts`'s `restorePurchases`).
      if (totalWeeks === 0 && totalRevives === 0) return { status: 'nothing' };
      return { status: 'restored', weeks: totalWeeks, revives: totalRevives };
    },
    reconcileAfterPaywall: () => applyReconciliation(reconcileOnLaunch),
    account: accountState,
    signInWithApple: async (): Promise<'signed-in' | 'cancelled' | 'error'> => {
      track(EVENTS.ACCOUNT_SIGN_IN_STARTED);
      const result = await signInWithAppleRequest();
      if (result.status !== 'signed-in') {
        track(EVENTS.ACCOUNT_SIGN_IN_FAILED, { reason: result.status });
        return result.status;
      }
      // Marked signed-in *before* syncing: `performSync` gates on this, so
      // the immediate push/pull below (and the debounced auto-sync effect it
      // can trigger indirectly) are allowed to actually run.
      accountStateRef.current = { status: 'signed-in', appleUserId: result.appleUserId };
      setAccountState(accountStateRef.current);
      // `firstLink: true` — push this device's local state and pull the
      // authoritative balance in one round trip, so a device that's been
      // playing signed-out never loses balance to a server that hasn't heard
      // of its transactions yet.
      const synced = await performSync({ firstLink: true, skipIfUnchanged: false });
      if (!synced) {
        // The sync round-trip failed right after auth — fall back to the
        // bare `/api/auth/apple` response's entitlements so sign-in still
        // lands something reasonable. The debounced auto-sync effect (or the
        // next launch) retries the full push/pull once connectivity allows.
        mergeServerEntitlements(result.entitlements, { firstLink: true });
      }
      track(EVENTS.ACCOUNT_SIGN_IN_COMPLETED);
      return 'signed-in';
    },
    signOut: () => {
      // Fire-and-forget: `signOutOfAccount` never rejects (see `session-store.ts`).
      signOutOfAccount().catch(() => {});
      accountStateRef.current = { status: 'signed-out' };
      setAccountState(accountStateRef.current);
      lastPushedPayloadRef.current = null;
      track(EVENTS.ACCOUNT_SIGNED_OUT);
    },
    deleteAccount: async (): Promise<'ok' | 'error'> => {
      const result = await deleteAccountRequest();
      if (result.status !== 'ok') return 'error';
      await signOutOfAccount();
      accountStateRef.current = { status: 'signed-out' };
      setAccountState(accountStateRef.current);
      lastPushedPayloadRef.current = null;
      track(EVENTS.ACCOUNT_DELETED);
      return 'ok';
    },
    redeemRevive: (reason: string) => {
      if (!state) return;
      // Read the synchronous mirror, so a credit in this same handler (the
      // purchase path) is already visible. Only dispatch REVIVE when a token
      // is actually consumed — no free revives from a stale render or double-tap.
      const pool = revivePoolRef.current ?? initialRevivePool();
      if (!canRedeemRevive(pool)) return;
      applyRevivePool(consumeReviveToken);
      track(EVENTS.REVIVE_REDEEMED, { ...gameProps(state), reason });
      dispatch({ type: 'REVIVE', reason });
    },
    firstAllNighterOffered: canClaimFirstAllNighter(
      firstAllNighter,
      isWeekBudgetExhausted(weekBudget, purchasedWeeks, devFreePlay),
    ),
    claimFirstAllNighter: () => {
      if (firstAllNighterClaimingRef.current) return false;
      if (!state || !weekBudget) return false;
      if (!canClaimFirstAllNighter(firstAllNighter, isWeekBudgetExhausted(weekBudget, purchasedWeeks, devFreePlay))) {
        return false;
      }
      firstAllNighterClaimingRef.current = true;
      // Status first: the persist effect writes it in the same commit as the
      // weeks, and a terminal status can never be claimed again.
      setFirstAllNighter('claimed');
      allNighterWallRef.current = weekBudget.wallHitAt ?? null;
      setWeekBudget(creditFirstAllNighter(weekBudget));
      track(EVENTS.FIRST_ALL_NIGHTER_CLAIMED, {
        ...gameProps(state),
        weeks_granted: FIRST_ALL_NIGHTER_WEEKS,
        cliffhanger_card_id: state.cliffhangerCardId ?? null,
      });
      return true;
    },
    missionsReviewArmed,
    settleMissionsReview: () => {
      setMissionsReviewArmed(false);
      AsyncStorage.removeItem(MISSIONS_REVIEW_PENDING_KEY).catch(() => {});
    },
    devFreePlay,
    setDevFreePlay,
    devForceBankruptcy: () => {
      if (!state) return;
      // Uses the raw store dispatch (SET_STATE) to drop straight into the
      // bankruptcy end-state so the game-over bailout flow can be exercised
      // without grinding a run into the red for three weeks.
      dispatch({
        type: 'SET_STATE',
        state: { ...state, cash: -40_000, weeksInTheRed: 3, gameOver: 'bankruptcy', finalScore: 0 },
      });
    },
    streak,
    profile,
    setCeoName: (name: string) => {
      track(EVENTS.CEO_NAME_SET, { $set: { ceo_name: name } });
      // The only writer that can create a profile from nothing — the CEO name
      // is the field that makes one exist. Every other write edits in place.
      setProfileState((prev) => ({ ...prev, ceoName: name }));
    },
    markOnboardingSeen: () => {
      // A no-op without a profile, which can't happen from the intro: every
      // route to the final beat passes the `name` step, and that calls
      // `setCeoName`. Stamping a placeholder profile here instead would persist
      // an empty CEO name, so failing closed is the safer of the two.
      setProfileState((prev) => (prev ? { ...prev, onboardingVersion: ONBOARDING_VERSION } : prev));
    },
    replayOnboarding: () => {
      // Drop the stamp rather than zeroing it, so the profile shape stays the
      // same as a legacy (pre-versioning) one — both mean "hasn't seen it".
      setProfileState((prev) => {
        if (!prev) return prev;
        const { onboardingVersion: _dropped, ...rest } = prev;
        return rest;
      });
    },
    runHistory,
    lastRunWasBest,
  };

  return <GameContext.Provider value={value}>{children}</GameContext.Provider>;
}

export function useGame(): GameContextValue {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error('useGame must be used within a GameProvider');
  return ctx;
}
