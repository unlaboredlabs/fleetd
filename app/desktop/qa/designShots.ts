// Design shots: the app on a fixture at a 14-inch Retina Mac's window (1512×956 at 2×; SHOT_SIZE another of the
// registry's sizes), one PNG per route, for a design report or a PR's description.
// `node qa/designShots.ts <fixture> <outDir> <name>=<route>[@<click label>] ...`. Needs QA_SCALE=2.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { launch, setView } from "./harness.ts";
import type { FixtureName, SizeName } from "./registry.ts";

const [fixture, out, ...shots] = process.argv.slice(2);
if (fixture === undefined || out === undefined) throw new Error("usage: designShots.ts <fixture> <outDir> name=route ...");
mkdirSync(out, { recursive: true });
const theme = (process.env.SHOT_THEME ?? "light") as "light" | "dark";
const run = await launch(fixture as FixtureName);
try {
  await run.settled();
  await setView(run.app, run.page, (process.env.SHOT_SIZE ?? "hero") as SizeName, theme);
  // The providers-redesign prototype's views (settings/aiModel.ts): "fresh" (nothing connected) or "member".
  if (process.env.SHOT_PROTO) await run.page.evaluate((v) => localStorage.setItem("fleetd.proto.ai", v), process.env.SHOT_PROTO);
  for (const shot of shots) {
    const at = shot.indexOf("=");
    const [name, rest] = [shot.slice(0, at), shot.slice(at + 1)];
    const [route, ...clicks] = rest.split("@");
    // "." stays where the shot before left off, to go on from there.
    if (route !== ".") {
      await run.page.evaluate((r) => (window.location.hash = r), route ?? "#/");
      await run.page.waitForTimeout(900);
    }
    for (const label of clicks) {
      const [kind, what] = label.includes(":") ? (label.split(":") as [string, string]) : ["text", label];
      if (kind === "wait") {
        await run.page.waitForTimeout(Number(what));
        continue;
      }
      const target =
        kind === "role"
          ? run.page.getByRole("button", { name: what }).first()
          : kind === "last"
            ? run.page.getByText(what, { exact: true }).last()
            : kind === "label"
              ? run.page.getByLabel(what).first()
              : run.page.getByText(what, { exact: true }).first();
      await target.click({ timeout: 5000 });
      await run.page.waitForTimeout(500);
    }
    // SHOT_SEE=<title>: the panel scrolls so that section's top is in view (a PR's Review section).
    if (process.env.SHOT_SEE) {
      await run.page
        .locator(`section[aria-label="${process.env.SHOT_SEE}"]`)
        .first()
        .evaluate((e) => e.scrollIntoView({ block: "start" }));
      await run.page.waitForTimeout(300);
    }
    if (process.env.SHOT_SCROLL) {
      await run.page.evaluate((y) => document.querySelectorAll("[class*=scroll]").forEach((e) => (e.scrollTop = Number(y))), process.env.SHOT_SCROLL);
      await run.page.waitForTimeout(300);
    }
    await run.page.screenshot({ path: path.join(out, `${name}.png`) });
    console.log("shot", name);
  }
  if (run.errors.length > 0) console.log("errors:", run.errors.slice(0, 5).join("\n"));
} finally {
  await run.close();
}
