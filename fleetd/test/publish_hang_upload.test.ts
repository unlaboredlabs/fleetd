import { expect, test } from "bun:test";
import { setup, ROOT, consistent, publish } from "./publish_hang_kit.ts";

setup();

test.concurrent("an upload GitHub never answers ends the publish after four tries, and nothing is listed that isn't there", async () => {
  const stuck = await publish("stuck", ["half 99 release upload edge */next-*-fleetd-linux-x64 "]);
  expect(stuck.status).toBe(1);
  expect(stuck.calls.filter((c) => /^ask release upload edge .*-fleetd-linux-x64 /.test(c))).toHaveLength(4);
  // Edge still has the file of the build before, whole.
  expect(stuck.releases.edge!["fleetd-linux-x64"]).toBe("the CLI of 0.9.11\n");
  // The build was listed before edge's own copy, and is whole; edge's lists stay the build before's.
  expect(consistent(stuck)).toMatchObject({ release: { build: "0.9.11" }, builds: ["0.9.12", "0.9.11"] });
});

test.concurrent("an upload GitHub stalls three times running is still published, by a fourth try that outlasts a stall", async () => {
  const stalled = await publish("stalled", ["half 3 release upload edge */next-*-fleetd-linux-x64 "]);
  expect([stalled.status, consistent(stalled).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  expect(stalled.releases.edge!["fleetd-linux-x64"]).toBe("the CLI of 0.9.12\n");
  // The limit of each try of a call that is always cut off, as net.sh asks `timeout` for it.
  const limits = async (call: string, env: Record<string, string> = {}) => {
    const script = `. "${ROOT}/.github/release/net.sh"; timeout() { echo "$3" >&3; return 124; }; ${call} 3>&1 2>/dev/null; echo "ended $?"`;
    const run = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdout: "pipe", stderr: "ignore" });
    return (await new Response(run.stdout).text()).trim().split("\n");
  };
  const upload = "gh release upload edge ./file --clobber";
  expect(await limits(upload)).toEqual(["30", "30", "30", "100", "ended 124"]);
  // A caller's shorter limit holds for every try, and no try goes past the time a publish has left.
  expect(await limits(upload, { NET_TRY: "20" })).toEqual(["20", "20", "20", "20", "ended 124"]);
  expect(Number((await limits(upload, { NET_BUDGET: "60" }))[3])).toBeLessThanOrEqual(60);
  expect(await limits("gh release download edge -p file")).toEqual(["45", "45", "45", "ended 124"]);
});
