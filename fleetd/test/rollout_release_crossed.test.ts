// The signed list's writers crossing each other (.github/release/rollout.ts `updateJson`, replace.sh --over): whatever
// one run writes stays when another run writes too, at every moment of its write.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout, type RolloutBuild } from "../src/update/rollout.ts";
import { ROOT, setup } from "./rollout_release_kit.ts";

// The stand-in `gh` says when the other write lands, never the clock: nothing here waits real time, nightly neither.
const { fresh, rollout } = setup(false);

/** Every way two runs' writes of the list cross: `run` reads `from`, and the whole write of `other` lands at `at`. */
async function crossings(name: string, runs: string[], others: string[]): Promise<string[]> {
  // A cloud that doesn't answer: a build that passed its self-check still waits on the gate, so the next tick changes it.
  const silent = { FLEETD_CLOUD_VERSION_URL: "http://127.0.0.1:1/version" };
  const files = ["rollout.signed", "rollout.json"];
  const start = async (root: string) => {
    const f = fresh(root);
    mkdirSync(join(f.root, "build-0.9.21"), { recursive: true });
    const held = () => files.map((file) => readFileSync(f.edge(file)));
    const put = (dir: string, bytes: Buffer[]) => files.forEach((file, n) => writeFileSync(join(dir, file), bytes[n]!));
    const next = { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40) };
    const act = (what: string, more: Record<string, string> = {}) =>
      what === "add" ? rollout(["add"], f.dist, { ...next, ...more }) : rollout(what === "tick" ? ["tick"] : [what, "0.9.20"], ROOT, { GH_ROOT: f.root, ...(what === "tick" ? {} : silent), ...more });
    return { f, held, put, act };
  };
  const made = await start(`${name}-made`);
  await rollout(["add"], made.f.dist, made.f.add);
  const listed = made.held();
  await made.act("pass");
  const waiting = made.held();
  const from = (what: string, other: string) => (what === "pass" || other === "pass" ? listed : waiting);
  const wrote = new Map<string, Buffer[]>();
  for (const other of others)
    for (const was of new Set(runs.map((run) => from(run, other)))) {
      made.put(join(made.f.root, "edge"), was);
      await made.act(other);
      wrote.set(`${other} ${was === listed}`, made.held());
    }
  const kept: Record<string, (b: (build: string) => RolloutBuild | undefined) => boolean> = {
    add: (b) => b("0.9.21") !== undefined,
    tick: (b) => b("0.9.20") !== undefined,
    pass: (b) => b("0.9.20")?.hubPassedAt !== undefined,
    halt: (b) => b("0.9.20")?.haltedAt !== undefined,
    pull: (b) => b("0.9.20")?.pulledAt !== undefined,
  };
  const all = runs.flatMap((run) => others.flatMap((other) => ["read", "sent", "named"].map((at) => ({ run, other, at }))));
  const lost: string[] = [];
  const one = async ({ run, other, at }: (typeof all)[number]) => {
    const c = await start(`${name}-${run}-${other}-${at}`);
    const was = from(run, other);
    c.put(join(c.f.root, "edge"), was);
    const lands = join(c.f.root, "lands");
    mkdirSync(lands);
    c.put(lands, wrote.get(`${other} ${was === listed}`)!);
    await c.act(run, { GH_LANDS: lands, GH_LANDS_AT: at });
    const builds = parseRollout(c.f.signed()).builds;
    const b = (build: string) => builds.find((k) => k.build === build);
    const ok = !existsSync(lands) && kept[run]!(b) && kept[other]!(b) && c.f.signed() === readFileSync(c.f.edge("rollout.json"), "utf8");
    if (!ok) lost.push(`${run}, crossed by ${other} (${at})`);
  };
  const left = [...all];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let c = left.shift(); c !== undefined; c = left.shift()) await one(c); }));
  return lost.sort();
}

test("a person's halt or pull stays, whenever it lands in a tick's, a publish's or a self-check's write", async () => {
  expect(await crossings("person", ["tick", "add", "pass"], ["halt", "pull"])).toEqual([]);
});

test("a person's halt or pull gets in, whatever a publish or a self-check writes meanwhile", async () => {
  expect(await crossings("persons", ["halt", "pull"], ["add", "pass"])).toEqual([]);
});

test("a build listed while a tick or the self-check of the one before writes stays listed", async () => {
  expect(await crossings("listed", ["tick", "pass"], ["add"])).toEqual([]);
});

test("a write that is crossed every time stops after five tries, loudly, and leaves the other runs' list", async () => {
  const f = fresh("always");
  await rollout(["add"], f.dist, f.add);
  const turns = join(f.root, "turns");
  mkdirSync(turns);
  writeFileSync(join(turns, "listed"), readFileSync(f.edge("rollout.signed")));
  await rollout(["pass", "0.9.20"], ROOT, { GH_ROOT: f.root });
  writeFileSync(join(turns, "passed"), readFileSync(f.edge("rollout.signed")));
  const plain = readFileSync(f.edge("rollout.json"), "utf8");
  const said = await rollout(["halt", "0.9.20"], ROOT, { GH_ROOT: f.root, GH_ALWAYS: turns }).then(() => "it ended well", (e: Error) => e.message);
  expect(said).toContain("::error::another write kept crossing this one, 5 times: rollout.json doesn't hold this change; run it again");
  expect(said.split("another write crossed this one; trying again").length - 1).toBe(4);
  // Five times another run's came first: the fifth of them is what edge holds.
  expect(readFileSync(f.edge("rollout.signed"))).toEqual(readFileSync(join(turns, "listed")));
  expect(readFileSync(f.edge("rollout.json"), "utf8")).toBe(plain);
});
