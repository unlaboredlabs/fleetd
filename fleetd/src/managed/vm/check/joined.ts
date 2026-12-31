// One whole agent, from outside its machine: a stand-in for our service at the far end of the machine's stream,
// against the machine's real program (./agent.ts). It asks for a pair of boxes, starts a stand-in program
// (./program.ts) through the pair's `session`, and stands where the service stands on `driver` and `hands`, with
// the keeper of the helper's own tests as the record. The program reads a file the record gave it, writes one, runs
// a command and asks the model; what is checked is what came back by each way, and that each stayed on its side.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { FakeKeeper, FakeRecord } from "../../../../test/fake-managed.ts";
import { serviceward, type Driverward } from "../../../shared/managed/driver.ts";
import type { Begun, Program, Ran, Target } from "../../../shared/managed/machine.ts";
import { encode, Reader } from "../../../shared/managed/wire.ts";
import { sessionFileAt } from "../../../shared/session_copy.ts";
import { linked } from "../guest/link.ts";
import { FLEETD_IN_BOX, HOME_IN_BOX, workInBox } from "../pair.ts";
import { COMMAND } from "./program.ts";
import { service } from "./service.ts";
import { must, same } from "./walls.ts";

export const until = async (ms: number, what: string, there: () => boolean) => {
  for (const end = Date.now() + ms; !there(); await Bun.sleep(20)) must(Date.now() < end, `not within ${ms} ms: ${what}`);
};

/** A channel's lines, one at a time; undefined once it has ended. */
export function lines(channel: Duplex): () => Promise<string | undefined> {
  const got: string[] = [];
  let text = "";
  let over = false;
  let wake = () => {};
  for (const end of ["end", "close"]) channel.on(end, () => ((over = true), wake()));
  channel.on("error", () => {});
  channel.on("data", (chunk: Buffer) => {
    const all = (text + String(chunk)).split("\n");
    text = all.pop()!;
    got.push(...all);
    wake();
  });
  return async () => {
    while (!got.length && !over) await new Promise<void>((go) => (wake = go));
    return got.shift();
  };
}

const PIECE = 1024 * 1024;
/** The service's side of a driver's link: the driver is given the conversation there is, what it saves is kept, and a
 * command goes to the keeper and comes back. */
export function driven(channel: Duplex, keeper: FakeKeeper, saw: { conversation: Buffer; asked: string[]; texts?: (string | undefined)[]; waitFor?: string }): void {
  const end = linked(channel);
  const reader = new Reader(serviceward);
  const send = (message: Driverward, data?: Uint8Array) => void end.send(encode(message, data));
  let waiting: string | undefined;
  const follow = async (op: string) => {
    const sent: [number, number] = [0, 0];
    for (;;) {
      const now = keeper.record.ops.get(op)!;
      for (const fd of [1, 2] as const) {
        const out = now.out[fd - 1]!;
        if (out.length > sent[fd - 1]!) send({ t: "output", op, fd, at: sent[fd - 1]! }, out.subarray(sent[fd - 1]!));
        sent[fd - 1] = out.length;
      }
      if (now.end) return send({ t: "end", op, ...now.end, output: sent });
      await Bun.sleep(20);
    }
  };
  end.listen({
    closed: () => {},
    bytes: (chunk) => {
      for (const { message: m, data } of reader.push(chunk)) {
        if (m.t === "hello") {
          const { conversation } = saw;
          for (let at = 0; at < conversation.length; at += PIECE) send({ t: "talk", at }, conversation.subarray(at, at + PIECE));
          send({ t: "ready", holder: 1, length: conversation.length });
        }
        else if (m.t === "talk") {
          saw.conversation = Buffer.concat([saw.conversation.subarray(0, m.at), data]);
          if (m.last) send({ t: "talked", length: saw.conversation.length });
        } else if (m.t === "gate") {
          const gate = keeper.gate();
          void until(20_000, "the helper's answer to a gate", () => keeper.gated.has(gate)).then(() => send({ t: "gated", n: m.n, refused: [], kept: [] }), () => {});
        } else if (m.t === "begin") {
          saw.asked.push(m.argv.join(" "));
          saw.texts?.push(m.command);
          const begin = () => {
            keeper.begin(m.op, m.argv, { cwd: m.cwd, env: m.env, secrets: m.secrets, merge: m.merge, input: m.input, tty: m.tty });
            send({ t: "taken", op: m.op, input: 0, closed: false, seq: 0 });
            void follow(m.op);
          };
          // Simulate a computer that wakes after the tool's limit. Only an interrupted follow cancels the start.
          if (saw.waitFor && m.command === saw.waitFor) {
            waiting = m.op;
            setTimeout(() => {
              if (waiting !== m.op) return;
              waiting = undefined;
              begin();
            }, 5000).unref();
          } else begin();
        } else if (m.t === "follow" && m.interrupted && waiting === m.op) {
          waiting = undefined;
          send({ t: "end", op: m.op, result: { how: "not run", why: "Stopped before it began." }, output: [0, 0] });
        } else if (m.t === "input") {
          keeper.input(m.op, Buffer.from(data).toString(), m.last);
          send({ t: "taken", op: m.op, input: m.at + data.length, closed: m.last, seq: 0 });
        } else if (m.t === "signal") keeper.signal(m.op, m.name);
      }
    },
  });
}

/** Makes one agent on the machine at the other end of `stream`, has it do its job, and ends it. */
export async function joined(stream: Duplex): Promise<void> {
  const [a, w] = [{ agent: "a", make: 1 }, { agent: "w", make: 1 }];
  const work = workInBox(a.agent);
  const secret = "sesame-0123456789-open";
  /** What the pair's own doors brought: the model calls as the service gets them, and what a tool said. */
  const calls: string[] = [];
  const s = service(stream, (target: Target, channel) => {
    let got = "";
    channel.on("error", () => {}).on("data", (chunk: Buffer) => {
      got += String(chunk);
      if (target.to === "tailnet") {
        const [asks, ...rest] = got.split("\n");
        if (rest.join("\n").includes("\r\n\r\n")) channel.end(`${JSON.stringify(target)} ${asks}`);
        else if (!rest.join("")) channel.write("{}\n");
        return;
      }
      if (target.to === "node") return void channel.end(`${JSON.stringify(target)} heard ${got}`);
      const head = got.indexOf("\r\n\r\n");
      const length = /^content-length: (\d+)/im.exec(got)?.[1];
      if (head < 0 || (length === undefined ? !got.endsWith("\r\n0\r\n\r\n") : Buffer.byteLength(got.slice(head + 4)) < Number(length))) return;
      calls.push(got);
      const body = JSON.stringify({ content: [{ type: "text", text: "the model's answer" }] });
      channel.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });

  try {
    same(await s.ask({ ask: "pairs" }), [], "the pairs before any was made");
    same(await s.ask({ ask: "make", ...a, program: "stand-in", disk: "disk-1", secrets: [["TOKEN", secret]] }), true, "the making");
    same(await s.ask({ ask: "make", ...a, program: "stand-in", disk: "disk-1", secrets: [["TOKEN", secret]] }), true, "the same making again");
    same(JSON.parse(await s.talk({ ...a, to: "session" }, `{"join":true}\n`)), { none: true }, "a session joined before a program was started");

    // The record gives the folder a file before anything runs: it reaches the boxes through the helper.
    const record = new FakeRecord("disk-1");
    const keeper = new FakeKeeper(record);
    keeper.edit({ [`${work}/given.txt`]: `the word is ${secret}\n` });
    keeper.join(linked(s.open({ ...a, to: "hands" })));
    await until(20_000, "the helper has the record's first lot", () => record.lot > 0 && record.us === record.lot);

    // The driver's link comes first and waits for the program, which the session's first line starts.
    const saw = { conversation: Buffer.alloc(0), asked: [] as string[] };
    driven(s.open({ ...a, to: "driver" }), keeper, saw);
    const sessionId = crypto.randomUUID();
    const file = sessionFileAt(".claude", work, sessionId)!;
    const program: Program = {
      sessionId,
      cwd: work,
      program: "stand-in",
      args: [`${HOME_IN_BOX}/stand-in.ts`, "--session-id", sessionId, file],
      env: { ANTHROPIC_API_KEY: "a-stand-in-for-the-key" },
      transcript: "",
      files: [{ path: `${HOME_IN_BOX}/stand-in.ts`, text: readFileSync(join(import.meta.dir, "program.ts"), "utf8") }],
    };
    const session = s.open({ ...a, to: "session" });
    const next = lines(session);
    session.write(`${JSON.stringify({ start: program })}\n`);
    const begun = JSON.parse((await next()) ?? `{"error":"the session ended with nothing said"}`) as Begun;
    must("joined" in begun && begun.joined === false && typeof begun.host === "object", `the session's first line: ${JSON.stringify(begun)}`);

    session.write(`${JSON.stringify({ command: { Send: { run_id: "run-1", mode: "plain", text: "do your job" } } })}\n`);
    let ended: { outcome: { Completed?: { text: string } } } | undefined;
    const events: string[] = [];
    while (!ended) {
      const line = await next();
      must(line !== undefined, `the session ended before the run did, after: ${events.join(" ")}`);
      const { seq, event } = JSON.parse(line) as { seq: number; event: Record<string, never> | string };
      events.push(typeof event === "string" ? event : Object.keys(event).join());
      session.write(`${JSON.stringify({ ack: seq })}\n`);
      if (typeof event === "object" && "RunEnded" in event) ended = event.RunEnded;
    }
    must(ended.outcome.Completed, `the run's end: ${JSON.stringify(ended)}`);
    const did = JSON.parse(ended.outcome.Completed.text) as { read: string; ran: string[]; code: number; err: string; model: [number, string] };
    same(did.read, `the word is ${secret}`, "what the program read of the file the record gave");
    same([did.code, did.err, did.ran], [0, "", [`made from: the word is ${secret}`, "in the command box", "keys: 0"]], "the command: its code, its errors, and what it said of the edit, its box and the program's keys");
    same([did.model[0], JSON.parse(did.model[1])], [200, { content: [{ type: "text", text: "the model's answer" }] }], "the model's answer in the program");
    same(saw.asked, [`sh -c ${COMMAND}`], "the commands the driver asked for");
    must(calls.length === 1 && /^POST \/v1\/messages /.test(calls[0]!) && /^x-api-key: a-stand-in-for-the-key\r$/im.test(calls[0]!), `the model call as the service got it: ${calls.join("\n")}`);

    // The edit is in the record, by way of the helper, and the conversation is saved with the secret's name for its value.
    await until(20_000, "the program's edit is in the record", () => record.text(`${work}/made.txt`) !== undefined);
    same(record.text(`${work}/made.txt`), `made from: the word is ${secret}\n`, "the edit in the record");
    const conversation = saw.conversation.toString();
    must(conversation.startsWith(`${JSON.stringify(file)}\n`) && conversation.includes("given.txt says: the word is") && conversation.includes("TOKEN"), `the saved conversation: ${conversation}`);
    must(!conversation.includes(secret), "the saved conversation has the secret's value");

    // Another channel to the same program is told that it joined it, whatever it asked for.
    for (const first of [{ join: true }, { start: program }]) {
      const again = s.open({ ...a, to: "session" });
      const told = lines(again);
      again.write(`${JSON.stringify(first)}\n`);
      same(JSON.parse((await told()) ?? "{}"), { joined: true, host: begun.host }, `a later session that said ${Object.keys(first).join()}`);
      again.destroy();
    }

    // The service's own command in the command box, and a tool there reaching the service.
    const [answer, ...out] = (await s.talk({ ...a, to: "guest" }, `${JSON.stringify({ argv: ["sh", "-c", "cat made.txt; cat >&2; exit 3"] })}\ninput`)).split("\n");
    same([JSON.parse(answer!) as Ran, out.join("\n")], [{ code: 3, err: "input" }, `made from: the word is ${secret}\n`], "a command of the service's: its answer and its output");
    // One that ends with most of its input still to come: it has its answer, and the machine goes on.
    const [short, some] = (await s.talk({ ...a, to: "guest" }, `${JSON.stringify({ argv: ["head", "-c", "5"] })}\n${"x".repeat(300_000)}`)).split("\n");
    same([JSON.parse(short!) as Ran, some], [{ code: 0, err: "" }, "xxxxx"], "a command that ended before its input did");
    const tool = `const to = require("node:net").connect(process.env.HOME + "/.fleetd/node/node.sock"); to.write("a tool"); to.pipe(process.stdout);`;
    const told = (await s.talk({ ...a, to: "guest" }, `${JSON.stringify({ argv: ["bun", "-e", tool] })}\n`)).split("\n");
    same([JSON.parse(told[0]!) as Ran, told[1]], [{ code: 0, err: "" }, `${JSON.stringify({ ...a, to: "node" })} heard a tool`], "a tool in the command box reaching the service");

    // The workspace's private network, once the service says the workspace has one.
    const curl = async () => (await s.talk({ ...a, to: "guest" }, `${JSON.stringify({ argv: ["curl", "-sS", "--http0.9", "-m", "10", "http://100.100.1.2:8080"] })}\n`)).split("\n")[1];
    same(await curl(), "", "an address of the private network before it is on");
    same(await s.ask({ ask: "tailnet", ...a, suffix: "" }), true, "the private network on");
    same(await curl(), `${JSON.stringify({ ...a, to: "tailnet" })} ${JSON.stringify({ dial: { host: "100.100.1.2", port: 8080 } })}`, "what the service hears of a connection to it");

    // fleetd's own tools, started as an agent's coding program starts them: the tool server answers from the box.
    const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "check", version: "1" } } };
    const [served, answered] = (await s.talk({ ...a, to: "guest" }, `${JSON.stringify({ argv: [FLEETD_IN_BOX, "agent-mcp", "--role", "worker"] })}\n${JSON.stringify(hello)}\n`)).split("\n");
    same([(JSON.parse(served!) as Ran).code, (JSON.parse(answered!) as { result: { serverInfo: { name: string } } }).result.serverInfo.name], [0, "fleetd"], "fleetd's tool server in the command box");

    // An agent whose program still waits for its driver's link, which never comes, ends all the same.
    // This one's folder has a place of its own, as a bot's has: it shows there, and nothing at the usual place.
    const own = `${HOME_IN_BOX}/bots/one`;
    await s.ask({ ask: "make", ...w, program: "stand-in", disk: "disk-w", work: own });
    const [, ...where] = (await s.talk({ ...w, to: "guest" }, `${JSON.stringify({ argv: ["sh", "-c", `pwd; ls -d ${workInBox(w.agent)} || true`] })}\n`)).split("\n");
    same(where.join("\n"), `${own}\n`, "where the agent's folder shows");
    s.open({ ...w, to: "session" }).write(`${JSON.stringify({ start: { ...program, cwd: own } })}\n`);
    await Bun.sleep(500);
    same(await Promise.race([s.ask({ ask: "end", ...w }), Bun.sleep(20_000).then(() => "no answer in 20 s")]), true, "the end of an agent whose program never got its driver");
    same(await s.ask({ ask: "pairs" }), [a], "the pairs after it");

    // A program install took the last room. No pair was made, and the cloud can place it elsewhere.
    const before = s.diskMb();
    const refused = await s.ask({ ask: "make", ...w, make: 2, program: "large", disk: "full" }).then(() => "made", (e) => e.why);
    same([refused, s.diskMb(), await s.ask({ ask: "pairs" }), s.diskMb()], ["room", 0, [a], 0], "the full machine");
    must(Number(before) > 0, "the machine didn't report disk space before the install");

    session.write(`${JSON.stringify({ command: { Shutdown: { grace: { secs: 0, nanos: 0 } } } })}\n`);
    same([await s.ask({ ask: "end", ...a }), await s.ask({ ask: "end", ...a }), await s.ask({ ask: "pairs" })], [true, true, []], "the end, twice, and the pairs after");
  } finally {
    // Also after a failure, so the machine's own wall can tell what was left and doesn't wait for an end.
    for (const agent of [a, { ...w, make: 2 }]) await Promise.race([s.ask({ ask: "end", ...agent }).catch(() => {}), Bun.sleep(5_000)]);
    s.cut();
  }
}
