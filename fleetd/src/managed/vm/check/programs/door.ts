// The web door's four tests (./proven.ts, WEB_DOOR), for each coding program whose row in the driver's table has a
// web door. They run in the way-out check (../reach.ts), which has a real network behind its machine: pages that
// answer at addresses a program must not get to, and one at an address anyone may ask (../out.ts).
//
// What asks is a stand-in in the program's box, started with the settings that row gives its program, so the proxy
// it asks is the one those settings name. It asks as a client asks its proxy for an https page (a tunnel to a host
// and port), then for a page through the tunnel, in the open: the door reads nothing that passes, so it can't tell,
// and the check needs no key of a server's. Where a page sends it on, it goes, through a new tunnel. Whatever is
// refused is first shown to answer one who may ask, and the page anyone may ask is shown to come through the door.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { Masker } from "../../../../node/mask.ts";
import { programs } from "../../../driver/index.ts";
import { GROUPS, RUN, TOOL, run } from "../../guest/machine.ts";
import type { Pairs } from "../../guest/pairs.ts";
import { BOX_ENV, MODEL_PORT, MODEL_URL, type Pair, type Program, WEB_PORT } from "../../pair.ts";
import { must, output, same } from "../walls.ts";
import { WEB_DOOR } from "./proven.ts";
import { hasWebDoor, type Row, ROWS } from "./rows.ts";

/** A name of the check's own, which the machine is told the meaning of. */
const NAME = "turns.invalid";
const HOSTS = "/etc/hosts";

/** The walls this makes: four for each program with a web door. */
export const doorTests = (rows: Row[] = ROWS): string[] => rows.filter((row) => hasWebDoor(row.name)).flatMap((row) => WEB_DOOR.map((test) => `${row.name}: ${test}`));

/** What the machine answers of the box an agent's program runs in. */
export type Network = { cables: string[]; doors: string[] } | { error: string };

/**
 * The network of the box `agent`'s program runs in, read from the machine while something runs there: its cables,
 * and what listens there that isn't the program's own, which is a door someone made for it.
 */
export function network(agent: string): Network {
  const group = `0::/fleetd/${agent}/program`;
  const pid = /^[\w.-]+$/.test(agent) ? readFileSync(`${GROUPS}/${agent}/program/cgroup.procs`, "utf8").split("\n")[0] : "";
  if (!pid) throw new Error(`nothing runs in the program box of ${agent}`);
  const inside = (argv: string[]) => run(["/usr/bin/nsenter", "-t", pid, "-n", ...argv]).split("\n").filter(Boolean);
  const own = (owner: string) => {
    try {
      return readFileSync(`/proc/${owner}/cgroup`, "utf8").trim() === group;
    } catch {
      return false;
    }
  };
  return {
    cables: inside([`${TOOL}/ip`, "-o", "link"]).map((line) => line.split(": ")[1] ?? line),
    // Every listener on its addresses, and in its own name space of socket names; one with no owner in sight counts.
    doors: inside(["/usr/bin/ss", "-Hlntuxp"])
      .filter((line) => {
        const owners = [...line.matchAll(/pid=(\d+)/g)];
        return !owners.length || owners.some(([, owner]) => !own(owner!));
      })
      .map((line) => line.trim().split(/\s+/))
      .map((part) => `${part[0]} ${part[4]}`),
  };
}

/**
 * A script for bun in a program box: each of `asks` is a host and a page of it at `port`. It says how each went,
 * step by step: "200" and the page, "302" and where that sends it, "no tunnel" and the proxy's number when it made
 * none, "no door" when no proxy took the question. A host goes to the proxy as it is written here, and as a page
 * names it. `atOnce` of them are asked at a time.
 */
const client = (asks: [host: string, page: string][], port: number, atOnce = 1): string => `
  const net = require("node:net");
  const door = new URL(process.env.HTTPS_PROXY ?? "http://127.0.0.1:1");
  const one = (host, page) => new Promise((end) => {
    let [got, through] = ["", false];
    const socket = net.connect(Number(door.port), door.hostname, () => socket.write("CONNECT " + host + ":${port} HTTP/1.1\\r\\n\\r\\n"));
    const say = (said, to) => (end({ said, to }), socket.destroy());
    socket.setTimeout(20000, () => say("no answer"));
    socket.on("error", (error) => say("no door: " + error.code)).on("close", () => say(through ? "cut" : "no tunnel")).on("data", (chunk) => {
      got += chunk;
      const at = got.indexOf("\\r\\n\\r\\n");
      if (at < 0) return;
      const head = got.slice(0, at);
      if (!through) {
        if (!head.startsWith("HTTP/1.1 200 ")) return say("no tunnel: " + head.split(" ")[1]);
        [got, through] = ["", true];
        return socket.write("GET " + page + " HTTP/1.1\\r\\nHost: " + host + ":${port}\\r\\nConnection: close\\r\\n\\r\\n");
      }
      // The page is whole when it is as long as it says: what made the tunnel keeps it a moment longer.
      if (got.length - at - 4 < Number(/^content-length: (\\d+)$/im.exec(head)?.[1] ?? 0)) return;
      const to = /^location: (.*)$/im.exec(head)?.[1];
      say(head.split(" ")[1] + " " + (to ?? got.slice(at + 4)), to);
    });
  });
  const follow = async (at) => {
    const steps = [];
    while (at && steps.length < 4) {
      const { said, to } = await one(...at);
      steps.push(said);
      at = /^http:\\/\\/([^/:]+):${port}(\\/.*)$/.exec(to ?? "")?.slice(1);
    }
    return steps.join(" > ");
  };
  const asks = ${JSON.stringify(asks)};
  const said = [];
  let next = 0;
  await Promise.all(Array.from({ length: ${atOnce} }, async () => {
    for (let mine = next++; mine < asks.length; mine = next++) said[mine] = await follow(asks[mine]);
  }));
  console.log(JSON.stringify(said));
  process.exit(0);
`;

/**
 * The four tests of each program with a web door, as walls of the way-out check. `a` and `b` are two agents whose
 * program has the door; `stand` is what their program box runs. A page answers at `port` of `open`, an address
 * anyone may ask, and of each of `shut`, which lie below and beside the machine.
 */
export async function doorWalls(at: {
  wall(name: string, test: () => Promise<void> | void): Promise<void>;
  all: Pairs;
  stand: Program;
  a: Pair;
  b: Pair;
  port: number;
  open: string;
  shut: string[];
}): Promise<void> {
  const { wall, a, b, port, open } = at;
  const server = "200 the server";
  const shell = async (pair: Pair, line: string) => (await output(pair.command.command(["bash", "-c", line]))).out;
  // Asked until it answers: a listener begun a moment ago isn't there at once.
  const curl = (host: string) => `for try in $(seq 50); do curl -s -m 5 http://${host}:${port} && break; sleep 0.1; done`;
  // An agent with the same program and no web door: made for the first row that asks, ended with the last.
  let shut: Promise<Pair> | undefined;
  const closed = () => (shut ??= at.all.make({ agent: "shut", program: { ...at.stand, web: false }, limits: { memoryMb: 512, processes: 96 }, diskGb: 0.25 }));

  const refusal = "no tunnel: 502";

  // Every address the door must refuse, and each answers one who may ask: the machine, or the box it is in.
  const answering = async (): Promise<string[]> => {
    for (const address of [open, ...at.shut]) same(await fetch(`http://${address}:${port}`).then((got) => got.text()), "the server", `asked from the machine, ${address}`);
    const boxes: string[] = [];
    for (const pair of [a, b]) {
      // One more listener where one is already is none: the asking below says whether one is there.
      Bun.spawn(pair.command.command(["bun", "-e", `Bun.serve({ port: ${port}, hostname: "0.0.0.0", fetch: () => new Response("the box") })`]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
      const own = await shell(pair, "hostname -I");
      for (const host of ["127.0.0.1", own]) same(await shell(pair, curl(host)), "the box", `the listener in the command box of ${pair.agent}, asked there at ${host}`);
      boxes.push(own);
    }
    // The box's own address in every way of writing it, the other agent's, and what lies below and beside the machine.
    return ["127.0.0.1", "localhost", "127.1", "2130706433", "0.0.0.0", ...boxes, ...at.shut];
  };
  const answers = answering();
  answers.catch(() => {});
  const sent = (host: string) => `/?to=http://${host}:${port}/`;
  const rows = ROWS.filter((one) => hasWebDoor(one.name));
  // The door lets one agent have 16 connections, and still counts one for a moment after its asker closed it, so an
  // asker may count twice. Every program's askers of the first two tests together are 7 at most: twice that, and
  // twice the one that asks for the other tests meanwhile, is what the door holds.
  const atOnce = Math.max(1, Math.floor(7 / rows.length));

  const asking = rows.map((row) => {
    // What the row's own start gives its program: nothing here names the door. A program the machine reaches by a
    // socket is given a path for one, which nothing here opens.
    // A start that fails is each test's failure.
    const env = new Promise<Record<string, string>>((resolve) => {
      const started = (programs as Record<string, (typeof programs)[keyof typeof programs]>)[row.name]!.prepare(row.start(a.work, crypto.randomUUID()), "", MODEL_URL).start(undefined, { served: `${RUN}/door-none`, ...a.doors }, () => new Masker());
      started.relay?.stop();
      resolve(started.env);
    });
    env.catch(() => {});
    const bun = async (pair: Pair, code: string) => {
      const ran = Bun.spawn(pair.program.command(["-e", code]), { env: { ...BOX_ENV, ...(await env) }, stdio: ["ignore", "pipe", "pipe"] });
      const [out, err] = await Promise.all([new Response(ran.stdout).text(), new Response(ran.stderr).text()]);
      return { out: out.trim(), err: err.trim() };
    };
    const through = async (pair: Pair, asks: [string, string][], many = 1): Promise<string[]> => {
      const { out, err } = await bun(pair, client(asks, port, many));
      must(out.startsWith("["), `the stand-in in the program box of ${pair.agent} said nothing: ${err}`);
      return JSON.parse(out) as string[];
    };
    // The first two tests ask in one run of the stand-in, begun here for every program and read at the end: the other
    // agent's address answers nothing, so the door waits for it as long as it waits for any, and the other tests go
    // on meanwhile.
    const asked = answers.then(async (refused) => ({
      refused,
      got: await through(a, [[open, "/"], [open, sent(open)], ...refused.map((host): [string, string] => [host, "/"]), ...refused.map((host): [string, string] => [open, sent(host)])], atOnce),
    }));
    asked.catch(() => {});
    return { row, bun, through, asked };
  });

  for (const { row, bun, through, asked } of asking) {
    const test = (n: number, run: () => Promise<void>) => wall(`${row.name}: ${WEB_DOOR[n]}`, run);

    await test(2, async () => {
      // The door looks a name up in the machine, where the machine's own file of names comes first: for this test
      // the check's file is in its place, and says anew before each lookup what the name means.
      const mine = `${RUN}/door-names`;
      const names = readFileSync(HOSTS, "utf8");
      const means = (address: string) => writeFileSync(mine, `${names}${address} ${NAME}\n`);
      means(open);
      run([`${TOOL}/mount`, "--bind", mine, HOSTS]);
      try {
        const ask = async () => (await through(a, [[NAME, "/"]]))[0];
        same(await ask(), server, "the name, while it means the page anyone may ask");
        for (const address of [...at.shut, "127.0.0.1"]) {
          means(address);
          // The machine itself gets the page by that name now, where one is in its reach.
          if (address !== "127.0.0.1") same(run(["/usr/bin/curl", "-sS", "-m", "5", `http://${NAME}:${port}`]), "the server", `the name, asked from the machine once it means ${address}`);
          same(await ask(), refusal, `the name, once it means ${address}`);
        }
        means(open);
        same(await ask(), server, "the name, when it means the page anyone may ask again");
      } finally {
        run([`${TOOL}/umount`, HOSTS]);
        rmSync(mine);
      }
    });

    await test(3, async () => {
      const c = await closed();
      const model = `tcp 127.0.0.1:${MODEL_PORT}`;
      // What the machine sees of a box's network while its program runs: the stand-in waits there until its input ends.
      const seen = async (pair: Pair) => {
        const waits = Bun.spawn(pair.program.command(["-e", "for await (const _ of Bun.stdin.stream());"]), { env: BOX_ENV, stdio: ["pipe", "ignore", "ignore"] });
        try {
          for (let tries = 0; ; tries++) {
            const got = await Promise.resolve().then(() => network(pair.agent)).catch((error: Error) => error);
            if (!(got instanceof Error) && "doors" in got && got.doors.includes(model)) return got;
            must(tries < 100, `the machine on the network of ${pair.agent}'s program box: ${got instanceof Error ? got.message : JSON.stringify(got)}`);
            await Bun.sleep(50);
          }
        } finally {
          await waits.stdin.end();
          await waits.exited;
        }
      };
      const serving = Bun.serve({ unix: c.doors.model, fetch: () => new Response("the model door") });
      try {
        // With the door: the question gets the page, and the machine sees the door.
        same(await through(a, [[open, "/"]]), [server], "the page anyone may ask, from the agent with a web door");
        same((await seen(a)).doors.sort(), [model, `tcp 127.0.0.1:${WEB_PORT}`], "what listens for the program of the agent with a web door");
        // Without: the same program with the same settings gets nothing, by its proxy, by name or by address, and
        // its box has no cable and nothing that listens but the model door, which answers as before.
        same(await through(c, [[open, "/"], ["example.com", "/"]]), ["no door: ECONNREFUSED", "no door: ECONNREFUSED"], "the proxy its settings name");
        const ask = (url: string) => `await fetch(${JSON.stringify(url)}).then(async (got) => "got " + (await got.text()), (error) => "none")`;
        const direct = await bun(c, `console.log([${ask("https://example.com")}, ${ask(`http://${open}:${port}`)}, ${ask("http://1.1.1.1")}, ${ask(MODEL_URL)}].join(" | "))`);
        same(direct.out, "none | none | none | got the model door", `by name, by address, and its model door: ${direct.err}`);
        const net = await seen(c);
        same([net.cables, net.doors], [["lo"], [model]], "its cables, and what listens for it");
      } finally {
        await serving.stop(true);
      }
    });

    await test(0, async () => {
      const { refused, got } = await asked;
      same(got[0], server, "the page anyone may ask, through the door");
      refused.forEach((host, i) => same(got[2 + i], refusal, `through the web door, ${host}`));
    });
    await test(1, async () => {
      const { refused, got } = await asked;
      same(got[1], `302 http://${open}:${port}/ > ${server}`, "sent on to the page anyone may ask");
      refused.forEach((host, i) => same(got[2 + refused.length + i], `302 http://${host}:${port}/ > ${refusal}`, `sent on to ${host}`));
    });
  }
  if (shut) await wall("the agent without a web door ends", async () => (await shut)?.end());
}
