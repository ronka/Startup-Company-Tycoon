/**
 * Which first-session flow this install gets: the day-1 retention flow
 * (`d1_hook_v1`) for installs whose first launch runs this code, `legacy` for
 * every install that already existed. Existing players must see no change, so
 * the split is decided once, on the first launch with this code, and persisted
 * under its own key — never on `GameState`, which has no version gate.
 *
 * The pure half (`classifyInstallCohort`, `parseInstallCohortRecord`) is what
 * the tests cover; the AsyncStorage read/write and the PostHog super property
 * sit below it.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

import { EVENTS, track } from '@/analytics/events';
import { posthog } from '@/analytics/posthog';

/** Persisted assignment. Written once; never rewritten, never cleared by "Reset app". */
export const INSTALL_COHORT_STORAGE_KEY = 'startup-tycoon/install/cohort-v1';

/** The new first-session flow. Bump the suffix if the flow changes enough to need its own cohort. */
export const D1_HOOK_COHORT = 'd1_hook_v1';
export type InstallCohort = typeof D1_HOOK_COHORT | 'legacy';

/**
 * Keys that only exist once somebody has actually played on this install: a
 * save, a profile (onboarding done), a finished run, a closing panel, a spent
 * permission shot or a soft ask. Keys written on every first launch
 * (`week-budget/v1`, `notifications/has-launched-before`) are deliberately
 * left out — they would race the read and mark a brand-new install as legacy.
 */
export const LEGACY_FOOTPRINT_KEYS = [
  'startup-tycoon/save/v3',
  'startup-tycoon/profile/v1',
  'startup-tycoon/run-history/v1',
  'startup-tycoon/day-complete/last-shown',
  'startup-tycoon/notifications/permission-requested',
  'startup-tycoon/notifications/first-session-soft-ask',
] as const;

export interface InstallCohortRecord {
  cohort: InstallCohort;
  /** Epoch ms of the first launch that ran this code — the install time, for the new cohort. */
  assignedAt: number;
}

/** The stored record, or null when it's missing or unreadable. */
export function parseInstallCohortRecord(raw: string | null): InstallCohortRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<InstallCohortRecord>;
    if ((parsed.cohort === D1_HOOK_COHORT || parsed.cohort === 'legacy') && typeof parsed.assignedAt === 'number') {
      return { cohort: parsed.cohort, assignedAt: parsed.assignedAt };
    }
  } catch {
    // Fall through: an unreadable record is treated as missing.
  }
  return null;
}

/**
 * The cohort for this install. A stored record always wins, so the answer
 * never changes across launches. Without one, any sign of earlier play means
 * an existing install (`legacy`); none means a new install.
 *
 * `isFresh` is true only on the launch that made the assignment — that launch
 * persists the record and sends `install_cohort_assigned`.
 */
export function classifyInstallCohort(
  stored: InstallCohortRecord | null,
  hasLegacyFootprint: boolean,
  now: number,
): { record: InstallCohortRecord; isFresh: boolean } {
  if (stored) return { record: stored, isFresh: false };
  return { record: { cohort: hasLegacyFootprint ? 'legacy' : D1_HOOK_COHORT, assignedAt: now }, isFresh: true };
}

/** Whole local-clock hours / days between the assignment and `now` — for the D1 events. */
export function timeSinceAssignment(record: InstallCohortRecord, now: number): { hours: number; days: number } {
  const ms = Math.max(0, now - record.assignedAt);
  return { hours: Math.floor(ms / 3_600_000), days: calendarDaysBetween(new Date(record.assignedAt), new Date(now)) };
}

/** Local calendar days from `a` to `b` (0 = same day, 1 = the next day). DST-safe: compares local midnights. */
export function calendarDaysBetween(a: Date, b: Date): number {
  const midnightA = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const midnightB = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((midnightB - midnightA) / 86_400_000);
}

// ---------------------------------------------------------------------------
// Impure: storage, analytics, and the React hook.

let resolution: Promise<InstallCohortRecord | null> | null = null;
let resolved: InstallCohortRecord | null = null;

/**
 * Reads (or makes) the assignment. Idempotent — the first call does the work.
 * Called at module load of the root layout so its read is queued before any
 * store write on a brand-new install. Resolves to null if storage fails, which
 * every caller reads as "not the new flow".
 */
export function resolveInstallCohort(): Promise<InstallCohortRecord | null> {
  // Web server rendering (`web.output: "server"`) has no storage; the client resolves it.
  if (Platform.OS === 'web' && typeof window === 'undefined') return Promise.resolve(null);
  if (resolution) return resolution;
  resolution = (async () => {
    try {
      const pairs = await AsyncStorage.multiGet([INSTALL_COHORT_STORAGE_KEY, ...LEGACY_FOOTPRINT_KEYS]);
      const stored = parseInstallCohortRecord(pairs[0]?.[1] ?? null);
      const hasFootprint = pairs.slice(1).some(([, value]) => value !== null);
      const { record, isFresh } = classifyInstallCohort(stored, hasFootprint, Date.now());
      if (isFresh) {
        await AsyncStorage.setItem(INSTALL_COHORT_STORAGE_KEY, JSON.stringify(record));
        track(EVENTS.INSTALL_COHORT_ASSIGNED, {
          install_cohort: record.cohort,
          reason: record.cohort === 'legacy' ? 'legacy_footprint' : 'fresh_install',
          $set_once: { install_cohort: record.cohort },
        });
      }
      resolved = record;
      registerInstallCohort();
      return record;
    } catch (err) {
      console.warn('[install-cohort] could not resolve the install cohort', err);
      return null;
    }
  })();
  return resolution;
}

/** The assignment if it has already resolved, else null. */
export function installCohortNow(): InstallCohortRecord | null {
  return resolved;
}

/**
 * Tags every event with `install_cohort`, so D1 can be split by flow on any
 * event. Called again after `posthog.reset()` (which clears super properties).
 */
export function registerInstallCohort(): void {
  if (!resolved) return;
  posthog.register({ install_cohort: resolved.cohort }).catch(() => {});
}

/** The cohort for components: null while the read is in flight (or failed). */
export function useInstallCohort(): InstallCohort | null {
  const [cohort, setCohort] = useState<InstallCohort | null>(resolved?.cohort ?? null);
  useEffect(() => {
    let cancelled = false;
    resolveInstallCohort()
      .then((record) => {
        if (!cancelled) setCohort(record?.cohort ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return cohort;
}
