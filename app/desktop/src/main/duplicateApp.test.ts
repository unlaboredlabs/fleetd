import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundleOf, compareVersions, otherPlace, plistVersion, runsFrom, tidyDuplicate, verdict, type TidyDeps } from "./duplicateApp";

const HOME = "/Users/ada";
const SYS = "/Applications/fleetd.app";
const USER = "/Users/ada/Applications/fleetd.app";
const plist = (version: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>fleetd</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${version}</string>\n</dict>\n</plist>\n`;

/** A Mac running fleetd `version` from `exe`, with the other copy's Info.plist `other` and `ps` saying what runs. */
const mac = (over: Partial<TidyDeps> & { other?: string | null; failTrash?: boolean }) => {
  const trashed: string[] = [];
  const logged: string[] = [];
  const deps: TidyDeps = {
    exe: `${SYS}/Contents/MacOS/fleetd`,
    version: "0.9.109",
    home: HOME,
    readPlist: () => over.other ?? null,
    ps: () => Promise.resolve(`/sbin/launchd\n${SYS}/Contents/MacOS/fleetd\n${SYS}/Contents/Frameworks/fleetd Helper (Renderer).app/Contents/MacOS/fleetd Helper (Renderer)\n`),
    trash: (path) => (over.failTrash ? Promise.reject(new Error("no access")) : Promise.resolve(void trashed.push(path))),
    log: (what) => void logged.push(what),
    ...over,
  };
  return { deps, trashed, logged };
};

describe("where the other copy would be", () => {
  it("is the other Applications folder's fleetd.app, and nowhere for a copy run from anywhere else", () => {
    expect(bundleOf(`${SYS}/Contents/MacOS/fleetd`)).toBe(SYS);
    expect(otherPlace(SYS, HOME)).toBe(USER);
    expect(otherPlace(USER, HOME)).toBe(SYS);
    for (const elsewhere of ["/Volumes/fleetd/fleetd.app", "/Users/ada/Downloads/fleetd.app", "/private/var/folders/x/AppTranslocation/1/d/fleetd.app"])
      expect(otherPlace(elsewhere, HOME)).toBeNull();
  });
});

describe("versions", () => {
  it("compares major, minor and patch, past any pre-release tag, and reads electron-builder's Info.plist", () => {
    expect(compareVersions("0.9.100", "0.9.109")).toBeLessThan(0);
    expect(compareVersions("0.10.0", "0.9.109")).toBeGreaterThan(0);
    expect(compareVersions("0.9.109", "0.9.109-edge.4")).toBe(0);
    expect(compareVersions("dev", "0.9.109")).toBeNull();
    expect(plistVersion(plist("0.9.104"))).toBe("0.9.104");
    expect(plistVersion("<plist><dict></dict></plist>")).toBeNull();
  });
});

describe("what happens to the other copy", () => {
  const base = { mine: "0.9.109", other: "0.9.100", running: false, otherInSystem: false };
  it("an older one that isn't running goes to the Trash", () => {
    expect(verdict(base).kind).toBe("trash");
    expect(verdict({ ...base, otherInSystem: true }).kind).toBe("trash");
  });
  it("never a running one, one whose version can't be read, or a newer one", () => {
    expect(verdict({ ...base, running: true }).kind).toBe("keep");
    expect(verdict({ ...base, other: null }).kind).toBe("keep");
    expect(verdict({ ...base, other: "?" }).kind).toBe("keep");
    expect(verdict({ ...base, other: "0.9.110" }).kind).toBe("newer");
    expect(verdict({ ...base, other: "0.9.110", running: true }).kind).toBe("keep");
  });
  it("at the same version the copy in /Applications stays", () => {
    expect(verdict({ ...base, other: "0.9.109", otherInSystem: false }).kind).toBe("trash");
    expect(verdict({ ...base, other: "0.9.109", otherInSystem: true }).kind).toBe("keep");
  });
  it("counts a copy running when any process's executable is inside it, the helpers too", () => {
    const ps = `/sbin/launchd\n${USER}/Contents/Frameworks/fleetd Helper.app/Contents/MacOS/fleetd Helper\n`;
    expect(runsFrom(ps, USER)).toBe(true);
    expect(runsFrom(ps, SYS)).toBe(false);
    expect(runsFrom(`${SYS}.old/Contents/MacOS/fleetd\n`, SYS)).toBe(false);
  });
});

describe("tidyDuplicate", () => {
  it("trashes the person's older ~/Applications copy from the .dmg's /Applications one, and says so in one line", async () => {
    const m = mac({ other: plist("0.9.100") });
    const line = await tidyDuplicate(m.deps);
    expect(m.trashed).toEqual([USER]);
    expect(line).toBe("Moved the older fleetd (0.9.100) in ~/Applications to the Trash. This one in /Applications is the one to use.");
    expect(line?.includes("\n")).toBe(false);
  });
  it("from the older copy, trashes nothing and says which one to open", async () => {
    const m = mac({ exe: `${USER}/Contents/MacOS/fleetd`, version: "0.9.100", other: plist("0.9.109"), ps: () => Promise.resolve(`${USER}/Contents/MacOS/fleetd\n`) });
    expect(await tidyDuplicate(m.deps)).toBe("A newer fleetd (0.9.109) is in /Applications: quit this one and open that one.");
    expect(m.trashed).toEqual([]);
  });
  it("leaves a running copy, and one it can't see running when ps fails", async () => {
    const running = mac({ exe: `${USER}/Contents/MacOS/fleetd`, other: plist("0.9.100") });
    expect(await tidyDuplicate(running.deps)).toBeNull();
    const blind = mac({ other: plist("0.9.100"), ps: () => Promise.reject(new Error("no ps")) });
    expect(await tidyDuplicate(blind.deps)).toBeNull();
    expect([...running.trashed, ...blind.trashed]).toEqual([]);
  });
  it("says nothing with no other copy, from outside the Applications folders, or when the Trash refuses", async () => {
    expect(await tidyDuplicate(mac({ other: null }).deps)).toBeNull();
    const dmg = mac({ exe: "/Volumes/fleetd/fleetd.app/Contents/MacOS/fleetd", other: plist("0.9.100") });
    expect(await tidyDuplicate(dmg.deps)).toBeNull();
    expect(dmg.trashed).toEqual([]);
    const refused = mac({ other: plist("0.9.100"), failTrash: true });
    expect(await tidyDuplicate(refused.deps)).toBeNull();
    expect(refused.logged).toEqual(["Couldn't move the other fleetd in ~/Applications to the Trash"]);
  });
  it("touches nothing but the other app bundle", async () => {
    const m = mac({ other: plist("0.9.1") });
    await tidyDuplicate(m.deps);
    expect(m.trashed.every((p) => p.endsWith("/Applications/fleetd.app"))).toBe(true);
    const source = readFileSync(join(import.meta.dirname, "duplicateApp.ts"), "utf8");
    for (const banned of ["rmSync", "unlink", "rename", "fs/promises"]) expect(source.includes(banned), banned).toBe(false);
  });
});

it("runs once the first window shows, on a Mac release build only", () => {
  const main = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
  expect(main).toContain('if (mac && RELEASE_BUILD && process.env["FLEETD_FIXTURE"] === undefined) void tidyDuplicateApp(win);');
  expect(main.indexOf("void tidyDuplicateApp(win)")).toBeGreaterThan(main.indexOf("win.show();", main.indexOf("const createWindow")));
});
