import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runsFrom, tidyDuplicate, verdict, type TidyDeps } from "./duplicateApp";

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
  it("counts a copy running when any process's executable is inside it, the helpers too", () => {
    const ps = `/sbin/launchd\n${USER}/Contents/Frameworks/fleetd Helper.app/Contents/MacOS/fleetd Helper\n`;
    expect(runsFrom(ps, USER)).toBe(true);
    expect(runsFrom(ps, SYS)).toBe(false);
    expect(runsFrom(`${SYS}.old/Contents/MacOS/fleetd\n`, SYS)).toBe(false);
  });
});

describe("tidyDuplicate", () => {
  it("leaves a running copy, and one it can't see running when ps fails", async () => {
    const running = mac({ exe: `${USER}/Contents/MacOS/fleetd`, other: plist("0.9.100") });
    expect(await tidyDuplicate(running.deps)).toBeNull();
    const blind = mac({ other: plist("0.9.100"), ps: () => Promise.reject(new Error("no ps")) });
    expect(await tidyDuplicate(blind.deps)).toBeNull();
    expect([...running.trashed, ...blind.trashed]).toEqual([]);
  });
  it("touches nothing but the other app bundle", async () => {
    const m = mac({ other: plist("0.9.1") });
    await tidyDuplicate(m.deps);
    expect(m.trashed.every((p) => p.endsWith("/Applications/fleetd.app"))).toBe(true);
    const source = readFileSync(join(import.meta.dirname, "duplicateApp.ts"), "utf8");
    for (const banned of ["rmSync", "unlink", "rename", "fs/promises"]) expect(source.includes(banned), banned).toBe(false);
  });
});
