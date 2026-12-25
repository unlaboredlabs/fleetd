// Pull requests in the real app, over the real protocol: from the panel's tab to one of them, its changes, what a person
// can do there, Escape one step at a time, and what stays while the workspace is away.
//
//   bun app/native/bench/pulls.ts pulls.json
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a bun app/native/qa/pulls.ts <out> pulls.json [light|dark] [width x height]
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";
import { replay } from "./replay.ts";

const [dir, fixture, theme = "light", size = "1400x900"] = process.argv.slice(2);
if (!dir || !fixture) throw new Error("pulls.ts <out> <fixture> [light|dark] [width x height]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const [width = 1400, height = 900] = size.split("x").map(Number);

let failed = 0;
const check = (what: string, ok: boolean, seen: unknown = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || seen === "" ? "" : `: ${String(seen)}`}`);
};
const until = async (done: () => boolean) => {
  for (let i = 0; i < 80 && !done(); i++) await Bun.sleep(100);
  return done();
};

const hub = replay(resolve(fixture));
const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-pulls-"));
const app = await open(home, theme, { width, height });
const snap = (step: string) => (console.log(`     ${step}`), app.snap(join(out, `pulls-${step}-${size}-${theme}.png`)));
const times = (tool: string) => hub.asked.filter((a) => a.tool === tool).length;
const said = (tool: string) => hub.asked.findLast((a) => a.tool === tool)?.input as Record<string, unknown> | undefined;
const page = (number: number) => `pull.acme/storefront#${String(number)}`;
try {
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(hub.url);
  await app.key("Tab");
  await app.type(hub.code);
  await app.key("Enter");
  await app.tap("row.devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
  // A narrow window starts without its panel.
  await Promise.any([app.at("panel.Shipping"), app.tap("panel.show")]);
  await app.tap("panel.Shipping");
  await app.at(page(232));
  await snap("list");

  await app.tap(page(232));
  await app.at("pull.changes");
  await app.see("Gift cards apply before tax");
  await snap("page");
  await app.tap("pull.changes");
  await app.at("diff.rows");
  check("its changes are read", await until(() => times("pr_diff") > 0));
  await snap("changes");

  const reads = () => times("pr_get") + times("pr_files") + times("pr_diff");
  const before = reads();
  await app.key("Escape");
  await app.at("pull.reviewers");
  await app.key("Escape");
  await app.at(page(232));
  check("Escape goes back a step at a time and reads nothing", reads() === before, reads() - before);

  await app.tap(page(232));
  await app.tap("pull.urgent");
  check("urgent reaches the workspace", await until(() => said("pr_priority")?.urgent === true), JSON.stringify(said("pr_priority")));

  hub.stop();
  await app.see("Offline", 20);
  await app.see("Gift cards apply before tax");
  await snap("offline");
  check("what was read stays while the workspace is away", true);
} catch (error) {
  await snap("stuck").catch(() => undefined);
  check("every step is reached", false, error);
} finally {
  await app.end();
}
process.exit(failed === 0 ? 0 : 1);
