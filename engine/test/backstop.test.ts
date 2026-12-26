// The serving process's last catch (src/backstop.ts), in a child process of its own: a rejection nobody handles
// and an async timer callback that throws are logged by kind and message, and the process stays up.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { testEnv } from "./env.ts";

const backstop = join(import.meta.dir, "../src/backstop.ts");
/** A detached promise that rejects with a Postgres-like error carrying row values in its detail, then a throwing async timer. */
const script = (keep: boolean) => `
import { keepUp } from ${JSON.stringify(backstop)};
${keep ? "keepUp();" : ""}
void (async () => {
  const error = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01", detail: "Key (name)=(row-value) already exists." });
  throw error;
})();
setTimeout(async () => { throw new TypeError("a timer broke"); }, 10);
setTimeout(() => { console.log("still up"); process.exit(0); }, 200);
`;

async function run(keep: boolean): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script(keep)], { env: testEnv(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

test("with it, the process stays up and logs each rejection's kind and message, never the error's detail", async () => {
  const { code, out, err } = await run(true);
  expect([code, out.trim()]).toEqual([0, "still up"]);
  expect(err.trim().split("\n")).toEqual(["unhandled rejection: 57P01: terminating connection due to administrator command", "unhandled rejection: TypeError: a timer broke"]);
  expect(err).not.toContain("row-value");
});
