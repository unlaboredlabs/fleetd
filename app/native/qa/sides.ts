// Pictures of a page of today's app, for one beside the same page of this one: the same fixture, size and scale.
//
//   (app/desktop) pnpm build:test; QA_SCALE=2 node ../native/qa/sides.ts <folder> months '#/factory' week 1240x2600 light [press…]
//
// Each `press` is a button or a menu's row to press first, by its name; `key:Control+K` is a key, `type:words` types them where
// the caret is, else in the page's last field, and `right:words` opens the menu of what says them.
import path from "node:path";
import { launch, setView } from "../../desktop/qa/harness.ts";
import { sizes } from "../../desktop/qa/registry.ts";

const [out, fixture, route, name, size, theme, ...presses] = process.argv.slice(2) as string[];
const [width, height] = size!.split("x").map(Number);
Object.assign(sizes, { sides: { width, height } });
const run = await launch(fixture as never);
try {
  await setView(run.app, run.page, "sides" as never, theme as never);
  await run.page.evaluate((to) => { location.hash = to; }, route!);
  await run.settled();
  for (const press of presses) {
    if (press.startsWith("type:")) {
      const writing = await run.page.evaluate(() => document.activeElement?.matches("input, textarea, [contenteditable]"));
      if (!writing) await run.page.getByRole("textbox").last().click();
      await run.page.keyboard.type(press.slice("type:".length));
      await run.settled();
      continue;
    }
    const [role, words] = press.includes(":") ? press.split(":") : ["button", press];
    if (role === "key") {
      await run.page.keyboard.press(words!);
      await run.settled();
      continue;
    }
    const at = role === "text" || role === "right" ? run.page.getByText(words!) : run.page.getByRole(role as "button", { name: words! });
    await at.first().click({ timeout: 5000, button: role === "right" ? "right" : "left" });
    await run.settled();
  }
  await run.page.mouse.move(2, 2);
  await run.settled();
  const file = path.join(out!, `${name!}-${theme!}-today.png`);
  await run.page.screenshot({ path: file, scale: "device" });
  console.log(file, run.errors.length ? run.errors : "");
} finally {
  await run.close();
}
