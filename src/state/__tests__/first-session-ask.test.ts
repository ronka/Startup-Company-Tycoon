import { describe, expect, it } from 'vitest';

import {
  D1_HOOK_ASK_WEEK,
  FIRST_SESSION_ASK_WEEK,
  firstSessionAskDue,
  firstSessionAskVariantFor,
  firstSessionAskWeekFor,
  type FirstSessionAskInput,
} from '../first-session-ask';

const due: FirstSessionAskInput = {
  week: FIRST_SESSION_ASK_WEEK,
  recapSettled: true,
  permissionUnspent: true,
  softAskShown: false,
  isWeb: false,
  otherSurfaceBusy: false,
  atWall: false,
};

describe('firstSessionAskDue', () => {
  it('is due at the ask week once the recap has settled and nothing else is up', () => {
    expect(firstSessionAskDue(due)).toBe(true);
  });

  it('waits until the ask week', () => {
    expect(firstSessionAskDue({ ...due, week: FIRST_SESSION_ASK_WEEK - 1 })).toBe(false);
  });

  it('stays due on later weeks if the ask week passed without a chance to ask', () => {
    expect(firstSessionAskDue({ ...due, week: FIRST_SESSION_ASK_WEEK + 4 })).toBe(true);
  });

  it('never asks once the OS permission shot is spent', () => {
    expect(firstSessionAskDue({ ...due, permissionUnspent: false })).toBe(false);
  });

  it('is one-time: never asks again after the soft ask was shown', () => {
    expect(firstSessionAskDue({ ...due, softAskShown: true })).toBe(false);
  });

  it('treats unresolved reads as "not yet", not as a yes', () => {
    expect(firstSessionAskDue({ ...due, permissionUnspent: null })).toBe(false);
    expect(firstSessionAskDue({ ...due, softAskShown: null })).toBe(false);
  });

  it('waits on the recap, other surfaces (incl. the week-5 leaderboard ask), and the wall', () => {
    expect(firstSessionAskDue({ ...due, recapSettled: false })).toBe(false);
    expect(firstSessionAskDue({ ...due, otherSurfaceBusy: true })).toBe(false);
    expect(firstSessionAskDue({ ...due, atWall: true })).toBe(false);
  });

  it('never asks on web', () => {
    expect(firstSessionAskDue({ ...due, isWeb: true })).toBe(false);
  });
});

describe('first-session ask by install cohort', () => {
  it('asks new installs (d1_hook_v1) a week earlier, with the come-back-tomorrow variant', () => {
    expect(firstSessionAskVariantFor('d1_hook_v1')).toBe('come_back_tomorrow');
    expect(firstSessionAskWeekFor('come_back_tomorrow')).toBe(D1_HOOK_ASK_WEEK);
    expect(D1_HOOK_ASK_WEEK).toBeLessThan(FIRST_SESSION_ASK_WEEK);
    expect(firstSessionAskDue({ ...due, week: D1_HOOK_ASK_WEEK, cohort: 'd1_hook_v1' })).toBe(true);
    expect(firstSessionAskDue({ ...due, week: D1_HOOK_ASK_WEEK - 1, cohort: 'd1_hook_v1' })).toBe(false);
  });

  it('leaves existing installs exactly as before: week 3, original copy', () => {
    expect(firstSessionAskVariantFor('legacy')).toBe('investors_check_in');
    expect(firstSessionAskDue({ ...due, week: D1_HOOK_ASK_WEEK, cohort: 'legacy' })).toBe(false);
    expect(firstSessionAskDue({ ...due, week: FIRST_SESSION_ASK_WEEK, cohort: 'legacy' })).toBe(true);
  });

  it('waits while the cohort read is in flight rather than guessing', () => {
    expect(firstSessionAskDue({ ...due, week: FIRST_SESSION_ASK_WEEK + 2, cohort: null })).toBe(false);
  });

  it('keeps every other gate for the new cohort too', () => {
    const d1 = { ...due, week: D1_HOOK_ASK_WEEK, cohort: 'd1_hook_v1' };
    expect(firstSessionAskDue({ ...d1, isWeb: true })).toBe(false);
    expect(firstSessionAskDue({ ...d1, atWall: true })).toBe(false);
    expect(firstSessionAskDue({ ...d1, softAskShown: true })).toBe(false);
    expect(firstSessionAskDue({ ...d1, permissionUnspent: false })).toBe(false);
  });
});
