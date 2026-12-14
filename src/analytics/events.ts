/**
 * The event catalog + capture helpers. `EVENTS` is the single source of truth
 * for every event name (snake_case), so dashboards and code never drift. Use
 * `track(EVENTS.x, props)` everywhere rather than string literals.
 */

import { deriveWeeklyStats } from '@/lib/derived-stats';
import type { GameState } from '@/game/types';

import { posthog } from './posthog';

export const EVENTS = {
  // Start menu / navigation
  NEW_GAME_TAPPED: 'new_game_tapped',
  CONTINUE_RUN_TAPPED: 'continue_run_tapped',
  TAB_VIEWED: 'tab_viewed',
  MENU_OPENED: 'menu_opened',
  HELP_VIEWED: 'help_viewed',
  HISTORY_VIEWED: 'history_viewed',
  /** The community leaderboard screen was opened from the drawer. */
  LEADERBOARD_VIEWED: 'leaderboard_viewed',
  /** A leaderboard status chip was tapped — `{ filter }` is all/running/exited/bankrupt. */
  LEADERBOARD_FILTERED: 'leaderboard_filtered',
  /** The join-the-leaderboard sheet opened — `{ source }` is week5/hq/settings/board. */
  LEADERBOARD_OPTIN_PROMPT_SHOWN: 'leaderboard_optin_prompt_shown',
  /** The player joined (signed in if needed, consented) — `{ source }`. */
  LEADERBOARD_OPTIN_ACCEPTED: 'leaderboard_optin_accepted',
  /** The join sheet closed without joining — `{ source, reason }` (dismissed/cancelled/error). */
  LEADERBOARD_OPTIN_DECLINED: 'leaderboard_optin_declined',
  /** The player turned publishing off; their runs are unpublished. */
  LEADERBOARD_OPTOUT: 'leaderboard_optout',
  /** A run snapshot reached the server — `{ outcome, week }`. Once per run, on first publish. */
  LEADERBOARD_RUN_PUBLISHED: 'leaderboard_run_published',
  /**
   * A run upload didn't land — `{ status, result, error, attempt }`. `status` is null when no
   * answer came back, and `error` says why (`network` = offline/unreachable, `timeout`). Sent once
   * per failure streak per run (again only if the kind of failure changes), not on every retry.
   */
  LEADERBOARD_PUBLISH_FAILED: 'leaderboard_publish_failed',
  /** A run upload landed after failing — `{ failed_attempts }`. Closes the streak `leaderboard_publish_failed` opened. */
  LEADERBOARD_PUBLISH_RECOVERED: 'leaderboard_publish_recovered',
  /** The HQ rank card was closed with its ✕ — `{ opted_in, rank }`. Hidden for the rest of that run. */
  LEADERBOARD_TEASER_DISMISSED: 'leaderboard_teaser_dismissed',
  /** The HQ rank card was tapped — `{ opted_in, rank }`. */
  LEADERBOARD_TEASER_TAPPED: 'leaderboard_teaser_tapped',
  SETTINGS_VIEWED: 'settings_viewed',

  // Onboarding / identity
  ONBOARDING_VIEWED: 'onboarding_viewed',
  ONBOARDING_COMPLETED: 'onboarding_completed',
  CEO_NAME_SET: 'ceo_name_set',
  /** The intro story sequence was shown (first-ever run only). */
  ONBOARDING_INTRO_STARTED: 'onboarding_intro_started',
  /** One intro step came into view — `{ step }` is the step id (hook/name/founder/reflect). */
  ONBOARDING_STEP_VIEWED: 'onboarding_step_viewed',
  /** The founder-type answer, which also sets the run's starting `focus`. */
  ONBOARDING_FOUNDER_TYPE: 'onboarding_founder_type',
  /** "Skip intro" tapped — `{ at_step }` records where. */
  ONBOARDING_SKIPPED: 'onboarding_skipped',
  /** The intro was replayed from Settings. */
  ONBOARDING_REPLAY_REQUESTED: 'onboarding_replay_requested',

  // Game lifecycle
  GAME_STARTED: 'game_started',
  WEEK_ADVANCED: 'week_advanced',
  /**
   * Next Week pressed with every week spent. Since the regen model (Sep 29
   * 2026) carries `refill_model: 'regen'`, `next_week_at`, `full_at` and
   * `minutes_until_next_week`; earlier builds sent a midnight `refill_at` and
   * `free_weeks_per_day`. Expect more of these per player than before — the
   * wall now reopens every 36 minutes instead of once a day.
   */
  WEEK_ADVANCE_BLOCKED: 'week_advance_blocked',
  /**
   * Free weeks regenerated while the app observed it — `{ weeks_gained,
   * weeks_remaining, reached_cap, source }`, where `source` is 'launch' (cold
   * start), 'resume' (back from background) or 'live' (ticked over while open).
   * Several weeks gained at once means the player was away; `reached_cap`
   * means they came back to a full bank.
   */
  WEEK_REGEN_CREDITED: 'week_regen_credited',
  /**
   * The first week advanced after hitting the wall — `{ minutes_since_wall,
   * free_weeks_available, purchased_weeks_available, returned_via }`.
   * `returned_via` is 'regen' when free weeks carried them past it, or
   * 'purchase' when only bought weeks did. The core metric for the regen
   * interval: how long players take to come back. `cliffhanger_card_id` is
   * the card the wall was teasing, or null, to compare returns with and
   * without one.
   */
  RETURNED_AFTER_WALL: 'returned_after_wall',
  /**
   * The app went to the background — the closest thing to a "quit" event. `{
   * ...gameProps (when a run exists), session_seconds, weeks_this_session,
   * at_wall, free_weeks_remaining, purchased_weeks_remaining, pending_event_id,
   * route, onboarding_done }`. A session starts at launch or at the last return
   * from the background. Read with `week_advance_blocked` to see who quits at
   * the wall versus mid-run.
   */
  SESSION_BACKGROUNDED: 'session_backgrounded',
  /**
   * A run reached week 1, 3, 5, 10 or 20 — `{ milestone, ...gameProps }`.
   * Funnel steps without counting `week_advanced`. Sets the person property
   * `max_week_reached` (best across every run, never regressing).
   */
  RUN_MILESTONE: 'run_milestone',
  /**
   * The install's first wall: the closing panel's free "+3 weeks" was taken —
   * `{ weeks_granted, ...gameProps, cliffhanger_card_id }`. Once per install.
   * The next `returned_after_wall` carries `returned_via: 'first_all_nighter'`.
   */
  FIRST_ALL_NIGHTER_CLAIMED: 'first_all_nighter_claimed',
  STAGE_ADVANCED: 'stage_advanced',
  ERA_CHANGED: 'era_changed',
  TREND_PHASE_CHANGED: 'trend_phase_changed',
  GAME_OVER: 'game_over',
  GAME_OVER_VIEWED: 'game_over_viewed',
  /** The run that just ended set a new personal-best score (score > 0, strictly greater than the prior best). */
  NEW_BEST_SCORE: 'new_best_score',
  /**
   * The share sheet was opened from the game-over screen. `outcome` is how it
   * closed (`shared` / `dismissed` / `failed`), so the dismissal rate is
   * visible rather than every tap counting as a share.
   */
  RUN_SHARED: 'run_shared',
  SAVE_CLEARED: 'save_cleared',
  APP_RESET: 'app_reset',

  // Core decisions
  HIRES_CHANGED: 'hires_changed',
  LAYOFF_CONFIRMED: 'layoff_confirmed',
  MORALE_LEVER_TOGGLED: 'morale_lever_toggled',
  CLEVEL_HIRED: 'clevel_hired',
  CLEVEL_FIRED: 'clevel_fired',
  CANDIDATES_VIEWED: 'candidates_viewed',
  /**
   * One spin of the hire roll. Carries `tier` (the band the wheel landed on)
   * alongside the usual `stage`, which together are the production version of
   * the odds table in the design doc — the only way to see whether the weights
   * survive contact with real runs.
   */
  CANDIDATES_ROLLED: 'candidates_rolled',
  /** A spin was refused because the daily roll budget was spent — the second daily wall, tracked like the first. */
  ROLL_BLOCKED: 'roll_blocked',
  /** A term sheet was taken. Carries `investor_id`, `amount`, `dilution`, `is_bridge` and `offers_on_table`. */
  FUNDING_ROUND_RAISED: 'funding_round_raised',
  /** A new investor offer landed on the table this week. */
  FUNDING_OFFER_RECEIVED: 'funding_offer_received',
  /** The player passed on an offer. */
  FUNDING_OFFER_DECLINED: 'funding_offer_declined',
  /** An offer ran out of time while the round was still open. */
  FUNDING_OFFER_EXPIRED: 'funding_offer_expired',
  RUN_ENDED_IPO: 'run_ended_ipo',
  FOCUS_CHANGED: 'focus_changed',
  FOCUS_PICKER_OPENED: 'focus_picker_opened',
  /** The company's emoji logo was changed on a live run. `logo` is null when cleared back to initials. Founding picks ride `game_started` instead — there's no run to attach them to yet. */
  COMPANY_LOGO_CHANGED: 'company_logo_changed',
  /** The logo picker was opened. `surface` is where from: `hq` (live run) or `founding` (onboarding). */
  COMPANY_LOGO_PICKER_OPENED: 'company_logo_picker_opened',
  BURN_BREAKDOWN_OPENED: 'burn_breakdown_opened',
  EVENT_DECISION_MADE: 'event_decision_made',

  // Retention / streak / notifications
  DAILY_STREAK_CREDITED: 'daily_streak_credited',
  DAILY_STANDUP_SHOWN: 'daily_standup_shown',
  /**
   * The OS permission dialog was spent — once per install, so `trigger`
   * records which moment spent it: `reminder_optin` (the player tapped "Remind
   * me at 9am" on the end-of-day panel), `first_session` (a yes on the
   * week-3 soft ask) or `second_launch` (the fallback).
   * Builds up to 1.0.4-19 also sent `daily_wall`, the unannounced ask at the
   * wall this replaced. Break `granted` down by `trigger` to compare them.
   */
  NOTIFICATION_PERMISSION_REQUESTED: 'notification_permission_requested',
  /**
   * The one-time first-session soft ask ("Your investors check in every
   * morning — want a heads-up?") was shown — `{ week }`. A yes is followed by
   * `notification_permission_requested` with `trigger: first_session`.
   */
  FIRST_SESSION_ASK_SHOWN: 'first_session_ask_shown',
  /**
   * How the first-session soft ask was answered — `{ accepted, week }`. Both
   * soft-ask events also carry `variant`: 'come_back_tomorrow' (the
   * `d1_hook_v1` install cohort: week 2, shows tomorrow's 9am notification)
   * or 'investors_check_in' (everyone else: week 3, the original copy).
   */
  FIRST_SESSION_ASK_ANSWERED: 'first_session_ask_answered',
  REENGAGEMENT_NOTIFICATION_SCHEDULED: 'reengagement_notification_scheduled',
  /**
   * Once per install, on the first launch that runs the cohort code — `{
   * install_cohort, reason }`. `install_cohort` is 'd1_hook_v1' for a brand-new
   * install (no sign of earlier play, or an OS install time under 24h old —
   * `reason` is 'fresh_install' / 'recent_install') or 'legacy' for one that
   * existed before it (`reason: 'legacy_footprint'`); it is also set once as a person property and registered as a super
   * property on every event. The D1 cohort's start event.
   */
  INSTALL_COHORT_ASSIGNED: 'install_cohort_assigned',
  /**
   * A day-1 reminder is pending and can be delivered (permission granted) —
   * `{ delay_seconds, hours_until, lands_next_calendar_day, agenda_kind,
   * days_since_install, hours_since_install }`. At most once per local day per
   * install (the re-engagement sequence reschedules on every backgrounding;
   * this counts installs, not reschedules). `d1_hook_v1` installs only;
   * `days_since_install` is 0 on the install day.
   */
  DAY1_REMINDER_SCHEDULED: 'day1_reminder_scheduled',
  /**
   * The day-1 reminder was tapped and the player came back through it — `{
   * days_since_install, hours_since_install, agenda_kind }`. Deduplicated per
   * delivered notification (iOS can hand back the same response on later
   * launches, which still double-counts `notification_opened`).
   * `d1_hook_v1` installs only.
   */
  DAY1_REMINDER_OPENED: 'day1_reminder_opened',
  /**
   * The app backgrounded at the wall, with notifications allowed — `{
   * delay_seconds, skipped }`. `delay_seconds` is when the "your sprint's
   * ready" nudge lands (the free bank is full); `skipped` is set instead when
   * it wasn't scheduled: 'quiet_hours', 'near_morning_nudge' or 'passed'.
   */
  WEEKS_BACK_NOTIFICATION_SCHEDULED: 'weeks_back_notification_scheduled',
  /**
   * A notification was tapped — `{ url, reminder_day, reminder_kind }`.
   * `reminder_kind` is 'weeks_back' for the bank-full nudge (its
   * `reminder_day` is null) and 'agenda' for the day 1/3/7 sequence.
   */
  NOTIFICATION_OPENED: 'notification_opened',
  /**
   * The end-of-day panel was shown — `{ agenda_kind, action_kind, source,
   * all_nighter_offer, price_shown }`: the tomorrow hook, and the 💡 tip if
   * any. `source` is 'auto' (the once-a-day open at the wall) or 'chip' (a
   * Next Week tap at the wall brought it back; before this, that tap opened the
   * paywall directly). `all_nighter_offer` is true on the install's first wall,
   * where the buy button is the free "+3 weeks" instead.
   */
  DAY_COMPLETE_SHOWN: 'day_complete_shown',
  /**
   * The week wall pinned next week's decision card — `{ card_id, week }`.
   * Not sent when the cooldown or an empty deck skipped the pin, so walls
   * without one are `week_advance_blocked` minus these. Since chapters, also
   * `{ arc_id, arc_index, beat }` where `beat` is 'capstone' (week 10/20/30…),
   * 'midpoint' (week 15/25…), or 'wall' (an ordinary cooldown pin). Both this
   * and `cliffhanger_landed` carry them.
   */
  CLIFFHANGER_PINNED: 'cliffhanger_pinned',
  /** The pinned card landed as a decision — `{ card_id, week }`. Join to `event_decision_made` by `card_id`. */
  CLIFFHANGER_LANDED: 'cliffhanger_landed',
  /**
   * "Find out now" on the wall's cliffhanger banner — opens the week-pack
   * paywall with trigger `cliffhanger`. `price_shown` is whether the button
   * quoted a live store price.
   */
  CLIFFHANGER_FIND_OUT_TAPPED: 'cliffhanger_find_out_tapped',
  /**
   * The out_of_weeks buy button on the closing panel was tapped (the one that
   * used to read "Pull an all-nighter") — `{ source, price_shown, weeks,
   * price_label, minutes_until_next_week, copy_variant }`. Sits between
   * `day_complete_shown` and `paywall_presentation_attempted` /
   * `paywall_shown` (trigger `out_of_weeks`) in the conversion funnel.
   * `copy_variant` is 'skip_the_wait_v1'.
   */
  OUT_OF_WEEKS_BUY_TAPPED: 'out_of_weeks_buy_tapped',
  /**
   * How the end-of-day panel was closed — `{ action }` is 'dismiss' |
   * 'buy_weeks' | 'remind_me' | 'action_tip' | 'first_all_nighter'.
   */
  DAY_COMPLETE_DISMISSED: 'day_complete_dismissed',
  /**
   * "Notify me when weeks are back" was tapped on the end-of-day panel — `{ agenda_kind }`.
   * The OS dialog follows as `notification_permission_requested` with
   * `trigger: reminder_optin`.
   */
  REMINDER_OPTIN_TAPPED: 'reminder_optin_tapped',
  /**
   * The 💡 "While you wait" tip was tapped — `{ kind, surface }`, where
   * `surface` is 'wall' (under the sprint countdown) or 'day_complete'.
   */
  ACTION_TIP_TAPPED: 'action_tip_tapped',

  // First-run hints / debug
  /** A contextual hint became visible (won its screen's single hint slot). */
  HINT_SHOWN: 'hint_shown',
  HINT_DISMISSED: 'hint_dismissed',
  DEBUG_MENU_OPENED: 'debug_menu_opened',
  HINTS_RESET: 'hints_reset',
  DEV_FREE_PLAY_TOGGLED: 'dev_free_play_toggled',

  // IAP week packs + revive
  /**
   * A buy surface was requested. A later `paywall_shown` confirms it actually
   * rendered. Every paywall event carries `trigger` and `source` ('chip' |
   * 'day_complete' | null — see `BuyWeeksSource`). Since the cliffhanger
   * offer shipped, the closing panel's "Find out now" sends trigger
   * `cliffhanger` (it was `out_of_weeks`); "Pull an all-nighter" still sends
   * `out_of_weeks`.
   */
  PAYWALL_PRESENTATION_ATTEMPTED: 'paywall_presentation_attempted',
  PAYWALL_SHOWN: 'paywall_shown',
  /** A rendered paywall closed without a purchase or restore. */
  PAYWALL_DISMISSED: 'paywall_dismissed',
  PURCHASE_STARTED: 'purchase_started',
  PURCHASE_CANCELLED: 'purchase_cancelled',
  /** A new charge completed. Restores use `purchase_restore_completed` instead. */
  PURCHASE_COMPLETED: 'purchase_completed',
  PURCHASE_FAILED: 'purchase_failed',
  /**
   * The hosted paywall was requested but never appeared, so the in-app sheet
   * took over — `{ trigger, reason }`. Explains attempts without a matching
   * RevenueCat `paywall_shown`.
   */
  PAYWALL_NOT_PRESENTED: 'paywall_not_presented',
  /**
   * A buy tap found an earlier hosted-paywall presentation that never reached
   * the screen (UIKit dropped it) and started over — `{ trigger, lost_trigger }`.
   * See `buy-weeks-flow.ts`.
   */
  PAYWALL_PRESENTATION_LOST: 'paywall_presentation_lost',
  /**
   * A buy tap was answered with "purchases aren't available right now" instead
   * of another doomed attempt — `{ trigger }`. See
   * `purchase-failure-gate.ts`.
   */
  PURCHASE_RETRY_SUPPRESSED: 'purchase_retry_suppressed',
  /** A revive token was consumed to un-end a bankrupt run (bought or dev-granted). */
  REVIVE_REDEEMED: 'revive_redeemed',
  /** "Restore purchases" was tapped — `{ source }` is which surface it was tapped from. */
  PURCHASE_RESTORE_STARTED: 'purchase_restore_started',
  /**
   * A restore finished — `{ source, outcome, weeks, revives }`. `outcome` is
   * `restored` or `nothing`; both are successes. A high `nothing` rate is
   * expected (consumables rarely leave anything to recover) and is not a
   * failure signal — watch `purchase_restore_failed` for that.
   */
  PURCHASE_RESTORE_COMPLETED: 'purchase_restore_completed',
  /** The store couldn't be reached for a restore — `{ source }`. */
  PURCHASE_RESTORE_FAILED: 'purchase_restore_failed',

  // Sign in with Apple / cross-device purchase recovery
  ACCOUNT_SIGN_IN_STARTED: 'account_sign_in_started',
  ACCOUNT_SIGN_IN_COMPLETED: 'account_sign_in_completed',
  /** Includes a cancelled sign-in — `{ reason }` is `cancelled` or `error`. */
  ACCOUNT_SIGN_IN_FAILED: 'account_sign_in_failed',
  ACCOUNT_SIGNED_OUT: 'account_signed_out',
  ACCOUNT_DELETED: 'account_deleted',
  /** A sync round trip landed a merged balance — `{ weeks, revives }` is the post-merge remaining count, not a delta. */
  ENTITLEMENTS_SYNCED: 'entitlements_synced',

  // Legal / support
  /** A privacy, terms, or support link was opened — `{ link, source }`. */
  LEGAL_LINK_OPENED: 'legal_link_opened',

  // App Store review
  /**
   * The native review sheet was requested — `{ trigger, ask_number }`. Whether it
   * actually *appeared* is unknowable: iOS returns no callback and throttles
   * silently, so this counts intent, not impressions. The only outcome signal is
   * the ratings count in App Store Connect; compare it against this event's volume
   * broken down by `trigger`.
   */
  REVIEW_PROMPT_REQUESTED: 'review_prompt_requested',
  /**
   * A trigger fired but the gate declined — `{ trigger, reason }`. Emitted at most
   * once per reason per launch (see `store-review.ts`), because with no OS callback
   * a silent gate is indistinguishable from a broken one, and `cap_reached` would
   * otherwise fire on every funding round for the rest of an install's life.
   */
  REVIEW_PROMPT_SUPPRESSED: 'review_prompt_suppressed',
  /** The Settings "Rate this game" row was tapped — opens the store listing, not the native sheet. */
  REVIEW_LINK_OPENED: 'review_link_opened',

  // Guided first weeks (unlock ladder)
  /** A guided run finished a quest — `{ quest, week }`. Once per quest per run. */
  QUEST_COMPLETED: 'quest_completed',
  /** A guided run unlocked a feature — `{ feature, week }`. Once per feature per run. */
  FEATURE_UNLOCKED: 'feature_unlocked',

  // Chapters (10-week arcs after the guided ladder)
  /**
   * A chapter's mission ladder started — `{ arc_id, arc_index, week, start_week,
   * capstone_week, substituted }`. `week` is when it actually started (an old
   * save or an early-finished guided ladder starts mid-chapter).
   */
  ARC_STARTED: 'arc_started',
  /** A chapter mission was met — `{ arc_id, arc_index, mission, week, substituted }`. Once per mission per chapter. */
  ARC_MISSION_COMPLETED: 'arc_mission_completed',
  /**
   * The chapter crossed its midpoint week (15, 25, …) — `{ arc_id, arc_index,
   * week, card_id }`. `card_id` is the mid-chapter card if one was pinned for
   * it, else null.
   */
  ARC_MIDPOINT: 'arc_midpoint',
  /** The recommended action was tapped — `{ action }`. Not sent since the guide tooltips replaced the button (5aef37b); kept for old data. */
  RECOMMENDED_ACTION_TAPPED: 'recommended_action_tapped',
  /** "Skip week" past a recommended hire — `{ action }`. Not sent since 5aef37b, like the above. */
  RECOMMENDED_ACTION_SKIPPED: 'recommended_action_skipped',
  /**
   * The guide's tooltip came on screen — `{ target, quest, mission_number,
   * dimmed, week }`. `target` is the control it points at ("tab:team",
   * "hire:devs", "next-week", "raise"). Once per target and mission per run
   * and launch, so a tooltip that comes back after a decision card isn't
   * counted twice.
   */
  GUIDE_STEP_SHOWN: 'guide_step_shown',
  /** The guide's tooltip was tapped away — `{ target, quest, week }`. It stays hidden until the guide moves on. */
  GUIDE_STEP_DISMISSED: 'guide_step_dismissed',
  /**
   * The guide moved on from a tooltip the player didn't tap away — `{
   * from_target, from_quest, to_target, to_quest, week }`, `to_*` null when
   * the guide went quiet. Usually means the player did what it said;
   * `guide_step_shown` minus this and `guide_step_dismissed` is ignored.
   * Not sent when a decision card or game over hides the tooltip.
   */
  GUIDE_STEP_ADVANCED: 'guide_step_advanced',
  /** HQ's missions card was tapped, opening the full ladder — `{ quest, mission_number, done_count, week }`. */
  MISSIONS_VIEWED: 'missions_viewed',
} as const;

export type EventName = (typeof EVENTS)[keyof typeof EVENTS];

export type Props = Record<string, unknown>;

/**
 * Thin, always-safe wrapper over `posthog.capture`. Never throws — analytics
 * must not be able to crash the game — so any capture error is swallowed.
 */
export function track(event: EventName, props?: Props): void {
  try {
    // Cast to capture()'s own JSON-property type: our bags may carry `undefined`
    // values (dropped at ingest), which the stricter JsonType disallows.
    posthog.capture(event, props as Parameters<typeof posthog.capture>[1]);
  } catch {
    // Analytics is best-effort; never let it break gameplay.
  }
}

/**
 * The standard run-context property bag attached to every game event, so any
 * event can be broken down by week / stage / era / cash without bespoke props
 * at each call site. Money figures are rounded to keep the property values tidy.
 */
export function gameProps(state: GameState): Props {
  const { burn, revenue, valuation, runway } = deriveWeeklyStats(state);
  return {
    week: state.week,
    cash: Math.round(state.cash),
    revenue: Math.round(revenue),
    burn: Math.round(burn),
    valuation: Math.round(valuation),
    runway: Number.isFinite(runway) ? Math.round(runway) : null,
    morale: Math.round(state.morale),
    market_share: Number((state.marketShare * 100).toFixed(2)),
    stage: state.stage,
    era: state.era,
    focus: state.focus,
    trend_id: state.trend.id,
    trend_phase: state.trend.phase,
    founder_equity: Number((state.founderEquity * 100).toFixed(1)),
    rounds_raised: state.roundsRaised,
    customers: Math.round(state.customers),
  };
}
