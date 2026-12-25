// Claude Code's install and login from the app: brought to the hub's version only where its native installer put it,
// its own updater kept off, and a login over a terminal of its own that prints a URL and takes the code it shows.
import { expect, test } from "bun:test";
import { chmodSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autoupdaterOff, turnAutoupdaterOff, turnAutoupdaterOn } from "../../src/node/runner/install.ts";
import { tempHome } from "../helpers.ts";

test("Claude Code's own updater goes off in its user settings, every other setting kept, a linked file kept a link", () => {
  const home = tempHome();
  try {
    const real = join(home.dir, "dotfiles.json");
    writeFileSync(real, JSON.stringify({ model: "x", env: { FOO: "1" } }));
    chmodSync(real, 0o600);
    const settings = join(home.dir, "settings.json");
    symlinkSync(real, settings);
    expect(autoupdaterOff(settings)).toBe(false);
    expect(turnAutoupdaterOff(settings)).toBe(true);
    expect(turnAutoupdaterOff(settings)).toBe(false);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ model: "x", env: { FOO: "1", DISABLE_AUTOUPDATER: "1" } });
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(lstatSync(real).mode & 0o777).toBe(0o600);
    // An uninstall takes the line out again, once, and leaves another value of the person's.
    expect(turnAutoupdaterOn(settings)).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ model: "x", env: { FOO: "1" } });
    expect(turnAutoupdaterOn(settings)).toBe(false);
    writeFileSync(join(home.dir, "bad.json"), "{nope");
    expect(() => turnAutoupdaterOff(join(home.dir, "bad.json"))).toThrow("isn't valid JSON");
  } finally {
    home.done();
  }
});
