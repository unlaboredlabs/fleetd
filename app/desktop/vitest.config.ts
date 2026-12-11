import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "qa/**/*.test.ts", "fixtures/**/*.test.ts", "perf/**/*.test.ts"],
    // One locale for every run, whatever the machine's: the app says times in the person's own locale
    // (shared/clock.ts), and a test's expected "16:02" must not turn into "4:02 PM" on another box.
    env: { LC_ALL: "en_GB.UTF-8" },
    // A DOM test's dialogs, menus and toasts loaded before it runs, as the app's are before anyone opens one.
    setupFiles: ["src/renderer/ui/testSetup.ts"],
  },
});
