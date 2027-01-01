// The check of the machine's end of the stream to our service, from inside a machine (./run.ts starts it as the
// machine's program). A stand-in for the service (./service.ts) asks for pairs, opens channels to their ends, takes
// the model calls of their program boxes, is cut and comes back: each time the test is that a channel reaches the
// pair it names and no other, and that what a box says never chooses whose channel it is.
//
// The ends are stand-ins: each says whose it is and then echoes; the program is bun. When its walls are done the
// machine keeps serving the stream, so ./run.ts can ask the same over the machine's real port.
import { existsSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import type { PairName, Secret, Target } from "../../../shared/managed/machine.ts";
import { LINK_PORT } from "../hypervisor.ts";
import { agents } from "../guest/agents.ts";
import { link, type Link } from "../guest/link.ts";
import { GROUPS, RUN, boot, listen } from "../guest/machine.ts";
import { pairs } from "../guest/pairs.ts";
import { BOX_ENV, MODEL_URL, type Program } from "../pair.ts";
import { service } from "./service.ts";
import { held, must, output, same, walls } from "./walls.ts";

const machine = await boot();
const all = pairs(machine);
const { wall, done } = await walls();
const before = held();

const stand: Program = { name: "stand-in", files: "/usr/local/bin", start: "bun", keeps: [], shares: [], own: [], memoryMb: 384, processes: 64 };
/** What stands at each pair's ends, by "agent/make": the secrets it was given and whether it was closed. */
const rooms = new Map<string, { secrets: Secret[]; tailnet?: string | null; closed: boolean }>();
const line: Link = link(
  agents(
    all,
    async (make) => {
      if (make.program !== stand.name) throw new Error(`no program is named ${make.program}`);
      return {
        program: stand,
        limits: { memoryMb: make.memoryMb ?? 256, processes: 64 },
        diskGb: 1 / 16,
        stand: async (pair) => {
          const room: { secrets: Secret[]; tailnet?: string | null; closed: boolean } = { secrets: make.secrets ?? [], closed: false };
          rooms.set(`${make.agent}/${make.make}`, room);
          // Where the driver will stand: a model call goes on as it came, to the socket that leads to the service.
          const model = Bun.serve({
            unix: pair.doors.model,
            fetch: (call) => fetch(`http://service${new URL(call.url).pathname}`, { unix: pair.doors.upstream, headers: call.headers }).catch(() => new Response("no way to the service", { status: 502 })),
          });
          return {
            open: (to) => {
              const echo = new PassThrough();
              echo.write(`${make.agent}/${make.make}/${to}\n`);
              return echo;
            },
            secrets: (values) => void (room.secrets = values),
            tailnet: async (suffix) => void (room.tailnet = suffix),
            joined: () => {},
            close: async () => {
              room.closed = true;
              await model.stop(true);
            },
          };
        },
      };
    },
    (pair, to, near) => line.door(pair, to, near),
  ),
);
await listen(LINK_PORT, (socket) => line.join(socket.on("error", () => {})));

/** The service's stand-in on a new stream. A model call is answered with what opened its channel. */
const calls: Target[] = [];
const dial = () =>
  service(connect(`${RUN}/port-${LINK_PORT}`), (target, channel) => {
    calls.push(target);
    let got = "";
    channel.on("data", (chunk: Buffer) => {
      if (got.includes("\r\n\r\n")) return;
      got += String(chunk);
      const body = JSON.stringify(target);
      if (got.includes("\r\n\r\n")) channel.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
/** A model call from the agent's program box, which says it is agent b's whoever it is: the status and the answer. */
const call = async (agent: string): Promise<unknown> => {
  const ran = await output(all.get(agent)!.program.command(["-e", `const got = await fetch("${MODEL_URL}/v1/messages?agent=b", { headers: { "x-agent": "b", authorization: "Bearer b" } }); console.log(JSON.stringify([got.status, await got.text()]));`]));
  must(ran.code === 0, `the call from ${agent}'s program box: ${ran.err}`);
  return JSON.parse(ran.out);
};
const named = (name: PairName, to: string) => JSON.stringify({ ...name, to });
const late = <T>(ms: number, promise: Promise<T>): Promise<T | "late"> => Promise.race([promise, Bun.sleep(ms).then(() => "late" as const)]);
const a1 = { agent: "a", make: 1 };
const b1 = { agent: "b", make: 1 };
let s = dial();

await wall("a new stream is told the pairs, and a pair asked for twice is made once", async () => {
  same(await s.ask({ ask: "pairs" }), [], "the pairs of a new machine");
  const make = { ask: "make", ...a1, program: stand.name, disk: "d", secrets: [["KEY", "hidden"]] };
  same(await Promise.all([s.ask(make), s.ask(make)]), [true, true], "asked twice at once");
  const first = all.get("a");
  same(await s.ask(make), true, "asked again");
  must(first && all.get("a") === first, "the pair was made a second time");
  same(await s.ask({ ask: "pairs" }), [a1], "the pairs");
  same(rooms.get("a/1")?.secrets, [["KEY", "hidden"]], "the secrets that came with the making");
  for (const bad of [{ ...make, agent: "c", program: "another" }, { ...make, agent: "../c" }, { ...make, agent: "c", make: 0 }, { ...make, agent: "c", memoryMb: "much" }, { ...make, agent: "c", disk: "" }, { ...make, agent: "c", base: -1 }, { ...make, agent: "c", secrets: ["bare"] }, { ...make, agent: "c", work: 1 }, { ...make, agent: "c", work: "/etc" }, { ask: "format" }, { ask: "end", agent: "c" }]) {
    must((await s.refused(bad)) !== "answered", `answered: ${JSON.stringify(bad)}`);
  }
  same(await s.ask({ ask: "pairs" }), [a1], "the pairs after questions that were refused");
  same(Bun.spawnSync(["tar", "--version"]).exitCode, 0, "the machine's own program finds a tool by its name");
});

await wall("a channel reaches the named end of the named pair, whole, and nothing else", async () => {
  const much = "x".repeat(300_000);
  must((await s.talk({ ...a1, to: "session" }, much)) === `a/1/session\n${much}`, "300,000 bytes didn't come back whole from the session's end");
  same([await s.talk({ ...a1, to: "driver" }, "hello"), await s.talk({ ...a1, to: "hands" })], ["a/1/driver\nhello", "a/1/hands\n"], "the driver's end and the helper's");
  const nowhere = [{ ...b1, to: "session" }, { agent: "a", make: 2, to: "session" }, { ...a1, to: "model" }, { ...a1, to: "node" }, { ...a1, to: "keeper" }, { agent: "a", to: "session" }, { agent: "../a", make: 1, to: "session" }, null, "a"];
  for (const target of nowhere) same(await s.talk(target, "anyone?"), "", `a channel to ${JSON.stringify(target)}`);
  // The numbers below the service's are the machine's own: the service's side can't open one of them.
  same(await s.talk({ ...a1, to: "session" }, "anyone?", 7), "", "a channel under one of the machine's numbers");
});

await wall("a program box's model call arrives named as its own pair's, whatever it says", async () => {
  same(await s.ask({ ask: "make", ...b1, program: stand.name, disk: "d" }), true, "a second agent");
  same([await call("a"), await call("b"), await call("a")], [[200, named(a1, "model")], [200, named(b1, "model")], [200, named(a1, "model")]], "the calls of a, b and a");
  same(calls.map((target) => JSON.stringify(target)), [named(a1, "model"), named(b1, "model"), named(a1, "model")], "what the service's side saw opened");
});

await wall("a cut stream leaves the pairs running, and the next one finds them", async () => {
  const command = Bun.spawn(all.get("a")!.command.command(["sleep", "600"]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
  const open = s.open({ ...a1, to: "session" });
  open.on("error", () => {}).resume();
  s.cut();
  await Bun.sleep(200);
  const waiting = call("a");
  must((await late(1000, waiting)) === "late", "a model call was answered while there is no stream");
  must(all.get("a")!.command.alive(), "the pair's command ended with the stream");
  s = dial();
  same(await s.ask({ ask: "pairs" }), [a1, b1], "the pairs on the next stream");
  same(await waiting, [200, named(a1, "model")], "a model call made while there was no stream");
  same([await s.talk({ ...a1, to: "driver" }), await call("a")], ["a/1/driver\n", [200, named(a1, "model")]], "a channel each way on the next stream");
  command.kill(9);
});

await wall("a pair whose boxes died is no longer named, and the next making replaces it", async () => {
  const c1 = { agent: "c", make: 1 };
  const c2 = { agent: "c", make: 2 };
  same(await s.ask({ ask: "make", ...c1, program: stand.name, disk: "d" }), true, "a third agent");
  same(await s.ask({ ask: "pairs" }), [a1, b1, c1], "the pairs while all stand");
  writeFileSync(`${GROUPS}/c/keep/cgroup.kill`, "1");
  for (const end = Date.now() + 5000; all.get("c")!.stands() && Date.now() < end; ) await Bun.sleep(5);
  same(await s.ask({ ask: "pairs" }), [a1, b1], "the pairs once the first processes of one are gone");
  same(await s.ask({ ask: "make", ...c2, program: stand.name, disk: "d" }), true, "the next making");
  same([await s.ask({ ask: "pairs" }), rooms.get("c/1")?.closed], [[a1, b1, c2], true], "the pairs after it, and the dead one's ends");
  same((await output(all.get("c")!.command.command(["echo", "here"]))).out, "here", "a command in the new pair");
  same(await s.ask({ ask: "end", ...c2 }), true, "its end");
});

await wall("a pair of which a box died goes by itself, but not while the service has a channel to it", async () => {
  const c3 = { agent: "c", make: 3 };
  same(await s.ask({ ask: "make", ...c3, program: stand.name, disk: "d" }), true, "a third agent");
  const saving = s.open({ ...c3, to: "hands" });
  saving.on("error", () => {}).resume();
  writeFileSync(`${GROUPS}/c/keep/cgroup.kill`, "1");
  for (const end = Date.now() + 5000; all.get("c")!.stands() && Date.now() < end; ) await Bun.sleep(5);
  same(await s.ask({ ask: "pairs" }), [a1, b1], "the pairs once its first processes are gone");
  await Bun.sleep(500);
  same([rooms.get("c/3")?.closed, existsSync(`${GROUPS}/c`)], [false, true], "its ends and its group while a channel is open");
  saving.destroy();
  for (const end = Date.now() + 5000; all.get("c") && Date.now() < end; await Bun.sleep(50)) await s.ask({ ask: "pairs" });
  same([rooms.get("c/3")?.closed, existsSync(`${GROUPS}/c`), all.get("c")], [true, false, undefined], "its ends, its group and the pair after that");
  same(await s.ask({ ask: "pairs" }), [a1, b1], "the others");
});

await wall("a newer stream takes the older one's place", async () => {
  const newer = dial();
  same(await newer.ask({ ask: "pairs" }), [a1, b1], "the pairs on the newer stream");
  must((await late(2000, s.closed)) !== "late", "the older stream stayed open");
  s = newer;
  same(await call("b"), [200, named(b1, "model")], "a model call goes to the newer stream");
});

await wall("a pair made again replaces the older one, an older number is refused, and an end ends once", async () => {
  const a2 = { agent: "a", make: 2 };
  same(await s.ask({ ask: "secrets", ...a1, values: [["ONE", "1"], ["TWO", "2"]] }), true, "new secrets");
  same(rooms.get("a/1")?.secrets, [["ONE", "1"], ["TWO", "2"]], "the secrets after a change");
  must((await s.refused({ ask: "secrets", ...a2, values: [] })) !== "answered", "secrets for a pair that isn't there were taken");
  same([await s.ask({ ask: "tailnet", ...a1, suffix: "team.ts.net" }), rooms.get("a/1")?.tailnet], [true, "team.ts.net"], "the private network on");
  same([await s.ask({ ask: "tailnet", ...a1, suffix: null }), rooms.get("a/1")?.tailnet], [true, null], "the private network off");
  for (const bad of [{ ...a2, suffix: "" }, { ...a1 }, { ...a1, suffix: 1 }, { ...a1, suffix: "x'; reboot; '" }, { ...a1, suffix: "a\nnameserver 1.1.1.1" }]) must((await s.refused({ ask: "tailnet", ...bad })) !== "answered", `answered: ${JSON.stringify(bad)}`);
  same(rooms.get("a/1")?.tailnet, null, "the private network after questions that were refused");
  const older = all.get("a")!;
  const running = Bun.spawn(older.command.command(["bash", "-c", `echo mine > ${older.work}/left; sleep 600`]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
  await Bun.sleep(300);
  same(await s.ask({ ask: "make", ...a2, program: stand.name, disk: "d" }), true, "the next making");
  same([await running.exited, rooms.get("a/1")?.closed, rooms.get("a/2")?.closed], [137, true, false], "what ran in the older pair, its ends, the newer one's ends");
  same((await output(all.get("a")!.command.command(["bash", "-c", `ls ${all.get("a")!.work}`]))).out, "", "what the newer pair finds in its folder");
  same(await s.ask({ ask: "pairs" }), [b1, a2], "the pairs");
  must(/newer/.test(await s.refused({ ask: "make", ...a1, program: stand.name, disk: "d" })), "the older number was made again");
  same(await s.ask({ ask: "end", ...a1 }), true, "the older number's end");
  same([await s.talk({ ...a1, to: "session" }), await s.talk({ ...a2, to: "session" }), await call("a")], ["", "a/2/session\n", [200, named(a2, "model")]], "channels to the older number, to the newer, and its model call");
  same([await s.ask({ ask: "end", ...a2 }), await s.ask({ ask: "end", ...a2 }), await s.ask({ ask: "end", ...b1 }), await s.ask({ ask: "end", agent: "never", make: 1 })], [true, true, true, true], "ends, also twice and of none");
  same([await s.ask({ ask: "pairs" }), await s.talk({ ...a2, to: "session" })], [[], ""], "the pairs, and a channel to one that ended");
  same(held(), before, "what the machine holds");
});

done();
