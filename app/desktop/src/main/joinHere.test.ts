import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CallOutcome } from "../shared/hub";
import { joinHere, type JoinPorts } from "./joinHere";

const BUILD = new TextEncoder().encode("#!/bin/sh\necho fleetd\n");
const SUM = createHash("sha256").update(BUILD).digest("hex");
const CODE = "fle_onetimecode";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

/** A temp fleetd dir, a hub that answers machine_join, release files and a CLI that does what `exit` says. */
function ports(over: { sums?: string; exit?: number; join?: CallOutcome; version?: string; nightlyIs?: string; info?: CallOutcome; hubFingerprint?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleetd-join-"));
  homes.push(dir);
  const ran: Array<{ file: string; args: ReadonlyArray<string>; env?: Readonly<Record<string, string>> }> = [];
  const fetched: string[] = [];
  const p: JoinPorts = {
    call: (tool) =>
      Promise.resolve(
        tool === "machine_join"
          ? (over.join ?? {
              ok: true,
              output: { machineId: "laptop", hubUrl: "http://devbox.example.ts.net:4790", code: CODE, expiresAt: "x", gitIdentity: "ada <1+ada@users.noreply.github.com>", line: "" },
            })
          : (over.info ?? { ok: true, output: { version: over.version ?? "0.9.0-nightly.20261020", machineFingerprint: over.hubFingerprint ?? "e".repeat(64) } }),
      ),
    download: (url) => {
      fetched.push(url);
      if (url.endsWith("/release.json")) return Promise.resolve(new TextEncoder().encode(JSON.stringify({ cliVersion: over.nightlyIs ?? "0.9.0-nightly.20261020" })));
      return Promise.resolve(url.endsWith("/SHA256SUMS") ? new TextEncoder().encode(over.sums ?? `${SUM}  fleetd-bun-linux-x64\n${"0".repeat(64)}  fleetd-bun-darwin-arm64\n`) : BUILD);
    },
    run: (file, args, env) => {
      ran.push({ file, args, ...(env === undefined || Object.keys(env).length === 0 ? {} : { env }) });
      return Promise.resolve({ code: over.exit ?? 0, output: over.exit ? "joining http://devbox.example.ts.net:4790\nerror: claude is not installed\n" : "joined\n" });
    },
    fleetdDir: dir,
    fingerprint: () => Promise.resolve("f".repeat(64)),
    baseOverride: undefined,
    platform: "linux",
    arch: "x64",
  };
  return { p, dir, ran, fetched };
}

describe("joining this computer", () => {
  it("hands a build that reads it the code in FLEETD_JOIN_CODE, never in its arguments, which any user can list", async () => {
    const { p, dir, ran } = ports();
    const end = await joinHere({ ...p, readsJoinCode: () => Promise.resolve(true) }, "laptop", () => undefined);
    expect(end.state).toBe("done");
    expect(ran).toEqual([
      {
        file: path.join(dir, "bin", "fleetd"),
        args: ["init", "--join", "http://devbox.example.ts.net:4790", "--machine-id", "laptop", "--git-identity", "ada <1+ada@users.noreply.github.com>"],
        env: { FLEETD_JOIN_CODE: CODE },
      },
    ]);
  });

  // Edge republishes its names in place: a cache's SHA256SUMS and the next build under the plain name can reach one
  // reader. release.json pins the build's own copy, so the join installs the build it names, checked against it.
  it("installs the edge build release.json pinned, whatever the plain name and SHA256SUMS hold by then", async () => {
    const { p, dir, fetched } = ports();
    const next = new TextEncoder().encode("#!/bin/sh\necho the next build\n");
    const pinned = `fleetd-bun-linux-x64-${SUM.slice(0, 16)}`;
    const download = (url: string): Promise<Uint8Array> => {
      fetched.push(url);
      if (url.endsWith("/release.json"))
        return Promise.resolve(new TextEncoder().encode(JSON.stringify({ cliVersion: "0.9.0-nightly.20261020", sha256: { "fleetd-bun-linux-x64": SUM } })));
      if (url.endsWith("/SHA256SUMS")) return Promise.resolve(new TextEncoder().encode(`${SUM}  fleetd-bun-linux-x64\n`));
      return Promise.resolve(url.endsWith(`/${pinned}`) ? BUILD : next);
    };
    const end = await joinHere({ ...p, download }, "laptop", () => undefined);
    expect(end.state, end.message).toBe("done");
    expect(fetched).toEqual([
      "https://github.com/unlaboredlabs/fleetd/releases/download/edge/release.json",
      `https://github.com/unlaboredlabs/fleetd/releases/download/edge/${pinned}`,
    ]);
    expect(fs.readFileSync(path.join(dir, "bin", "fleetd"))).toEqual(Buffer.from(BUILD));
  });

  it("installs nothing when the build doesn't match SHA256SUMS", async () => {
    const { p, dir, ran } = ports({ sums: `${"a".repeat(64)}  fleetd-bun-linux-x64\n` });
    const end = await joinHere(p, "laptop", () => undefined);
    expect(end.state).toBe("failed");
    expect(end.steps.map((s) => s.state)).toEqual(["done", "done", "done", "failed", "planned", "planned"]);
    expect(end.message).toContain("doesn't match SHA256SUMS");
    expect(fs.existsSync(path.join(dir, "bin", "fleetd"))).toBe(false);
    expect(ran).toEqual([]);
  });

  /** A fleetd dir with a hub or a node in it, and its bin/fleetd: none of it may change. */
  const occupied = (dir: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries({ ...files, "bin/fleetd": "the workspace's own build" })) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  };

  for (const [what, files, says] of [
    ["the workspace's database", { "hub/hub.sqlite": "" }, "This computer runs the workspace"],
    ["the workspace's setup", { "hub/setup.json": "{}" }, "This computer runs the workspace"],
    [
      "a node enrolled under another id",
      { "node/node.json": JSON.stringify({ hub: "http://devbox.example.ts.net:4790", machineId: "studio", enrolled: true }) },
      "This computer is already part of the workspace at http://devbox.example.ts.net:4790 as studio",
    ],
  ] as const) {
    it(`never replaces the fleetd or enrolls again where the fleetd dir holds ${what}`, async () => {
      const { p, dir, fetched, ran } = ports();
      occupied(dir, files);
      const calls: string[] = [];
      const call = p.call.bind(p);
      const end = await joinHere({ ...p, call: (tool, input) => (calls.push(tool), call(tool, input)) }, "laptop", () => undefined);
      expect(end.state).toBe("failed");
      expect(end.message).toContain(says);
      expect(end.steps.map((s) => s.state)).toEqual(["failed", "planned", "planned", "planned", "planned", "planned"]);
      expect(calls).toEqual(["hub_info"]);
      expect(fetched).toEqual([]);
      expect(ran).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "bin", "fleetd"), "utf8")).toBe("the workspace's own build");
    });
  }

  it("never joins the hub's own computer, whatever its fleetd dir holds", async () => {
    // The hub keeps its data in a folder of its own (FLEETD_HOME, --home): this computer's fleetd dir looks empty.
    const { p, dir, fetched, ran } = ports({ hubFingerprint: "f".repeat(64) });
    const calls: string[] = [];
    const call = p.call.bind(p);
    const end = await joinHere({ ...p, call: (tool, input) => (calls.push(tool), call(tool, input)) }, "laptop", () => undefined);
    expect(end.state).toBe("failed");
    expect(end.message).toContain("This computer runs the workspace");
    expect(calls).toEqual(["hub_info"]);
    expect(fetched).toEqual([]);
    expect(ran).toEqual([]);
    expect(fs.existsSync(path.join(dir, "bin", "fleetd"))).toBe(false);
  });

  it("joins nothing while the hub can't say which computer it runs on", async () => {
    const { p, fetched, ran } = ports({ info: { ok: false, error: { code: "timeout", message: "The workspace didn't answer." } } });
    const end = await joinHere(p, "laptop", () => undefined);
    expect(end.state).toBe("failed");
    expect(end.message).toContain("Couldn't ask the workspace which computer it runs on");
    expect(fetched).toEqual([]);
    expect(ran).toEqual([]);
  });
});
