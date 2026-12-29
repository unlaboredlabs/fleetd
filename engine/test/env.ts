// Bun can pass the original shell environment to a child even after a delete from process.env.
// Give each child an explicit environment. Only test runners need the database and test controls.
export function testEnv(scope: "child" | "runner" = "child"): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const names = ["TMPDIR"];
  if (scope === "runner") names.push(
    "HOME", "XDG_CACHE_HOME", "CI", "BUN_TEST_WORKER_ID", "TEST_DATABASE_URL", "TEST_PGBOUNCER", "TEST_POOLERS",
    "ENGINE_TEAMS",
    "TEST_LIMITED_BOT", // test/harness.ts `EXTRA_LIMITED_BOT`
  );
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
