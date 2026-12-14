import { describe, expect, it } from 'vitest';

import {
  calendarDaysBetween,
  classifyInstallCohort,
  D1_HOOK_COHORT,
  LEGACY_FOOTPRINT_KEYS,
  parseInstallCohortRecord,
  RECENT_INSTALL_MS,
  timeSinceAssignment,
} from '../install-cohort';

const NOW = new Date(2026, 11, 14, 20, 0, 0).getTime();

describe('classifyInstallCohort', () => {
  it('puts a brand-new install (no record, no sign of play) in the day-1 flow', () => {
    expect(classifyInstallCohort(null, false, NOW)).toEqual({
      record: { cohort: D1_HOOK_COHORT, assignedAt: NOW },
      isFresh: true,
    });
  });

  it('keeps an existing install (any sign of earlier play) on the legacy flow', () => {
    expect(classifyInstallCohort(null, true, NOW)).toEqual({ record: { cohort: 'legacy', assignedAt: NOW }, isFresh: true });
  });

  it('never re-classifies: a stored record wins over whatever storage looks like now', () => {
    const stored = { cohort: D1_HOOK_COHORT, assignedAt: NOW - 86_400_000 } as const;
    // A day-1 player who has since played (and so has a save) stays in the day-1 flow.
    expect(classifyInstallCohort(stored, true, NOW)).toEqual({ record: stored, isFresh: false });
    const legacy = { cohort: 'legacy', assignedAt: NOW - 5 } as const;
    expect(classifyInstallCohort(legacy, false, NOW)).toEqual({ record: legacy, isFresh: false });
  });
});

describe('classifyInstallCohort with the OS install time', () => {
  it('rescues a new install whose first session ran the older embedded bundle (launch-1 race)', () => {
    const installedAt = NOW - 3 * 3_600_000;
    expect(classifyInstallCohort(null, true, NOW, installedAt)).toEqual({
      record: { cohort: D1_HOOK_COHORT, assignedAt: NOW, installedAt },
      isFresh: true,
    });
  });

  it('keeps a long-standing install legacy even though the OS install time is known', () => {
    const installedAt = NOW - RECENT_INSTALL_MS - 1;
    expect(classifyInstallCohort(null, true, NOW, installedAt).record.cohort).toBe('legacy');
    expect(classifyInstallCohort(null, true, NOW, null).record.cohort).toBe('legacy');
  });

  it('ignores an install time from the future (a skewed clock) rather than trusting it', () => {
    expect(classifyInstallCohort(null, true, NOW, NOW + 60_000).record.cohort).toBe('legacy');
  });

  it('measures D1 from the OS install time when it has one', () => {
    const record = { cohort: D1_HOOK_COHORT, assignedAt: NOW, installedAt: NOW - 22 * 3_600_000 } as const;
    expect(timeSinceAssignment(record, NOW)).toEqual({ hours: 22, days: 1 });
    expect(parseInstallCohortRecord(JSON.stringify(record))).toEqual(record);
  });
});

describe('LEGACY_FOOTPRINT_KEYS', () => {
  it('leaves out keys every first launch writes, so a new install cannot race itself into legacy', () => {
    expect(LEGACY_FOOTPRINT_KEYS).not.toContain('startup-tycoon/week-budget/v1');
    expect(LEGACY_FOOTPRINT_KEYS).not.toContain('startup-tycoon/notifications/has-launched-before');
  });

  it('includes the save and the profile, which every existing player has', () => {
    expect(LEGACY_FOOTPRINT_KEYS).toContain('startup-tycoon/save/v3');
    expect(LEGACY_FOOTPRINT_KEYS).toContain('startup-tycoon/profile/v1');
  });
});

describe('parseInstallCohortRecord', () => {
  it('round-trips a stored record', () => {
    const record = { cohort: D1_HOOK_COHORT, assignedAt: NOW };
    expect(parseInstallCohortRecord(JSON.stringify(record))).toEqual(record);
  });

  it('treats missing, corrupt or unknown records as missing', () => {
    expect(parseInstallCohortRecord(null)).toBeNull();
    expect(parseInstallCohortRecord('{not json')).toBeNull();
    expect(parseInstallCohortRecord(JSON.stringify({ cohort: 'something_else', assignedAt: NOW }))).toBeNull();
    expect(parseInstallCohortRecord(JSON.stringify({ cohort: 'legacy' }))).toBeNull();
  });
});

describe('calendarDaysBetween / timeSinceAssignment', () => {
  it('counts local calendar days, not 24h blocks', () => {
    const lateNight = new Date(2026, 11, 14, 23, 30);
    const nextMorning = new Date(2026, 11, 15, 9, 0);
    expect(calendarDaysBetween(lateNight, nextMorning)).toBe(1);
    expect(calendarDaysBetween(lateNight, new Date(2026, 11, 14, 23, 59))).toBe(0);
    expect(calendarDaysBetween(new Date(2026, 11, 31, 22, 0), new Date(2027, 0, 1, 1, 0))).toBe(1);
  });

  it('reports hours and days since the install', () => {
    const record = { cohort: D1_HOOK_COHORT, assignedAt: new Date(2026, 11, 14, 20, 0).getTime() } as const;
    expect(timeSinceAssignment(record, new Date(2026, 11, 15, 9, 0).getTime())).toEqual({ hours: 13, days: 1 });
    expect(timeSinceAssignment(record, record.assignedAt - 1000)).toEqual({ hours: 0, days: 0 });
  });
});
