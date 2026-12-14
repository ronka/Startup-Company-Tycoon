/**
 * Test-only stand-in for `expo-application`, which needs native modules the
 * node test env lacks. `install-cohort.ts` only calls it at runtime (never in
 * the pure functions the tests cover), so a null install time is enough.
 */
export async function getInstallationTimeAsync(): Promise<Date | null> {
  return null;
}
