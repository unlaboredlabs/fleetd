// Where commands run (src/managed/hands), against the keeper of the test pair, with real processes and files.
import { afterAll, afterEach, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Leaf } from "../src/managed/hands/leaf.ts";
import { type Options, Place } from "../src/managed/hands/place.ts";
import { type Begin, keeperward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { testCgroup } from "./cgroup.ts";
import { FakeKeeper, FakeRecord, type Faults, link } from "./fake-managed.ts";
import { Copy, tree } from "./hands-copy.ts";
import type { Dies } from "./hands-process.ts";
import { tempHome, waitFor } from "./helpers.ts";

let cgroup: ReturnType<typeof testCgroup>;
let places = 0;
/** The program of the thread that builds a new disk's folders. */
const UNPACK = join(import.meta.dir, "../src/managed/hands/unpack.ts");
export const done: (() => unknown)[] = [];
export async function tidy(): Promise<void> {
  for (const one of done.splice(0).reverse()) await one();
}

export function useCgroup() {
  cgroup = testCgroup();
  // Each place waits for the disk as it closes, and that may be busy.
  afterEach(tidy, 30_000);
  afterAll(() => cgroup?.done());
  return cgroup;
}

/** A disk with its folders, and a keeper that means it. */
export async function setup(more: Partial<Options> = {}, disk = "d1", path?: string) {
  const home = tempHome();
  done.push(home.done);
  const dir = realpathSync(home.dir);
  const work = join(dir, "work");
  const own = join(cgroup!.dir, `${++places}`);
  mkdirSync(own);
  writeFileSync(join(own, "cgroup.subtree_control"), "+memory");
  const ran = join(dir, "ran");
  mkdirSync(work);
  const options: Options = { disk, state: join(dir, "state"), files: [{ path: path ?? work, dir: work }], cgroup: own, output: { path: join(dir, "output"), dir: join(dir, "output") }, unpack: UNPACK, ...more };
  const at = {
    dir,
    work,
    options,
    record: new FakeRecord(disk),
    copy: new Copy(path ?? work),
    keeper: undefined as unknown as FakeKeeper,
    place: undefined as unknown as Place,
    /** The place in a process of its own, if it is in one. */
    apart: undefined as Pick<Place, "join"> | undefined,
    file: (name: string) => join(work, name),
    write: (name: string, text: string) => writeFileSync(join(work, name), text),
    read: (name: string) => readFileSync(join(work, name), "utf8"),
    /** What the record has of a file. */
    has: (name: string) => at.record.text(join(work, name)),
    async open(some: Partial<Options> = {}) {
      at.place = await Place.open({ ...options, ...some });
      const { place } = at;
      done.push(() => place.close());
    },
    /** Opens it in a process of its own, to be killed. */
    async helper(dies?: Dies) {
      const socket = join(dir, "s");
      rmSync(socket, { force: true });
      const helper = Bun.spawn([process.execPath, join(import.meta.dir, "hands-process.ts"), socket, JSON.stringify(options), ...(dies ? [JSON.stringify(dies)] : [])], { stdout: "pipe", stderr: "inherit" });
      done.push(async () => {
        helper.kill("SIGKILL");
        await helper.exited;
        for (const leaf of Leaf.left(own)) leaf.signal("SIGKILL");
      });
      for await (const _ of helper.stdout) break;
      at.apart = {
        join(end) {
          const reader = new Reader(keeperward);
          const s = connect(socket);
          s.on("error", () => {}).on("close", () => end.close());
          s.on("data", (chunk: Buffer) => {
            for (const { message, data } of reader.push(chunk)) void end.send(encode(message, data));
          });
          end.listen({ bytes: (chunk) => void s.write(chunk), closed: () => void s.destroy() });
        },
      };
      return helper;
    },
    join(faults?: Faults) {
      const [a, b] = link(faults);
      (at.apart ?? at.place).join(b);
      at.keeper.join(at.copy.beside(a, at.record));
    },
    /** Lose every lot back to the keeper until it reconnects. Wait for the command's last file to go by. */
    async dropThrough(name: string) {
      let dropped = false;
      at.join((head, to) => {
        if (to !== 0 || head.t !== "lot") return;
        if (Array.isArray(head.entries) && head.entries.some((e) => e.path === at.file(name))) dropped = true;
        return "drop";
      });
      await waitFor(() => dropped && existsSync(at.file(name)), 5_000, `the dropped lot with ${name}`);
    },
    edit(changes: Record<string, string | null>) {
      at.copy.edit(changes);
      at.keeper.edit(changes);
    },
    /** Runs a script, which also writes its name down, once for each time it runs. */
    begin(op: string, script: string, some: Partial<Begin> = {}) {
      at.keeper.begin(op, ["/bin/sh", "-c", `echo ${op} >> ${ran}\n${script}`], { cwd: work, env: { PATH: process.env.PATH! }, ...some });
    },
    op: (op: string) => at.record.ops.get(op)!,
    async end(op: string, ms = 10_000) {
      await waitFor(() => !!at.op(op).end, ms, `the end of ${op}`);
      const { result, limit, over, left } = at.op(op).end!;
      return { result, ...(limit && { limit }), ...(over && { over }), ...(left && { left }) };
    },
    /** Until every change up to now is in the record. */
    async gate() {
      // One asked before the link is ready goes nowhere.
      const from = at.keeper.gate();
      await waitFor(() => [...at.keeper.gated].some((n) => n >= from) || !at.keeper.gate(), 10_000, "the gate", 50);
    },
    ran: () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []),
  };
  await at.open();
  at.keeper = new FakeKeeper(at.record);
  return at;
}
export const OK = { result: { how: "exit" as const, code: 0 } };

/** Both sides have the same, and so has a new disk filled from the record within `ms`. */
export async function alike(at: Awaited<ReturnType<typeof setup>>, what: object = {}, ms = 30_000): Promise<void> {
  await at.gate();
  const record = at.copy.tree();
  expect({ ...what, there: tree(at.work) }).toEqual({ ...what, there: record });
  const b = await setup({}, "d2", at.work);
  const [mine, its] = link();
  b.place.join(its);
  let us = 0;
  const reader = new Reader(keeperward);
  mine.listen({ closed: () => {}, bytes: (chunk) => reader.push(chunk).forEach(({ message: m }) => m.t === "got" && m.last && (us = m.no)) });
  mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d2", us: 0, own: 0 }));
  for (const { message, data } of at.copy.lot()) mine.send(encode(message, data));
  await waitFor(() => us === 1, ms, "the new disk to have everything");
  expect({ ...what, filled: tree(b.work) }).toEqual({ ...what, filled: record });
}
