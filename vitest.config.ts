import path from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Mirrors tsconfig's `@/*` -> `./src/*` mapping, so pure modules under
    // src/state can import `@/lib/...` and `@/game/...` like the app does.
    alias: {
      '@': path.resolve(__dirname, './src'),
      // The store transitively imports the analytics client; the real
      // posthog-react-native package needs React Native infra the node test
      // env lacks. Swap in a no-op stub for tests.
      'posthog-react-native': path.resolve(__dirname, './src/analytics/__tests__/posthog-stub.ts'),
      // Reading the OTA update ID is native-only; tests only need its null
      // development fallback while exercising modules that import analytics.
      'expo-updates': path.resolve(__dirname, './src/analytics/__tests__/expo-updates-stub.ts'),
      // The install-cohort gate reads the OS install time; native-only too.
      'expo-application': path.resolve(__dirname, './src/state/__tests__/expo-application-stub.ts'),
      // The store's foreground listener (week regen) is the only `react-native`
      // import the tested modules reach; the real package is Flow and won't parse.
      'react-native': path.resolve(__dirname, './src/state/__tests__/react-native-stub.ts'),
    },
  },
  test: {
    // Engine tests are pure TypeScript — no React Native test infra needed.
    // src/state's non-React logic modules (e.g. week-budget.ts), src/lib's pure
    // helpers, and src/purchases' client interface get the same treatment.
    include: [
      'src/game/**/*.test.ts',
      'src/state/**/*.test.ts',
      'src/lib/**/*.test.ts',
      'src/purchases/**/*.test.ts',
      // src/widgets/snapshot.ts is pure too — the native `expo-widgets` calls
      // are quarantined in src/widgets/sync.ts, which has no tests here.
      'src/widgets/**/*.test.ts',
      // The office scene's engine and tier selection are pure TypeScript too.
      'src/office/**/*.test.ts',
    ],
    environment: 'node',
  },
});
