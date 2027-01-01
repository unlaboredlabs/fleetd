// A computer that is about to sleep compares the folders its last wake put off. Here something comes in between.
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, linkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Link } from "../src/managed/hands/place.ts";
import { onSocket } from "../src/managed/hands/socket.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { encode, Reader } from "../src/shared/managed/wire.ts";
import { FakeKeeper } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, done, OK, setup, useCgroup } from "./managed_hands_kit.ts";

type Hands = Awaited<ReturnType<typeof setup>>;
type Said = { incomplete: boolean; tools: boolean };

// The first of these is compared first.
const A = "packages/a/node_modules";
const B = "packages/b/node_modules";

function busy(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

/** Calls `at` before each file there is opened to be compared. */
function opening(a: Hands, folder: string, at: (path: string) => void): void {
  const { open } = Tree.prototype;
  const spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
    if (path.startsWith(a.file(folder) + "/")) at(path);
    return open.call(this, path);
  });
  done.push(() => spy.mockRestore());
}

/** The comparison comes to `name` and stops there, as its time is up. */
function reaching(a: Hands, name: string, then: () => void): () => Promise<void> {
  let reached = false;
  const { stat } = Tree.prototype;
  const spy = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
    if (!reached && path === a.file(name)) {
      reached = true;
      then();
      busy(125);
    }
    return stat.call(this, path);
  });
  done.push(() => spy.mockRestore());
  return () => waitFor(() => reached, 5_000, `the comparison to reach ${name}`);
}

function onFuse(work: string): void {
  const { statfsSync } = fs;
  const spy = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike, options?: fs.StatFsOptions) => {
    const st = statfsSync(path, options as never);
    return String(path) === work ? { ...st, type: 0x65735546 } : st;
  }) as typeof fs.statfsSync);
  done.push(() => spy.mockRestore());
}

/** A keeper on a real socket, which reads nothing more while a message is in turn. */
async function connect(a: Hands): Promise<{ link: Link; gate: () => { n: number; said: Promise<Said> } }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const client = createConnection((server.address() as AddressInfo).port, "127.0.0.1");
  const peer = await accepted;
  done.push(() => {
    client.destroy();
    peer.destroy();
    server.close();
  });
  let ready = false;
  const gated = new Map<number, Said>();
  const spy = new Reader(keeperward);
  const socket = onSocket(client);
  const link: Link = {
    ...socket,
    listen: ({ bytes, closed }) =>
      socket.listen({
        closed,
        bytes: (chunk) => {
          for (const { message: m } of spy.read(chunk)) {
            if (m.t === "ready") ready = true;
            if (m.t === "gated") gated.set(m.n, { incomplete: !!m.incomplete, tools: !!m.tools });
          }
          return bytes(chunk);
        },
      }),
  };
  a.keeper = new FakeKeeper(a.record, { tools: true });
  a.place.join(onSocket(peer));
  a.keeper.join(a.copy.beside(link, a.record));
  await waitFor(() => ready, 5_000, "the computer");
  return {
    link,
    gate: () => {
      const n = a.keeper.gate(true, true);
      return { n, said: waitFor(() => gated.has(n), 15_000, "the gate before sleep").then(() => gated.get(n)!) };
    },
  };
}

/** Another machine has the disk now, which has yet to compare both folders. */
async function wake(a: Hands, rested: string) {
  await a.place.close();
  const db = new Database(join(a.options.state, "state.sqlite"));
  db.query("UPDATE meta SET kernel = 'before', deferred = ?").run(JSON.stringify([A, B].map((name) => ({ path: a.file(name), bytes: 1 << 20, things: 400 }))));
  db.close();
  await a.open({ rested });
  return connect(a);
}

/** Both folders, saved and at rest. `asleep` happens before the wake. */
async function slept({ inA = 100, inB = 400, fuse = false, asleep = (_: Hands) => {} } = {}) {
  const a = await setup();
  const rested = join(a.dir, "rested");
  await a.place.close();
  await a.open({ rested });
  const { link } = await connect(a);
  a.begin("install", `set -e; git init -q; echo node_modules/ > .gitignore; echo source > source; mkdir -p ${A}/old ${B}/z
for i in $(seq 0 ${inA - 1}); do echo old > ${A}/f$i; done
for i in $(seq 0 ${inB - 1}); do echo old > ${B}/a$i; done
echo old > ${B}/z/last`);
  expect((await a.end("install")).result).toEqual(OK.result);
  await a.gate();
  link.close();
  await waitFor(() => existsSync(rested), 15_000, "the first rest");
  asleep(a);
  if (fuse) onFuse(a.work);
  return { a, rested, ...(await wake(a, rested)) };
}

const DONE: Said = { incomplete: false, tools: false };
const CALLED_OFF: Said = { incomplete: true, tools: true };

describe.skipIf(!useCgroup())("a computer about to sleep", () => {
  test("starts a command at once, and nothing that it hasn't compared yet is lost by resting", async () => {
    const { a, rested, link, gate } = await slept({ asleep: (a) => a.write(`${B}/z/last`, "new\n") });
    let slow = true, opened = 0;
    opening(a, A, () => {
      opened++;
      if (slow) busy(45);
    });
    const { said } = gate();
    await waitFor(() => opened > 0, 5_000, "the comparison");
    const sent = performance.now();
    a.begin("first", "cat source > answer");
    expect((await a.end("first")).result).toEqual(OK.result);
    // All of the folder takes 4.5 s.
    expect(performance.now() - sent).toBeLessThan(2_000);
    expect(await said).toEqual(CALLED_OFF);
    expect(a.has("answer")).toBe("source\n");
    expect(a.has(`${B}/z/last`)).toBe("old\n");

    slow = false;
    link.close();
    await waitFor(() => existsSync(rested), 10_000, "a rest with folders still to compare");
    const again = await wake(a, rested);
    expect(await again.gate().said).toEqual(DONE);
    expect(a.has(`${B}/z/last`)).toBe("new\n");
    await alike(a);
  }, 40_000);

  test("isn't done when a command comes at the very last file", async () => {
    const { a, rested, link, gate } = await slept({ asleep: (a) => a.write(`${B}/z/last`, "new\n") });
    const reached = reaching(a, `${B}/z/last`, () => a.begin("first", "true"));
    const { said } = gate();
    await reached();
    expect(await said).toMatchObject({ incomplete: true });
    await a.end("first");
    expect(existsSync(rested)).toBe(false);
    expect(await gate().said).toEqual(DONE);
    expect(a.has(`${B}/z/last`)).toBe("new\n");
    link.close();
    await waitFor(() => existsSync(rested), 10_000, "the rest");
  }, 30_000);

  test("goes on from where a command stopped it", async () => {
    const { a, gate } = await slept({ inA: 300, inB: 1 });
    const opened: string[] = [];
    opening(a, A, (path) => {
      opened.push(path);
      busy(5);
    });
    let calledOff = 0;
    for (let i = 0; i < 4; i++) {
      const before = opened.length;
      const { said } = gate();
      await waitFor(() => opened.length > before, 5_000, "the comparison to go on");
      a.begin(`c${i}`, "true");
      await a.end(`c${i}`);
      if ((await said).incomplete) calledOff++;
    }
    expect(calledOff).toBe(4);
    expect(await gate().said).toEqual(DONE);
    expect(opened.length).toBe(300);
    expect(new Set(opened).size).toBe(300);
  }, 30_000);

  test("goes on past a receipt, but not past an edit, and keeps its own where both changed a file", async () => {
    const { a, link, gate } = await slept({ inA: 300, asleep: (a) => a.write(`${B}/z/last`, "new\n") });
    let opened = 0;
    opening(a, A, () => {
      opened++;
      busy(5);
    });
    const first = gate();
    await waitFor(() => opened > 0, 5_000, "the comparison");
    link.send(encode({ t: "got", no: a.record.own, after: Math.max(0, a.record.own - 1), piece: 0, last: true, refused: [] }));
    const before = opened;
    await waitFor(() => opened > before + 50, 5_000, "the comparison to go on");
    expect(a.keeper.gated.has(first.n)).toBe(false);
    a.edit({ [a.file("source")]: "theirs\n" });
    expect(await first.said).toEqual(CALLED_OFF);
    await waitFor(() => a.read("source") === "theirs\n", 5_000, "the edit");

    const second = gate();
    a.edit({ [a.file(`${B}/z/last`)]: "theirs\n" });
    // The answer to the first edit can still be on its way.
    const { lot } = a.record;
    expect((await second.said).incomplete).toBe(true);
    await waitFor(() => a.record.us >= lot, 10_000, "the answer to the other edit");
    expect(a.record.refused.get(lot)).toEqual([a.file(`${B}/z/last`)]);
    expect(a.read(`${B}/z/last`)).toBe("new\n");
    expect(await gate().said).toEqual(DONE);
    expect(a.has(`${B}/z/last`)).toBe("new\n");
  }, 30_000);

  test("stops reading files for its rest when a keeper comes back", async () => {
    const a = await setup();
    await a.place.close();
    const rested = join(a.dir, "rested");
    await a.open({ rested });
    const { link } = await connect(a);
    a.begin("make", "mkdir many; for i in $(seq 300); do echo $i > many/$i; done");
    expect(await a.end("make")).toEqual(OK);
    await a.gate();
    const db = new Database(join(a.options.state, "state.sqlite"));
    db.run("UPDATE file SET hash = NULL WHERE dir LIKE '%/many'");
    db.close();
    let read = 0;
    opening(a, "many", () => {
      read++;
      busy(10);
    });
    link.close();
    await waitFor(() => read > 0, 5_000, "the files to be read");
    await connect(a);
    expect(read).toBeLessThan(150);
    expect(existsSync(rested)).toBe(false);
    a.begin("after", "true");
    expect(await a.end("after")).toEqual(OK);
  }, 20_000);

  // No notice tells of a file in A that is written to by another name in B, as long as B hasn't been compared.
  const write = (text: string, time = false) =>
    `set -e; (cd ${B}/z; ln ../../../a/node_modules/f0 tmp; ${time ? "touch -r tmp ref; " : ""}echo ${text} > tmp; ${time ? "touch -r ref tmp; rm ref; " : ""}rm tmp)`;

  test.each(["packages/a", A, `${A}/f0`])("refuses to remove %s, which was written to unseen", async (target) => {
    const { a, gate } = await slept();
    const reached = reaching(a, `${B}/a0`, () => a.begin("write", `${write("new", true)}; touch ../ready; while [ ! -e ../go ]; do sleep .05; done`));
    gate();
    await reached();
    await waitFor(() => existsSync(join(a.dir, "ready")), 5_000, "the command");
    const { us } = a.record;
    a.edit({ [a.file(target)]: null });
    await waitFor(() => a.record.us > us, 10_000, "the answer to the edit");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file(target)]);
    expect(a.read(`${A}/f0`)).toBe("new\n");
    writeFileSync(join(a.dir, "go"), "");
    await a.end("write");
    await waitFor(() => a.has(`${A}/f0`) === "new\n", 10_000, "the file");
  }, 30_000);

  const checkout = `git init -q ${B}/repo`;
  const remove = `rm -rf ${B}`;
  // The folder is left to compare until this one's first look finds over 4,096 changes and that Git no longer ignores it.
  const unignored = `rm ${B}/a*; echo '!${B}/' >> .gitignore; sleep .6; chmod $(stat -c %a ${A}/f0) ${A}/f0; sleep .6`;
  test.each([
    ["the last folder becomes a checkout", { fuse: true }, `${write("new")}; ${checkout}`],
    ["the last folder is removed", { fuse: true }, `${write("new")}; ${remove}`],
    ["Git no longer ignores the last folder", { fuse: true }, `${write("new")}; rm -rf .git`],
    ["a folder beside the file goes, and the last one becomes a checkout", { fuse: true }, `${write("new")}; rmdir ${A}/old; ${checkout}`],
    ["a folder beside the file goes, and the last one is removed", { fuse: true }, `${write("new")}; rmdir ${A}/old; ${remove}`],
    ["the file's time is put back and its rights are set", { inB: 4_200 }, `${write("new", true)}; ${unignored}`],
    ["another command still runs", { fuse: true, other: true }, `set -e; echo new > ${B}/z/link; rm ${B}/z/link; mv packages/b b; mv b packages/b; git init -q packages/b`],
  ] as [string, { fuse?: boolean; inB?: number; other?: boolean }, string][])("finds a file written to unseen when %s", async (_, { other, ...how }, script) => {
    const { a, rested, link, gate } = await slept({ ...how, asleep: (a) => other && linkSync(a.file(`${A}/f0`), a.file(`${B}/z/link`)) });
    const reached = reaching(a, `${B}/a0`, () => {
      if (other) a.begin("other", "sleep 2");
      a.begin("write", script);
    });
    gate();
    await reached();
    expect((await a.end("write")).result).toEqual(OK.result);
    if (other) await a.end("other");
    expect(a.read(`${A}/f0`)).toBe("new\n");
    expect(await gate().said).toEqual(DONE);
    expect(a.has(`${A}/f0`)).toBe("new\n");
    link.close();
    await waitFor(() => existsSync(rested), 10_000, "the rest");
  }, 30_000);
});
