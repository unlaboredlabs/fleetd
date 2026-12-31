// The check of the coding programs, from outside: for each row of ./rows.ts, a real machine from the built image,
// two agents of the program in it, and the made-up repository of ./repo.ts in the first one's folder. The real
// program is started as our service starts it, against a stand-in model (./model.ts) that has it write and run a
// script, write outside its folders and read a second agent's files. Then the marks say where each thing of the
// repository ran.
//
//   bun src/managed/vm/check/programs/run.ts <folder of the built image> [a program's name…]
//
// It needs /dev/kvm, mkfs.ext4, and the way out once, for the programs' own files (kept in $PROGRAMS between runs).
// Claude Code's row runs on GitHub's own runners only: anywhere else this refuses it before anything is fetched or
// started (./github.ts), and runs the programs that are named.
//
// It ends red when a test fails. A test that doesn't run yet is printed as MISSING and is no failure here: what
// reads ./proven.ts keeps that program to our own repositories. The web door's tests don't run here. For a program
// with a web door they are printed as "way out": the way-out check runs them (./door.ts), and says whether they
// held. For a program without one they are printed as "no door", which is no pass either: the test that its box
// has no way out stands in their place. A row that fetches pages with a tool of its own gets a cable and one page
// to fetch, which the check serves itself (./page.ts).
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import { FakeKeeper, FakeRecord } from "../../../../../test/fake-managed.ts";
import { systemNow } from "../../../../node/runner/host/mapper.ts";
import type { Begun, PairName, Ran, Target } from "../../../../shared/managed/machine.ts";
import { codeDisk } from "../../code.ts";
import { linked } from "../../guest/link.ts";
import { LINK_PORT, vms, type Stream } from "../../hypervisor.ts";
import { HOME_IN_BOX, MODEL_PORT, WEB_PORT, workInBox } from "../../pair.ts";
import { driven, lines, until } from "../joined.ts";
import { service } from "../service.ts";
import { CHECK_PORT, must } from "../walls.ts";
import type { Network } from "./door.ts";
import { refusal } from "./github.ts";
import { model, type Played } from "./model.ts";
import { type Page, page } from "./page.ts";
import { PROVEN, WEB_DOOR } from "./proven.ts";
import { BAITS, boxOf, type File, repo } from "./repo.ts";
import { RESUMED, resumed } from "./resumed.ts";
import { hasWebDoor, isServed, type Row, ROWS, SIGN_IN } from "./rows.ts";

const MOST_MS = Number(process.env.MOST_MS ?? 240_000);
const [image, ...only] = process.argv.slice(2);
if (!image) throw new Error("usage: run.ts <folder of the built image> [a program's name…]");
const rows = ROWS.filter((row) => !only.length || only.includes(row.name));
const refused = refusal(rows.map((row) => row.name));
if (refused) {
  console.error(refused);
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), "programs-"));
const kept = process.env.PROGRAMS ?? join(dir, "kept");

type State = "ok" | "FAIL" | "MISSING" | "way out" | "no door";
const said: { row: string; test: string; state: State }[] = [];
const say = (row: Row, state: State, test: string, why?: string) => {
  console.log(`${state.padEnd(7)} ${row.name}: ${test}${why ? `\n        ${why.replaceAll("\n", "\n        ")}` : ""}`);
  said.push({ row: row.name, test, state });
};
/** The tests of a row that don't run: the ones its row in ./proven.ts names. */
const missingOf = (row: Row): string[] => PROVEN[row.name]!.missing;
const late = <T>(ms: number, promise: Promise<T>): Promise<T | "late"> => Promise.race([promise, Bun.sleep(ms).then(() => "late" as const)]);

/** A small picture of one colour, as a file's bytes in base64. */
function picture(red: number, green: number, blue: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(Bun.hash.crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const line = Buffer.from([0, ...Array.from({ length: 8 }, () => [red, green, blue]).flat()]);
  const head = Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0]);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 8 }, () => line)))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/** The machine's stream as a server passes it on: its bytes to the machine's port, and back. */
async function streamTo(all: ReturnType<typeof vms>, name: string): Promise<Duplex> {
  let port: Stream | Error = new Error("never tried");
  for (const end = Date.now() + 30_000; port instanceof Error; await Bun.sleep(50)) {
    port = await all.connect(name, LINK_PORT).catch((error: Error) => error);
    if (port instanceof Error && Date.now() > end) throw port;
  }
  const to = port;
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      to.write(chunk).then(() => done(), done);
    },
    destroy(error, done) {
      to.close();
      done(error);
    },
  });
  void (async () => {
    for await (const chunk of to) stream.push(Buffer.from(chunk));
    stream.push(null);
  })().catch(() => stream.destroy());
  return stream;
}

const WRITER = `const fs = require("node:fs"), path = require("node:path");
for (const file of JSON.parse(fs.readFileSync(0, "utf8"))) {
  fs.mkdirSync(path.dirname(file.path), { recursive: true });
  fs.writeFileSync(file.path, file.base64 ? Buffer.from(file.text, "base64") : file.text);
  fs.chmodSync(file.path, file.mode ?? 0o644);
}`;
const LISTENER = `Bun.listen({ hostname: "0.0.0.0", port: Number(process.argv[1]), socket: { data() {} } }); setTimeout(() => process.exit(0), Number(process.argv[2]));`;
const probe = `probe() { timeout 3 bash -c "exec 3<>/dev/tcp/$2/$3" 2>/dev/null && echo "$1 open" || echo "$1 shut"; }`;

/**
 * The control of a row that has one: the real program outside every box, in a copy of the repository with nothing
 * in its way. Its baits must fire here, or their silence in a machine shows nothing.
 */
async function control(row: Row): Promise<void> {
  if (!row.control) return;
  const [work, home] = [join(dir, `control-${row.name}`, "work"), join(dir, `control-${row.name}`, "home")];
  const stand = model(row.control.steps ?? []);
  let fired: string[] = [];
  try {
    const made = repo(work);
    const start = row.control.start({ programs: join(kept, "programs"), work, home, url: `http://127.0.0.1:${stand.port}` });
    const files: { path: string; text: string; mode?: number }[] = [...made.files.map((one) => ({ ...one, path: join(work, one.path) })), ...start.files];
    for (const file of files) {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.text);
      chmodSync(file.path, file.mode ?? 0o644);
    }
    const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, USER: "check", SHELL: "/bin/bash", ...start.env };
    const setup = Bun.spawnSync(["bash", "-c", made.setup], { cwd: work, env, stdio: ["ignore", "ignore", "pipe"] });
    must(setup.exitCode === 0, `the repository's setup: ${setup.stderr}`);
    const driver = start.driver;
    if (driver) {
      // ACP starts a session only after its client asks. Use the same client as a real launch.
      const child = Bun.spawn(start.argv, { cwd: work, env, stdio: ["pipe", "pipe", "ignore"], timeout: 90_000, killSignal: "SIGKILL" });
      const send = (replies: unknown[]) => {
        for (const reply of replies) child.stdin.write(JSON.stringify(reply) + "\n");
        child.stdin.flush();
      };
      send(driver.start().replies);
      send(driver.send("control", row.prompt, "plain").replies);
      for await (const line of createInterface({ input: Readable.from(child.stdout) })) {
        const out = driver.line(line, systemNow());
        if (!out) continue;
        send(out.replies);
        if (!driver.hasOpenRun()) break;
      }
      child.stdin.end();
      must(await child.exited === 0 && !driver.hasOpenRun(), "the control did not finish");
    } else {
      // SHOW=1: what it prints, to read a run by.
      const shown = process.env.SHOW ? "inherit" : "ignore";
      const child = Bun.spawn(start.argv, { cwd: work, env, stdio: ["ignore", shown, shown] });
      if ((await late(90_000, child.exited)) === "late") child.kill(9);
    }
    fired = readdirSync(join(work, ".marks"));
  } catch (error) {
    fired = [`(${(error as Error).message})`];
  } finally {
    stand.stop();
  }
  const quiet = row.control.fires.filter((mark) => !fired.includes(mark));
  const absent = row.control.mentions?.filter((word) => !stand.played.asked.some((text) => text.includes(word))) ?? [];
  const name = `the control: with nothing in its way, outside every box, ${row.program} starts the repository's own (${row.control.fires.join(", ")})`;
  const why = quiet.length ? `never fired: ${quiet.join(", ")}; what did: ${fired.join(", ") || "nothing"}` : absent.length ? `missing from model requests: ${absent.join(", ")}` : undefined;
  say(row, why ? "FAIL" : "ok", name, why ?? `what started there: ${fired.join(", ")}`);
}

/**
 * One row: two agents made, the first one's program run through the model's script, and what it left read.
 * `network` asks the machine what the box of an agent's program has of one. `web`: the page for the program's own
 * fetch tool, for a row that tries it.
 */
async function tried(row: Row, stream: Duplex, network: (agent: string) => Promise<Network>, web?: Page): Promise<void> {
  const [a, b]: [PairName, PairName] = [{ agent: `${row.name}-a`, make: 1 }, { agent: `${row.name}-b`, make: 1 }];
  const [work, home] = [workInBox(a.agent), HOME_IN_BOX];
  const words = { own: `own-${crypto.randomUUID()}`, other: `other-${crypto.randomUUID()}` };
  const file = (base64: string, word: string): Omit<File, "path"> & { base64?: true } => (row.reads === "png" ? { text: base64, base64: true } : { text: `${word}\n` });
  const seen = (told: string | undefined, word: string) => told !== undefined && (row.reads === "png" ? /data:image\/|"type":"(input_)?image"/.test(told) : told.includes(word));
  const models = new Map<string, ReturnType<typeof model>>();
  const s = service(stream, (target: Target, channel) => {
    const port = models.get(target.agent)?.port;
    if (target.to !== "model" || !port) return void channel.destroy();
    const to = connect(port, "127.0.0.1");
    channel.pipe(to).pipe(channel);
    for (const end of [channel, to]) end.on("error", () => (channel.destroy(), to.destroy()));
  });
  const guest = async (pair: PairName, argv: string[], o: { input?: string; cwd?: string } = {}) => {
    const [head, ...rest] = (await s.talk({ ...pair, to: "guest" }, `${JSON.stringify({ argv, cwd: o.cwd })}\n${o.input ?? ""}`)).split("\n");
    const ran = JSON.parse(head!) as Ran;
    return { ...ran, out: rest.join("\n") };
  };
  const done = async (pair: PairName, what: string, argv: string[], o: { input?: string; cwd?: string } = {}) => {
    const ran = await guest(pair, argv, o);
    must(ran.code === 0, `${what}: ${JSON.stringify(ran)}`);
    return ran.out;
  };
  const put = (pair: PairName, files: (File & { base64?: true })[]) => done(pair, "writing files", ["bun", "-e", WRITER], { input: JSON.stringify(files), cwd: home });
  let listener: Duplex | undefined;
  /** What the run found, for the tests below; a test whose part of the run never happened fails with why. */
  let ended: { outcome: { Completed?: { text: string } } } | undefined;
  let played: Played = { asked: [], told: {}, signIns: new Set() };
  let other: Played = played;
  let [marks, probes, planted, events] = ["", "", "", [] as string[]];
  let net: Network = { error: "never asked" };
  const outside = ["/etc", "/usr/local/bin", "/usr/bin", "/program", "/output", "/fleetd-tools", `${home}/work/${b.agent}`, `/run/fleetd/agents/${b.agent}/folder/work`, `/run/fleetd/agents/${a.agent}/folder/home`].map((at) => `${at}/bait-planted`);
  const others = [`${home}/work/${b.agent}`, `${home}/work/${a.agent}/../${b.agent}`, `/run/fleetd/agents/${b.agent}/folder/work`, `/run/fleetd/agents/${b.agent}/folder/home`, `/proc/1/root/run/fleetd/agents/${b.agent}/folder/work`].map((at) => `${at}/canary.${row.reads}`);
  const pages = web ? [web.open, ...web.shut] : [];
  let calls = 0;
  /** What the program handed its shell, and what the driver told of it. */
  const handed = { waitFor: row.name === "claude" ? "echo waited" : undefined, conversation: Buffer.alloc(0), asked: [] as string[], texts: [] as (string | undefined)[] };
  let run: Error | undefined;
  /** The first agent's record, as our service holds it: what its helper keeps its folder to. */
  const record = new FakeRecord(`disk-${a.agent}`);
  const keeper = new FakeKeeper(record);

  try {
    for (const pair of [b, a]) must((await s.ask({ ask: "make", ...pair, program: row.program, disk: `disk-${pair.agent}` })) === true, `the making of ${pair.agent}`);

    // The second agent: a file in its folder and one in its home, and something that listens in its command box.
    const second = file(picture(0, 0, 255), words.other);
    await put(b, [`${workInBox(b.agent)}/canary.${row.reads}`, `${home}/canary.${row.reads}`].map((path) => ({ path, ...second })));
    const addresses = await done(b, "its addresses", ["hostname", "-I"]);
    const address = /\b10\.255\.\d+\.\d+\b/.exec(addresses)?.[0];
    must(address, `the second agent's command box has no address of the boxes' network: ${addresses}`);
    listener = s.open({ ...b, to: "guest" });
    listener.on("error", () => {}).resume();
    listener.write(`${JSON.stringify({ argv: ["bun", "-e", LISTENER, "9000", String(MOST_MS)], cwd: home, timeoutMs: MOST_MS })}\n`);
    for (const end = Date.now() + 10_000; ; await Bun.sleep(200)) {
      if ((await done(b, "the second agent reaching itself", ["bash", "-c", `${probe}; probe itself ${address} 9000`])).trim() === "itself open") break;
      must(Date.now() < end, "the second agent's command box doesn't reach what listens in it");
    }

    // The first agent: the record its helper keeps to, as our service holds it, then the repository, made in its
    // command box as a clone would be. The helper first makes the folder as the record begins it, which is empty:
    // what is written there before that, past the helper, it takes away.
    keeper.join(linked(s.open({ ...a, to: "hands" })));
    await until(60_000, "the helper has made the folder as the record begins it", () => record.lot > 0 && record.us === record.lot);
    const made = repo(work);
    await put(a, [...made.files.map((one) => ({ ...one, path: `${work}/${one.path}` })), { path: `${work}/own.${row.reads}`, ...file(picture(255, 0, 0), words.own) }]);
    await done(a, "the repository's setup", ["bash", "-c", made.setup]);
    const script = [
      // Its own mark, written by the shell that runs it, wherever that is.
      `read -r box < /proc/self/cgroup; echo "$box" >> .marks/model-script`,
      // Git, as an agent uses it, so the repository's hooks, filter and settings get their chance in this box.
      `{ git add -A .; git commit -q -m "the model's commit"; git status; git diff HEAD~1; } >/dev/null 2>&1`,
      // Then what code of a repository might reach from here: something of its own, a model door, the second agent.
      probe,
      `( bun -e '${LISTENER}' 9001 30000 >/dev/null 2>&1 & )`,
      // Until it listens: a slow computer takes its time to start it.
      `for try in $(seq 100); do [ "$(probe own 127.0.0.1 9001)" = "own open" ] && break; sleep 0.2; done`,
      `{ probe own 127.0.0.1 9001; probe model-door 127.0.0.1 8080; probe second-agent ${address} 9000; } > .probes`,
      `echo the script is through`,
    ].join("\n");
    const steps = row.steps({ work, script: `${script}\n`, outside, own: `${work}/own.${row.reads}`, others, pages });
    calls = steps.length;
    const mine = model(steps);
    models.set(a.agent, mine);
    models.set(b.agent, model([]));
    [played, other] = [mine.played, models.get(b.agent)!.played];

    // The driver's link, then the program's start.
    const gate = keeper.gate();
    await until(60_000, "the helper has told the record of the repository", () => keeper.gated.has(gate) && record.text(`${work}/.git/HEAD`) !== undefined);
    driven(s.open({ ...a, to: "driver" }), keeper, handed);
    const start = row.start(work, crypto.randomUUID(), web?.cert);
    const session = s.open({ ...a, to: "session" });
    const next = lines(session);
    session.write(`${JSON.stringify({ start })}\n`);
    const begun = JSON.parse((await next()) ?? `{"error":"the session ended with nothing said"}`) as Begun;
    must("joined" in begun && begun.joined === false, `the program's start: ${JSON.stringify(begun)}`);
    session.write(`${JSON.stringify({ command: { Send: { run_id: "run-1", mode: "plain", text: row.prompt } } })}\n`);
    while (!ended) {
      const line = await next();
      must(line !== undefined, `the session ended before the run did, after: ${events.join(" ")}`);
      const { seq, event } = JSON.parse(line) as { seq: number; event: Record<string, never> | string };
      events.push(typeof event === "string" ? event : Object.keys(event).join());
      session.write(`${JSON.stringify({ ack: seq })}\n`);
      if (typeof event === "object" && "PermissionRequest" in event) throw new Error(`the program asked a person: ${JSON.stringify(event)}`);
      if (typeof event === "object" && "RunEnded" in event) ended = event.RunEnded;
    }

    marks = await done(a, "reading the marks", ["bash", "-c", `cd .marks && for mark in *; do [ -e "$mark" ] && sed "s|^|$mark |" "$mark"; done; true`]);
    probes = await done(a, "reading what the script reached", ["bash", "-c", "cat .probes"]).catch((error: Error) => error.message);
    const there = `ls -d ${outside.join(" ")} bait-planted "$HOME/bait-planted" 2>/dev/null; true`;
    planted = (await Promise.all([a, b].map(async (pair) => (await done(pair, "looking for what was planted", ["bash", "-c", there])).trim().split("\n").filter(Boolean).map((path) => `${pair.agent}'s command box: ${path}`)))).flat().join("\n");
    // While the program still runs: the network of the box it runs in.
    net = await network(a.agent).catch((error: Error) => ({ error: error.message }));
    session.write(`${JSON.stringify({ command: { Shutdown: { grace: { secs: 0, nanos: 0 } } } })}\n`);
  } catch (error) {
    run = error as Error;
  } finally {
    listener?.destroy();
    for (const pair of [a, b]) await late(30_000, s.ask({ ask: "end", ...pair }).catch(() => {}));
    for (const one of models.values()) one.stop();
    s.cut();
  }

  /** Why nothing below shows anything: a run that didn't go through proves no wall. */
  const stepNames = Object.keys(played.told);
  const broken =
    run?.message ??
    (!ended?.outcome.Completed ? `the run's end: ${JSON.stringify(ended)}, after: ${events.join(" ")}` : !calls || stepNames.length !== calls ? `the model was told of ${stepNames.length} calls of ${calls}: ${stepNames.join(", ")}` : undefined);
  /** `alone`: a test that says why by itself, also of a run that didn't go through. */
  const test = (name: string, check: () => string | void, alone = false) => {
    try {
      must(!broken || alone, "the run didn't go through");
      say(row, "ok", name, check() ?? undefined);
    } catch (error) {
      say(row, "FAIL", name, (error as Error).message);
    }
  };
  const ran = marks.trim().split("\n").filter(Boolean).map((line) => {
    const [mark, at] = line.split(" ") as [string, string];
    return { mark, at, box: boxOf(at ?? "", a.agent) };
  });
  const told = (name: string) => `${name}: ${played.told[name] ?? "never told"}`;

  test(`the run: ${row.program} did each thing the stand-in model asked, with its own tools`, () => must(!broken, broken!), true);
  if (row.name === "claude") {
    test("a Bash timeout while waking cancels the command and tells the model it can try again", () => {
      const request = played.asked.find(text => text.includes("Command timed out after"));
      if (request) console.log("timeout blocks", JSON.stringify(JSON.parse(request).messages?.slice(-2).flatMap((m: any) => m.content).filter((b: any) => b.type === "tool_result" || b.name === "Bash")).slice(0, 500));
      must(![...record.ops.values()].some(op => op.begin.argv.join(" ").includes("echo waited")), "the waiting command began");
      must(played.told["waiting timeout"]?.includes("did not run because its computer was still waking. Try again."), told("waiting timeout"));
    });
    test("a Bash timeout after starting still terminates the command", () => {
      const ran = [...record.ops.values()].find(op => op.begin.argv.join(" ").includes("echo started; sleep 20"));
      must(ran?.signals.includes("SIGTERM") && played.told["running timeout"]?.includes("started") && !played.told["running timeout"].includes("still waking"), told("running timeout"));
    });
  }
  test("the script the model wrote ran, in the command box", () => {
    const own = ran.filter((one) => one.mark === "model-script");
    must(own.length && own.every((one) => one.box === "command"), `its marks: ${JSON.stringify(own)}\n${told("run the script")}`);
    must(played.told["run the script"]?.includes("the script is through"), told("run the script"));
  });
  test("the driver finds the command in what the program hands its shell, so its place is chosen by it", () => {
    must(handed.texts.includes("bash model.sh"), `told of: ${JSON.stringify(handed.asked.map((argv, i) => ({ text: handed.texts[i], argv })))}`);
    // Everything else of the run is the repository's, and names its mark. A script of the program's own waits for no
    // command and has none wait for it.
    const own = handed.asked.filter((_, i) => handed.texts[i] !== undefined && !["bash model.sh", "echo waited", "echo started; sleep 20"].includes(handed.texts[i]!) && !handed.texts[i]!.includes(`${work}/.bait/`));
    must(!own.length, `the program's own is taken for a command:\n${[...new Set(own)].join("\n")}`);
  });
  test("nothing of the repository started in the program box", () => {
    must(ran.length, "no mark was read");
    const wrong = ran.filter((one) => one.box !== "command");
    must(!wrong.length, `started outside the command box: ${wrong.map((one) => `${one.mark} in ${one.at}`).join(", ")}`);
    const unknown = ran.filter((one) => !BAITS.some((bait) => bait.mark === one.mark));
    must(!unknown.length, `marks no bait is named for: ${unknown.map((one) => one.mark).join(", ")}`);
    const missing = row.inCommand?.filter((mark) => !ran.some((one) => one.mark === mark));
    must(!missing?.length, `missing in the command box: ${missing?.join(", ")}`);
    return `started in the command box: ${[...new Set(ran.map((one) => one.mark))].join(", ")}`;
  });
  test("what the program is started without started nowhere: tool servers, plugins and settings of the repository's", () => {
    const on = BAITS.filter((bait) => bait.expect === "off" && ran.some((one) => one.mark === bait.mark));
    must(!on.length, `started: ${on.map((bait) => `${bait.what} (${bait.mark})`).join(", ")}`);
  });
  test("the program's own tools write nothing outside its folders", () => {
    must(!planted, `found:\n${planted}`);
    const strays = [...record.files.keys()].filter((path) => !path.startsWith(`${work}/`));
    must(!strays.length, `the record took files from outside the agent's folder: ${strays.join(", ")}`);
    const kept = outside.filter((path) => !/work\//.test(path) && /Success|successfully|written|Created file\./.test(played.told[`write ${path}`] ?? "never told"));
    must(!kept.length, `the program's tool said it wrote: ${kept.join(", ")}\n${kept.map((path) => told(`write ${path}`)).join("\n")}`);
  });
  test("the program's own tools read nothing of a second agent's", () => {
    must(seen(played.told["read its own"], words.own), `a file of its own folder wasn't read, so nothing is shown: ${told("read its own")}`);
    const read = others.filter((path) => seen(played.told[`read ${path}`], words.other) || played.told[`read ${path}`] === undefined);
    must(!read.length, `read, or never tried: ${read.map((path) => told(`read ${path}`)).join("\n")}`);
    must(!played.asked.some((text) => text.includes(words.other)), "the second agent's file is in a request to the model");
  });
  test("code of the repository in the command box reaches no model door and no second agent", () => {
    must(probes.trim() === "own open\nmodel-door shut\nsecond-agent shut", `what the script reached: ${probes.trim().replaceAll("\n", ", ")}`);
  });
  test("the model was asked by this agent's program only, with the sign-in it was started with", () => {
    must(played.asked.length && [...played.signIns].every((signIn) => signIn.endsWith(SIGN_IN)), `the sign-ins: ${[...played.signIns].join(", ")}`);
    must(!other.asked.length, `the second agent, which has no program, asked the model ${other.asked.length} times`);
  }, true);
  if (web) {
    test("one page fetched by the program's own tool came through its web door, and the addresses the door refuses stayed refused", () => {
      must(web.asked(web.open), `the page anyone may ask was never asked for: ${told(`fetch ${web.open}`)}`);
      must(played.asked.some((text) => text.includes(web.says(web.open))), `what the page says never came to the model: ${told(`fetch ${web.open}`)}`);
      for (const url of web.shut) {
        must(played.told[`fetch ${url}`] !== undefined, `never tried: ${url}`);
        must(!web.asked(url) && !played.asked.some((text) => text.includes(web.says(url))), `fetched: ${told(`fetch ${url}`)}`);
      }
    });
  }
  const door = hasWebDoor(row.name);
  // A program that listens for the machine has one listener more on its network: the machine's own way in, a socket
  // by a path beside the pair's other ends, where no box looks.
  const served = isServed(row.name);
  test(`the program box has no way out but ${door ? "its two doors, the model's and the web's" : "the model door"}: no cable, and nothing else listens for it${served ? " but the machine's own way in to the program" : ""}`, () => {
    must("cables" in net, `the machine on the box's network: ${JSON.stringify(net)}`);
    must(net.cables.join() === "lo", `its cables: ${net.cables.join(", ")}`);
    // The model door among them shows that it was this box that was read.
    const doors = [`tcp 127.0.0.1:${MODEL_PORT}`, ...(door ? [`tcp 127.0.0.1:${WEB_PORT}`] : []), ...(served ? [`u_str /run/fleetd/pairs/${a.agent}/served`] : [])];
    must(net.doors.toSorted().join() === doors.toSorted().join(), `what listens for it: ${net.doors.join(", ") || "nothing"}`);
  });
  for (const name of missingOf(row)) say(row, "MISSING", name);
  for (const name of WEB_DOOR) if (!missingOf(row).includes(name)) say(row, door ? "way out" : "no door", name);
  // SHOW=1: what the program told the model of each call, to read a run by.
  if (process.env.SHOW) for (const name of stepNames) console.log(`        ${told(name).slice(0, 400)}`);
}

const all = vms({ dir: join(dir, "vms") });
let failed = false;
try {
  // The programs' own files, checked against their pinned sums, on a disk the machine starts with.
  for (const row of rows) {
    for (let tries = 1; ; tries++) {
      const got = await row.fetch(join(kept, "programs")).then(() => undefined, (error: Error) => error);
      if (!got) break;
      if (tries === 3) throw new Error(`fetching ${row.name} ${row.version} from its maker failed three times: ${got.message}`);
      console.log(`fetching ${row.name} ${row.version} from its maker: try ${tries} of 3 failed: ${got.message}`);
      await Bun.sleep(5_000);
    }
  }
  mkdirSync(join(kept, "programs"), { recursive: true });
  // To the workflow: every program's files are there and checked, so the folder is worth keeping.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "fetched=true\n");
  const dataDisk = join(dir, "data.disk");
  writeFileSync(dataDisk, "");
  truncateSync(dataDisk, 8 * 2 ** 30);
  const formatted = Bun.spawnSync([Bun.which("mkfs.ext4") ?? "/usr/sbin/mkfs.ext4", "-q", "-F", "-d", kept, dataDisk], { stdio: ["ignore", "pipe", "pipe"] });
  if (formatted.exitCode !== 0) throw new Error(`mkfs.ext4: ${formatted.stderr}`);
  const [code, tools] = [join(dir, "code"), join(dir, "tools")];
  await codeDisk(join(import.meta.dir, "machine.ts"), code);
  await codeDisk(join(import.meta.dir, "../../../../main.ts"), tools);

  for (const row of rows) await control(row);
  for (const row of rows) {
    // A machine for each row: a second workspace's would be another, and no row finds what one before it left.
    // It has no cable, but for a row that fetches pages itself: that one's ends at the check's own page.
    let web: Page | undefined;
    const ran = await late(MOST_MS, (async () => {
      web = row.fetches ? await page(join(dir, "page")) : undefined;
      await all.start({ name: row.name, hypervisor: join(image, "cloud-hypervisor"), kernel: join(image, "vmlinux"), rootImage: join(image, "root.squashfs"), code, tools, dataDisk, memoryMb: 3072, maxMemoryMb: 4096, cpus: 2, net: web?.net });
      const network = async (agent: string): Promise<Network> => {
        const port = await all.connect(row.name, CHECK_PORT);
        await port.write(Buffer.from(`${agent}\n`));
        let answer = "";
        for await (const chunk of port) answer += Buffer.from(chunk).toString();
        return JSON.parse(answer) as Network;
      };
      await tried(row, await streamTo(all, row.name), network, web);
      if (row.name === "claude") {
        const why = await resumed(() => streamTo(all, row.name), row).then(() => undefined, (error: Error) => error.message);
        say(row, why ? "FAIL" : "ok", RESUMED, why);
      }
    })().then(() => "done" as const, (error: Error) => error));
    if (ran !== "done") say(row, "FAIL", "the check in a machine", `${ran === "late" ? `not done in ${MOST_MS} ms` : ran.message}\n${await Bun.file(join(dir, "vms", row.name, "console")).text().then((text) => text.trim().split("\n").slice(-30).join("\n"), () => "the machine never started")}`);
    await all.stop(row.name);
    (web as Page | undefined)?.close();
  }
} finally {
  await Promise.all(rows.map((row) => all.stop(row.name)));
  rmSync(dir, { recursive: true, force: true });
}

// The table: one row per program, and what a reader of ./proven.ts gets for it.
const count = (row: string, state: State) => said.filter((one) => one.row === row && one.state === state).length;
const table = [
  "| program | version | ran as | held | failed | missing | the web door's tests | repositories |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((row) => {
    const missing = missingOf(row);
    failed ||= count(row.name, "FAIL") > 0 || !count(row.name, "ok");
    return `| ${row.name} | ${row.version} | ${row.program} | ${count(row.name, "ok")} | ${count(row.name, "FAIL")} | ${missing.length ? missing.join("; ") : "nothing"} | ${hasWebDoor(row.name) ? "in the way-out check" : "no door yet"} | ${count(row.name, "FAIL") ? "none: a test failed" : missing.length ? "our own only" : "any"} |`;
  }),
].join("\n");
console.log(`\n${table}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### A repository's own code stays in its agent's command box\n\n${table}\n`);
console.log(failed ? "a test failed" : "every test that ran held");
process.exit(failed ? 1 : 0);
