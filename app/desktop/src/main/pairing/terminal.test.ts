import { describe, expect, it } from "vitest";
import { openSetup, type TerminalDeps } from "./terminal";

const fake = (over: Partial<TerminalDeps> & { files?: ReadonlyArray<string> } = {}) => {
  const ran: Array<{ how: "exec" | "launch"; file: string; args: ReadonlyArray<string> }> = [];
  const scripts: Array<string> = [];
  const files = new Set(over.files ?? []);
  const deps: TerminalDeps = {
    platform: "darwin",
    home: "/Users/dev",
    path: "/usr/bin:/bin",
    executable: (file) => files.has(file),
    exec: (file, args) => {
      ran.push({ how: "exec", file, args });
      return Promise.resolve(true);
    },
    launch: (file, args) => {
      ran.push({ how: "launch", file, args });
      return Promise.resolve(true);
    },
    writeScript: (text, name) => {
      scripts.push(text);
      return `/tmp/fleetd-x/${name}`;
    },
    removeScript: () => undefined,
    ...over,
  };
  return { deps, ran, scripts };
};

describe("opening setup", () => {
  it("on macOS opens Terminal on a script that runs only fleetd init, quoted", async () => {
    const { deps, ran, scripts } = fake({ home: "/Users/o'neil", files: ["/Users/o'neil/.local/bin/fleetd"] });
    expect(await openSetup(deps)).toEqual({ ok: true, terminal: "Terminal" });
    expect(scripts).toEqual(["#!/bin/sh\nexec '/Users/o'\\''neil/.local/bin/fleetd' init\n"]);
    expect(ran).toEqual([{ how: "exec", file: "/usr/bin/open", args: ["-a", "Terminal", "/tmp/fleetd-x/fleetd-init.command"] }]);
  });
});
