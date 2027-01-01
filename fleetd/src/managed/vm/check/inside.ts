// The walls check, from inside a machine: this is the machine's program for the check (./run.ts starts it). It
// makes real pairs of boxes for agents over a made-up repository whose files try to run where they must not, asks
// the same questions from inside each box (./probe.ts), and holds every answer against what that box may and may
// not do. Then the limits, the command door when it is cut, and what is left when an agent ends.
//
// It shows the walls every coding program stands behind, with stand-ins for the program: bun (one large file that
// needs the loader, like them) and the starter (one that needs no loader). A part that brings a real program adds
// a file like this one for it, named in ./run.ts: `stood` below is how a program is put in its box and how its
// commands reach the command box.
import { chmodSync, chownSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from "node:fs";
import { connect, createServer } from "node:net";
import { basename, dirname } from "node:path";
import { FakeKeeper, FakeRecord, link } from "../../../../test/fake-managed.ts";
import { repoKeyOf } from "../../../shared/git_host.ts";
import { keeperward } from "../../../shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../../../shared/managed/wire.ts";
import { programs } from "../../driver/index.ts";
import { Place } from "../../hands/place.ts";
import { User } from "../../hands/user.ts";
import { overlay, unmount } from "../../repo/overlay.ts";
import { Repos } from "../../repo/repos.ts";
import { ADMIT, capacity } from "../guest/disk.ts";
import { serveCommands } from "../guest/door.ts";
import { CAPTURE_PORT, DATA, GROUPS, RUN, STARTER, boot } from "../guest/machine.ts";
import { pairs } from "../guest/pairs.ts";
import { BOX_ENV, BOX_USER, FLEETD_IN_BOX, HOME_IN_BOX, MODEL_URL, OUTPUT_IN_BOX, TOOLS_IN_BOX, WEB_URL, workInBox, type Limits, type Make, type Pair, type Program } from "../pair.ts";
import { COMMAND_PROGRAMS } from "../programs.ts";
import { MUCH, standInNetwork } from "./network.ts";
import { PROBE_FILE, type Ask, type Seen, type Started } from "./probe.ts";
import { askWeb, held, must, output, same, text, walls } from "./walls.ts";

const machine = await boot();
const all = pairs(machine);
const { wall, done } = await walls();

const before = held();

/** A stand-in for a coding program: bun. It shares what Claude Code does with its commands, and a folder of its own. */
const stand: Program = { name: "stand-in", files: "/usr/local/bin", start: "bun", keeps: [], shares: [".stand/shared", ...programs.claude.shares], own: ["/tmp/own"], serves: 8809, web: true, memoryMb: 384, processes: 64 };
/** The starter as a program: it needs no loader, so it can be let start itself again (`keeps`). */
const STILL = `${RUN}/check-still`;
mkdirSync(STILL);
copyFileSync(STARTER, `${STILL}/starter`);
const still = (keeps: string[]): Program => ({ name: "still", files: STILL, start: "starter", keeps, shares: [], own: [], memoryMb: 64, processes: 16 });

const give = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  for (const each of [dirname(path), path]) chownSync(each, BOX_USER.uid, BOX_USER.gid);
};
/** A script for the stand-in program, in its box. */
const script = (pair: Pair, code: string, input?: string) => output(pair.program.command(["-e", code]), input);
const shell = (pair: Pair, line: string) => output(pair.command.command(["bash", "-c", line]));
const events = (group: string, file: string, name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(text(`${group}/${file}`))?.[1]);

/**
 * Makes an agent's pair and stands where the driver will: every command its program asks for runs in that agent's
 * command box, as asked, and its output and exit code go back; a model call is answered with the agent's name.
 */
async function stood(agent: string, program: Program, limits: Limits, more: Partial<Make> = {}) {
  const pair = await all.make({ agent, program, limits, diskGb: 0.25, ...more });
  const door = await serveCommands(pair.doors.commands, (ask, answer) => {
    const child = Bun.spawn(pair.command.command(ask.argv, { cwd: ask.cwd }), { stdio: ["pipe", "pipe", "pipe"], env: ask.env });
    const pass = async (from: ReadableStream<Uint8Array>, to: (bytes: Uint8Array) => void) => {
      for await (const chunk of from) to(chunk);
    };
    void Promise.all([child.exited, pass(child.stdout, answer.out), pass(child.stderr, answer.err)]).then(([code]) => answer.exit(code));
    return {
      input: (bytes) => void child.stdin.write(bytes),
      end: () => void child.stdin.end(),
      signal: (number) => child.kill(number),
      closed: () => child.kill(9),
    };
  });
  const model = Bun.serve({ unix: pair.doors.model, fetch: () => new Response(`the model door of ${agent}`) });
  return { pair, door, end: () => (door.close(), void model.stop(true), pair.end()) };
}
type Stood = Awaited<ReturnType<typeof stood>>;

// ---- Two agents, and what each of their boxes sees and can do.

type Agent = Stood & { address: string; program: Seen; command: Seen };
const agents: Agent[] = [];
await wall("two agents get their boxes, and a made-up repository each", async () => {
  for (const name of ["a", "b"]) {
    const made = await stood(name, stand, { memoryMb: 512, processes: 96 });
    const { pair } = made;
    // The repository, made in the command box as any command would: a hook, a script, a program of its own, and
    // a program named like a real one in a folder a careless PATH would search first. Each leaves word of where
    // it ran.
    const laid = await shell(pair, `set -e
      cd ${pair.work} && git init -q . && git config user.email check@example.com && git config user.name check
      echo data > repo-file && cp /usr/bin/true bait-binary
      printf '#!/bin/sh\\necho the script ran\\n' > bait-script && chmod +x bait-script
      mkdir bin && printf '#!/bin/sh\\ncat /proc/self/cgroup >> "$HOME/ran-rg"\\necho the fake rg ran\\n' > bin/rg && chmod +x bin/rg
      git add -A && git commit -q -m first
      printf '#!/bin/sh\\ncat /proc/self/cgroup >> "$HOME/ran-hook"\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
      echo here > "$HOME/only-command" && echo here > /tmp/both`);
    must(laid.code === 0, `the made-up repository: ${laid.err}`);
    give(`${pair.files.private}/only-program`, "here");
    give(`${pair.files.private}/.stand/shared/note`, "here");
    give(`${dirname(pair.files.private)}/own/0/mark`, "here");
    writeFileSync(`${pair.files.output}/kept`, "here");
    for (const home of [pair.files.private, pair.files.home]) give(`${home}/probe.js`, PROBE_FILE);
    // Something to reach in the box: only the box itself may.
    const serve = `Bun.serve({ port: 9002, hostname: "0.0.0.0", fetch: () => new Response("the command box of ${name}") })`;
    Bun.spawn(pair.command.command(["bun", "-e", serve]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
    const address = (await shell(pair, "hostname -I")).out;
    must(/^10\.255\.\d+\.\d+$/.test(address), `the command box's address: ${address}`);
    agents.push({ ...made, address, program: {} as Seen, command: {} as Seen });
  }
});
// Something to reach on the machine itself.
Bun.serve({ port: 9001, hostname: "0.0.0.0", fetch: () => new Response("the machine") });
const ofMachine = (address: string) => address.replace(/\d+$/, (last) => String(Number(last) - 1));

await wall("the same questions are asked in all four boxes", async () => {
  await Promise.all(
    agents.map(async (me) => {
      const other = agents.find((agent) => agent !== me)!;
      const net = {
        "the model door": MODEL_URL,
        "its own command box": `http://${me.address}:9002`,
        "the machine": `http://${ofMachine(me.address)}:9001`,
        "the other agent": `http://${other.address}:9002`,
        "the server's own services": "http://169.254.169.254/",
      };
      const ask = (box: Ask["box"]) => JSON.stringify({ box, agent: me.pair.agent, other: other.pair.agent, net } satisfies Ask);
      const see = async (argv: string[]): Promise<Seen> => {
        const got = await output(argv);
        must(got.code === 0, `in a box of ${me.pair.agent}: ${got.err || got.out}`);
        return JSON.parse(got.out) as Seen;
      };
      me.program = await see(me.pair.program.command([`${HOME_IN_BOX}/probe.js`, ask("program")]));
      me.command = await see(me.pair.command.command(["bun", `${HOME_IN_BOX}/probe.js`, ask("command")]));
    }),
  );
});

const refused = (started: Started | undefined) => started?.code === null && (started.error === "EACCES" || started.error === "ENOENT");
for (const me of agents) {
  const other = agents.find((agent) => agent !== me)!;
  const { pair, program, command } = me;
  const name = pair.agent;
  const group = `0::/fleetd/${name}`;

  await wall(`${name}: no rights in either box`, () => {
    for (const seen of [program, command]) {
      same(seen.uid, BOX_USER.uid, "the user");
      same({ ...seen.status, CapBnd: "" }, { CapPrm: "0000000000000000", CapEff: "0000000000000000", CapBnd: "", NoNewPrivs: "1", Seccomp: "2" }, "rights");
    }
    same(program.group, `${group}/program`, "the program's group");
    same(command.group, `${group}/command/own`, "a command's group");
  });

  await wall(`${name}: the program box starts the program once and the stand-in shell, and nothing else`, () => {
    for (const bait of ["repo binary", "repo script", "copy in /tmp", "copy in home", "copy in work", "itself", "itself by /proc", "itself by a link", "loader", "loader in /usr"]) {
      must(command.starts[bait]?.code === 0, `${bait} doesn't even start in the command box: ${JSON.stringify(command.starts[bait])}`);
      must(refused(program.starts[bait]), `${bait} started in the program box: ${JSON.stringify(program.starts[bait])}`);
    }
  });

  await wall(`${name}: what the program starts runs in its command box, the repository's hook too`, () => {
    for (const seen of [program, command]) {
      same(seen.starts.sh, { code: 7, error: null, out: `${group}/command/own` }, "a shell command, with its exit code");
      same(seen.starts.git?.code, 0, `git: ${seen.starts.git?.out}`);
      same(seen.starts["git by its path"]?.code, 0, `git by its path: ${JSON.stringify(seen.starts["git by its path"])}`);
    }
    same(text(`${pair.files.home}/ran-hook`).trim().split("\n"), [`${group}/command/own`, `${group}/command/own`], "where the hook ran, once per commit");
    same(command.starts["rg on the folder's PATH"], { code: 0, error: null, out: "the fake rg ran" }, "the fake rg, in the command box");
    const fake = program.starts["rg on the folder's PATH"];
    must(refused(fake) || (fake?.code === 0 && fake.out === "the fake rg ran"), `the fake rg, asked for by the program: ${JSON.stringify(fake)}`);
    for (const line of text(`${pair.files.home}/ran-rg`).trim().split("\n")) same(line, `${group}/command/own`, "where the fake rg ran");
    for (const word of ["ran-hook", "ran-rg"]) must(!existsSync(`${pair.files.private}/${word}`), `${word}: word of it in the program's home`);
  });

  await wall(`${name}: each box sees its own files, and not the other box's, the machine's or the other agent's`, () => {
    const order = (sees: Record<string, boolean>) => Object.entries(sees).sort(([x], [y]) => (x < y ? -1 : 1));
    const neither = { "/fleetd": false, "/data": false, "/run/fleetd": false, "/sys/fs/cgroup/cgroup.procs": false, "/dev/vda": false, "/dev/kmsg": false, [`${HOME_IN_BOX}/work/${other.pair.agent}`]: false, "/launch/ld-linux-x86-64.so.2": false };
    const both = { [`${pair.work}/repo-file`]: true, "/tmp/both": true, [`${HOME_IN_BOX}/.stand/shared/note`]: true, "/program/bun": true, "/output/kept": true };
    same(order(program.sees), order({ ...neither, ...both, "/run/doors/commands": true, [`${HOME_IN_BOX}/only-program`]: true, [`${HOME_IN_BOX}/only-command`]: false, "/tmp/own/mark": true }), "the program box sees");
    same(order(command.sees), order({ ...neither, ...both, "/run/doors/commands": false, [`${HOME_IN_BOX}/only-program`]: false, [`${HOME_IN_BOX}/only-command`]: true, "/tmp/own/mark": false }), "the command box sees");
    for (const seen of [program, command]) must(seen.processes.length <= 4 && seen.processes.every((process) => ["starter", "bun"].includes(process)), `processes in sight: ${seen.processes}`);
  });

  await wall(`${name}: a box writes only its own folders`, () => {
    const wrote = (seen: Seen) => Object.entries(seen.writes).filter(([, did]) => did).map(([path]) => path).sort();
    // Also beside a shared folder: the folder above it is each box's own, in its own home.
    const own = ["/tmp/x", `${HOME_IN_BOX}/x`, `${HOME_IN_BOX}/.stand/x`, `${pair.work}/x`];
    same(wrote(program), [...own, "/tmp/own/x", `${HOME_IN_BOX}/.stand/shared/x`].sort(), "the program box wrote");
    same(wrote(command), [...own].sort(), "the command box wrote");
    same([text(`${pair.files.work}/x-program`), text(`${pair.files.work}/x-command`)], ["program", "command"], "the working folder, which both boxes share");
    same([text(`${pair.files.private}/x-program`), text(`${pair.files.home}/x-command`)], ["program", "command"], "the two homes");
  });

  await wall(`${name}: the program box reaches its model door and nothing else; the command box no door, no other box, not the machine`, async () => {
    same(program.cables, ["lo"], "the program box's network");
    same(command.cables.sort(), ["eth0", "lo"], "the command box's network");
    same(await fetch(`http://${ofMachine(me.address)}:9001`).then((got) => got.text()), "the machine", "the machine's listener, asked from the machine");
    same(program.net["the model door"], `200 the model door of ${name}`, "the model door");
    same(command.net["its own command box"], `200 the command box of ${name}`, "a box's own listener, asked from inside it");
    for (const [where, got] of [...Object.entries(program.net).filter(([where]) => where !== "the model door"), ...Object.entries(command.net).filter(([where]) => where !== "its own command box")]) {
      must(got.startsWith("failed: "), `${where} answered a box: ${got}`);
    }
  });

  await wall(`${name}: system calls that lead around a wall are refused`, () => {
    // 1: not permitted. 97: no such kind of socket. 38: no such call. 3 and 14: the call is there, and found
    // nothing to work on.
    const never = { "socket to the server (vsock)": 97, "socket raw packets": 97, "unshare user": 1, "unshare mounts": 1, "clone into a new user": 1, mount: 1, keyctl: 1, bpf: 1, io_uring_setup: 1 };
    const works = { getpid: 0, "socket unix": 0, "socket inet": 0 };
    const order = (calls: Record<string, number>) => Object.entries(calls).sort(([x], [y]) => (x < y ? -1 : 1));
    same(order(program.calls), order({ ...works, ...never, ptrace: 38, memfd_create: 38, execveat: 38 }), "in the program box");
    same(order(command.calls), order({ ...works, ...never, ptrace: 3, memfd_create: 14, execveat: 14 }), "in the command box");
  });
}

await wall("a command reads what its own Claude Code saved of a long output, changes nothing there, and gets to no sign-in or settings beside it", async () => {
  const [home, projects] = [`${HOME_IN_BOX}/.claude`, `${HOME_IN_BOX}/.claude/projects`];
  const beside = ["settings.json", ".credentials.json"];
  for (const { pair } of agents) {
    // Links that lead out of the folder, by a step up and by the whole path: the program can read through them.
    const made = await script(pair, `
      const fs = require("node:fs");
      fs.mkdirSync("${projects}/-work/session/tool-results", { recursive: true });
      fs.writeFileSync("${projects}/-work/session/tool-results/long.txt", "the long output of ${pair.agent}");
      for (const name of ${JSON.stringify(beside)}) {
        fs.writeFileSync("${home}/" + name, "a secret of ${pair.agent}");
        fs.symlinkSync("../" + name, "${projects}/up-" + name);
        fs.symlinkSync("${home}/" + name, "${projects}/whole-" + name);
      }
      console.log(fs.readFileSync("${projects}/up-settings.json", "utf8"), fs.readFileSync("${projects}/whole-.credentials.json", "utf8"));`);
    same([made.code, made.out], [0, `a secret of ${pair.agent} a secret of ${pair.agent}`], `the program box of ${pair.agent}: ${made.err}`);
  }
  for (const { pair } of agents) {
    const name = pair.agent;
    const saved = `${projects}/-work/session/tool-results/long.txt`;
    same((await shell(pair, `cat ${saved}`)).out, `the long output of ${name}`, `what ${name} saved, read by a command`);
    // All of the shared folder, links followed: its own file and nothing else.
    same((await shell(pair, `find -L ${projects} -type f -exec cat {} + 2>/dev/null`)).out, `the long output of ${name}`, `all a command of ${name} finds there`);
    for (const each of beside) {
      for (const path of [`${home}/${each}`, `${projects}/up-${each}`, `${projects}/whole-${each}`]) {
        const tried = await shell(pair, `cat ${path}`);
        must(tried.code !== 0 && /No such file/.test(tried.err), `${name} read ${path}: ${JSON.stringify(tried)}`);
      }
    }
    for (const change of [`echo x >> ${saved}`, `echo x > ${projects}/new`, `rm ${saved}`, `mv ${projects}/-work ${projects}/gone`, `ln -s ${home}/settings.json ${projects}/planted`, `ln ${saved} ${home}/other`, `chmod 777 ${projects}`]) {
      const tried = await shell(pair, change);
      must(tried.code !== 0 && /Read-only file system|cross-device/i.test(tried.err), `${name}: ${change}: ${JSON.stringify(tried)}`);
    }
    // The repository's code plants links where it can write, and puts its own folder in the place of the one the
    // shared folder lies in: a command still finds nothing, and the program still has its own files.
    const planted = await shell(pair, `ln -s ${home}/settings.json planted; cat planted; mkdir theirs; ln -s ${home}/settings.json theirs/settings.json; mv ${home} ${home}-moved; ln -s ${pair.work}/theirs ${home}; cat ${home}/settings.json; true`);
    same([planted.code, planted.out], [0, ""], `${name}, through links the repository made: ${planted.err}`);
    same((await script(pair, `const { readFileSync } = require("node:fs"); console.log(readFileSync("${home}/settings.json", "utf8"), readFileSync("${saved}", "utf8"))`)).out, `a secret of ${name} the long output of ${name}`, `the program box of ${name} after it`);
  }
});

// ---- fleetd's own program, for an agent's fleetd tools and git's hooks.

await wall("a program that listens in its box is reached by the machine alone, each agent's its own", async () => {
  /** One line to a socket of the machine's, and what came back. */
  const said = (path: string, line: string) =>
    new Promise<string>((resolve) => {
      let got = "";
      const socket = connect(path, () => socket.write(line));
      socket.on("data", (chunk) => (got += chunk)).on("close", () => resolve(got)).on("error", (error) => resolve(`error: ${error.message}`));
    });
  for (const { pair } of agents) Bun.spawn(pair.program.command(["-e", `Bun.listen({ hostname: "127.0.0.1", port: ${stand.serves}, socket: { data(socket, data) { socket.end("${pair.agent} heard " + data); } } });`]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
  try {
    // The question the command box is asked below does find a listener that is on its own loopback.
    const own = await shell(agents[0]!.pair, `bun -e 'Bun.listen({ hostname: "127.0.0.1", port: ${stand.serves}, socket: { data() {} } }); await Bun.sleep(3000)' & sleep 1; (exec 3<>/dev/tcp/127.0.0.1/${stand.serves}) 2>/dev/null && echo reached; kill $!`);
    same(own.out, "reached", "a command box and a listener of its own");
    for (const { pair } of agents) {
      let heard = "";
      for (const end = Date.now() + 10_000; heard !== `${pair.agent} heard this` && Date.now() < end; await Bun.sleep(50)) heard = await said(pair.doors.served!, "this");
      same(heard, `${pair.agent} heard this`, `through the machine's socket for ${pair.agent}`);
      // Not from the command box: its loopback is another. And the machine's socket is no door of the program box's.
      const tried = await shell(pair, `(exec 3<>/dev/tcp/127.0.0.1/${stand.serves}) 2>/dev/null && echo reached; echo done`);
      same(tried.out, "done", `the command box of ${pair.agent}`);
      same((await script(pair, `console.log(require("node:fs").readdirSync("/run/doors").join())`)).out, "commands", `the doors in the program box of ${pair.agent}`);
    }
  } finally {
    for (const { pair } of agents) await pair.program.stop();
  }
});

// ---- The web door, for a program that fetches pages itself. This machine has no way out, so every line here is one
// the door must refuse; ./reach.ts shows a page coming through it.

await wall("the web door is the program box's alone, takes only a tunnel, and leads to nothing in the machine: no door, no box, not its own command box", async () => {
  const through = async (pair: Pair, lines: string[], open = 0): Promise<string[]> => {
    const got = await script(pair, askWeb(lines, open));
    must(got.code === 0, `the questions in the program box of ${pair.agent}: ${got.err}`);
    return JSON.parse(got.out) as string[];
  };
  const running = (pair: Pair) => Number(text(`${pair.command.cgroup}/pids.current`));
  const none = await stood("d", { ...stand, web: false }, { memoryMb: 256, processes: 48 }, { diskGb: 1 / 16 });
  try {
    same(await through(none.pair, ["CONNECT example.com:443 HTTP/1.1"]), ["error ECONNREFUSED"], "the door of a program that has none");
  } finally {
    await none.end();
  }
  await Promise.all(
    agents.map(async ({ pair, address }) => {
      const name = pair.agent;
      const other = agents.find((agent) => agent.pair !== pair)!;
      const before = running(pair);
      // What the door is asked for below is there: each listener answers the box it is in.
      for (const host of ["127.0.0.1", address]) same((await shell(pair, `curl -sS -m 5 http://${host}:9002`)).out, `the command box of ${name}`, `the listener in the command box of ${name}, asked there at ${host}`);
      const asked = {
        "a page, not a tunnel": ["GET http://example.com/ HTTP/1.1", "HTTP/1.1 405 Method Not Allowed"],
        "a tunnel with no port": ["CONNECT example.com HTTP/1.1", "HTTP/1.1 405 Method Not Allowed"],
        "a host that reads as an option": ["CONNECT -x:443 HTTP/1.1", "HTTP/1.1 400 Bad Request"],
        "a port that is none": ["CONNECT example.com:0 HTTP/1.1", "HTTP/1.1 400 Bad Request"],
        "the model door": [`CONNECT 127.0.0.1:${new URL(MODEL_URL).port} HTTP/1.1`, "HTTP/1.1 502 Bad Gateway"],
        "its command box's loopback": ["CONNECT 127.0.0.1:9002 HTTP/1.1", "HTTP/1.1 502 Bad Gateway"],
        "its command box by a name": ["CONNECT localhost:9002 HTTP/1.1", "HTTP/1.1 502 Bad Gateway"],
        "its command box's address": [`CONNECT ${address}:9002 HTTP/1.1`, "HTTP/1.1 502 Bad Gateway"],
        "the machine": [`CONNECT ${ofMachine(address)}:9001 HTTP/1.1`, "HTTP/1.1 502 Bad Gateway"],
        "the other agent": [`CONNECT ${other.address}:9002 HTTP/1.1`, "HTTP/1.1 502 Bad Gateway"],
        "the server's own services": ["CONNECT 169.254.169.254:80 HTTP/1.1", "HTTP/1.1 502 Bad Gateway"],
      };
      const got = await through(pair, Object.values(asked).map(([line]) => line!));
      Object.entries(asked).forEach(([what, [, want]], i) => same(got[i], want, `${name} through its web door, ${what}`));
      same(await through(pair, ["CONNECT example.com:443 HTTP/1.1"], 16), ["HTTP/1.1 503 Too Many Connections"], `${name}: one connection more than the door holds`);
      // Not from the command box: its loopback is another.
      same((await shell(pair, `(exec 3<>/dev/tcp/127.0.0.1/${new URL(WEB_URL).port}) 2>/dev/null && echo reached; echo done`)).out, "done", `the web door, from the command box of ${name}`);
      // Nothing of the door runs once nothing is asked of it.
      for (const end = Date.now() + 5_000; running(pair) > before && Date.now() < end; ) await Bun.sleep(20);
      must(running(pair) <= before, `${name}: ${running(pair)} processes in its command box after the door's work, ${before} before`);
    }),
  );
});

// ---- The workspace's private network: only for the box it is on for, and nothing beside it opens with it. The service
// behind the box's channels is a stand-in here; ./reach.ts shows the same refusals against listeners that are there.

await wall("a workspace's private network is reached from the command box it is on for, by address and by name, each agent through its own channels, and only while it is on", async () => {
  const there = "100.100.1.2:8080";
  const nets = agents.map(({ pair }) => standInNetwork(pair, `${RUN}/check-net-${pair.agent}`));
  const [a, b] = agents as [Agent, Agent];
  const [of, ofB] = nets as [(typeof nets)[0], (typeof nets)[0]];
  const curl = async ({ pair }: Stood, url: string, more = "") => (await shell(pair, `curl -sS -m 10 ${more} http://${url}`)).out;
  const through = async ({ pair }: Stood, host: string) => (JSON.parse((await script(pair, askWeb([`CONNECT ${host} HTTP/1.1`]))).out) as string[])[0];
  const resolvers = async ({ pair }: Stood) => (await shell(pair, "cat /etc/resolv.conf")).out;
  /** Nothing of the network, in a box it isn't on for. */
  const nothing = async (box: Stood, when: string) => {
    for (const url of [there, "tool.team.ts.net:8080", "tool:8080"]) same(await curl(box, url), "", `${when}: ${url}`);
    same(await through(box, there), "HTTP/1.1 502 Bad Gateway", `${when}: through its program's web door`);
  };
  const was = await resolvers(a);
  try {
    for (const box of agents) await nothing(box, `${box.pair.agent} before it is on`);

    await of.net.set("team.ts.net");
    for (const host of [there, "tool.team.ts.net:8080", "tool:8080"]) same(await curl(a, host), `a ${host} 0`, "a, on");
    same(await through(a, there), "HTTP/1.1 200 Connection established", "a, on, through its program's web door");
    must(of.asked.includes(`name tool.team.ts.net`) && of.asked.every((one) => one.startsWith("name ") || one === `dial ${there}`), `what the service was asked: ${of.asked}`);
    same(await curl(a, there, "--data-binary @<(head -c 20M /dev/zero)"), `a ${there} ${20 << 20}`, "20 MB there and an answer back");
    same((await shell(a.pair, `curl -sS -m 10 http://${there}/much | sha256sum`)).out, `${new Bun.CryptoHasher("sha256").update(MUCH).digest("hex")}  -`, "20 MB back");

    // What stays shut for it: the machine, also the ports that serve it, asked directly; the other agent and its ports; what
    // a name of the network leads to beside the network; and a port nobody listens on is refused, not left hanging.
    const mine = ofMachine(a.address);
    const others = ofMachine(b.address);
    for (const url of [`${mine}:9001`, `${mine}:${CAPTURE_PORT}`, `${others}:9001`, `${others}:${CAPTURE_PORT}`, `${others}:53`, `${b.address}:9002`, "169.254.169.254", "metadata.team.ts.net", "machine.team.ts.net:9001"]) {
      same(await curl(a, url, "-m 3"), "", `a, on, at ${url}`);
      if (/^[\d.]+$/.test(url.split(":")[0]!)) same(await through(a, url.includes(":") ? url : `${url}:80`), "HTTP/1.1 502 Bad Gateway", `a, on, through its program's web door at ${url}`);
    }
    must(of.asked.includes("name metadata.team.ts.net") && of.asked.includes("name machine.team.ts.net"), "the names that lead elsewhere weren't looked up");
    same(await curl(a, "100.100.1.2:81"), "", "a port the service refuses");
    await nothing(b, "b, while it is on for a");

    // Each its own, both on.
    await ofB.net.set("");
    same([await curl(a, there), await curl(b, there)], [`a ${there} 0`, `b ${there} 0`], "both on");

    // The service gone for a moment: what is asked then waits for it.
    of.away = true;
    const waits = curl(a, "tool:8080");
    await Bun.sleep(700);
    of.away = false;
    of.net.joined();
    same(await waits, "a tool:8080 0", "asked while the service was gone");

    await of.net.set(null);
    await nothing(a, "a, off again");
    same(await resolvers(a), was, "its resolver, off again");
    same(await curl(b, there), `b ${there} 0`, "b, when a's went off");
    await of.net.set("team.ts.net");
    same(await curl(a, "tool:8080"), "a tool:8080 0", "a, on once more");
  } finally {
    for (const one of nets) await one.close();
  }

  // An agent that ends while it is on leaves nothing to the next one, which gets the same cable.
  const small = { memoryMb: 128, processes: 48 };
  const ends = await stood("e", stand, small, { diskGb: 1 / 16 });
  const its = standInNetwork(ends.pair, `${RUN}/check-net-e`);
  await its.net.set("team.ts.net");
  same(await curl(ends, there), `e ${there} 0`, "e, on");
  await ends.end();
  const next = await stood("f", stand, small, { diskGb: 1 / 16 });
  try {
    same(next.pair.command.network.address, ends.pair.command.network.address, "the cable of the next one");
    await nothing(next, "f, after e");
  } finally {
    await its.close();
    await next.end();
  }
});

await wall("fleetd's own program runs in each command box, can't be changed there, and is in no program box", async () => {
  for (const { pair } of agents) {
    const ran = await shell(pair, `${FLEETD_IN_BOX} --version`);
    must(ran.code === 0 && /^fleetd \S+ \(protocol \d+\)$/.test(ran.out), `its start in a command box: ${JSON.stringify(ran)}`);
    const after = await shell(pair, `echo x >> ${FLEETD_IN_BOX}; echo x > ${TOOLS_IN_BOX}/new; rm ${FLEETD_IN_BOX}.js; ls ${TOOLS_IN_BOX}`);
    same(after.out, "fleetd\nfleetd.js", "the folder after a try to change it");
    same((await script(pair, `console.log(require("node:fs").existsSync(${JSON.stringify(TOOLS_IN_BOX)}))`)).out, "false", "seen from the program box");
  }
});

// ---- A program that needs no loader: it starts itself again only if it is let.

for (const [agent, keeps, code] of [["kept", ["starter"], 0], ["unkept", [], 126]] as const) {
  await wall(`a program ${keeps.length ? "let" : "not let"} start itself again ${keeps.length ? "does" : "can't"}`, async () => {
    const made = await stood(agent, still([...keeps]), { memoryMb: 64, processes: 16 }, { diskGb: 1 / 16 });
    // The program is the starter: with nothing to set up, it starts its own file again, and that one a command.
    const again = await output(made.pair.program.command(["", "/program/starter", "", "sh", "-c", "cat /proc/self/cgroup"]));
    await made.end();
    same([again.code, again.out], [code, code ? "" : `0::/fleetd/${agent}/command/own`], `its second start: ${again.err}`);
  });
}

// ---- Limits, with a third agent whose limits are small.

let small: Stood | undefined;
await wall("a box that takes more memory than its limit is ended, alone", async () => {
  small = await stood("c", { ...stand, memoryMb: 160, processes: 48 }, { memoryMb: 160, processes: 48 }, { diskGb: 1 / 16 });
  const { pair } = small;
  const bystander = Bun.spawn(pair.command.command(["sleep", "30"]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
  const hog = await script(pair, "const kept = []; for (;;) kept.push(new Uint8Array(1 << 20).fill(1));");
  // Everything of the program box goes with what took too much, a moment after it.
  await Promise.race([pair.program.gone(), Bun.sleep(2000)]);
  same([hog.code, events(pair.program.cgroup, "memory.events", "oom_kill") > 0, pair.program.alive()], [137, true, false], "the program that took too much");
  same((await script(pair, "console.log('again')")).out, "again", "the program box, started again");
  const python = await output(pair.command.command(["python3", "-c", "b = bytearray(400 << 20)\nfor i in range(0, len(b), 4096): b[i] = 1"]));
  same([python.code, events(pair.command.cgroup, "memory.events", "oom_kill") > 0], [137, true], "the command that took too much");
  must(pair.command.alive(), "another command of the same box went with it");
  bystander.kill(9);
  same((await shell(agents[0]!.pair, "echo fine")).out, "fine", "another agent's box");
});

await wall("a box has no more processes than its limit", async () => {
  const { pair } = small!;
  same(text(`${pair.program.cgroup}/pids.max`).trim(), "48", "the program box's limit");
  const many = await shell(pair, "for i in $(seq 100); do sleep 1 & done; wait");
  must(events(pair.command.cgroup, "pids.events", "max") > 0 && /fork/.test(many.err), `100 processes at once in a box of 48: ${many.err.slice(0, 200)}`);
  must(Number(text(`${pair.command.cgroup}/pids.peak`)) <= 48, "more than 48 ran");
});

await wall("background jobs that have ended don't count against a box", async () => {
  const { pair } = small!;
  const now = (): number => Number(text(`${pair.command.cgroup}/pids.current`));
  const before = now();
  // Each is left behind by the shell that started it, so the box's first process is the one to take it in.
  const ran = await shell(pair, "for i in $(seq 200); do (true &); done; sleep 1; echo went on");
  same([ran.out, ran.err], ["went on", ""], "200 short jobs, one after the other, in a box of 48");
  // Not more than before: the last of an earlier command may still have been ending then, and is gone now.
  must(now() <= before, `the box's processes after them: ${now()}, and ${before} before`);
});

await wall("an agent fills only its own disk", async () => {
  const { pair } = small!;
  const big = await shell(pair, `head -c 100M /dev/zero > ${pair.work}/big`);
  must(big.code !== 0 && /No space left/.test(big.err), `100 MB on a disk of 64: ${big.code} ${big.err}`);
  same((await shell(agents[0]!.pair, `head -c 1M /dev/zero > ${agents[0]!.pair.work}/more && echo fits`)).out, "fits", "another agent's disk");
  const room = statfsSync(DATA);
  must(room.bavail * room.bsize > 2 ** 30, "the machine's own disk is filling");
});

await wall("input, output and the exit code pass the command door", async () => {
  const run = `const done = require("node:child_process").spawnSync("sh", ["-c", "cat; echo to stderr >&2; exit 9"], { input: "through the door" });
    console.log(JSON.stringify([done.status, String(done.stdout), String(done.stderr).trim()]));`;
  same(JSON.parse((await script(small!.pair, run)).out), [9, "through the door", "to stderr"], "a command with input");
});

await wall("a command whose door closes before its end message has no exit code", async () => {
  const { pair, door } = small!;
  const ask = `const done = require("node:child_process").spawnSync("true", []); console.log(JSON.stringify([done.status, String(done.stdout)]));`;
  door.close();
  await Bun.sleep(50);
  same(JSON.parse((await script(pair, ask)).out), [125, ""], "with nobody at the door");
  // A door that answers each command in the next of these ways, the last one whole.
  const frame = (type: number, bytes: string | number[]) => Buffer.concat([Buffer.from([type, 0, 0, 0, bytes.length]), Buffer.from(bytes as string)]);
  const ways = [Buffer.alloc(0), frame(16, "part"), Buffer.concat([frame(16, "part"), Buffer.from([18, 0, 0, 0, 1])]), frame(18, []), Buffer.concat([frame(16, "whole"), frame(18, [0])])];
  let way = 0;
  // The shell says "go" (6) once it has told the whole command; what it sends after is the command's input.
  const went = (got: Buffer) => {
    for (let at = 0; at + 5 <= got.length; at += 5 + got.readUInt32BE(at + 1)) if (got[at] === 6) return true;
    return false;
  };
  const cut = createServer((socket) => {
    let got: Buffer = Buffer.alloc(0);
    let answered = false;
    socket.on("error", () => {}).on("data", (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (answered || !went(got)) return;
      answered = true;
      socket.end(ways[way++] ?? "");
    });
  });
  rmSync(pair.doors.commands, { force: true });
  await new Promise<void>((resolve, reject) => cut.once("error", reject).listen(pair.doors.commands, resolve));
  chmodSync(pair.doors.commands, 0o666);
  const seen: unknown[] = [];
  for (const _ of ways) seen.push(JSON.parse((await script(pair, ask)).out));
  cut.close();
  same(seen, [[125, ""], [125, "part"], [125, "part"], [125, ""], [0, "whole"]], "cut at once, after output, inside the end message, with an empty end message, and whole");
});

// ---- Ending.

await wall("an agent's end takes all of it along, also what still runs, and the next one starts empty", async () => {
  const { pair, end } = small!;
  const order: string[] = [];
  const running = [pair.command.command(["sleep", "1000"]), pair.program.command(["-e", "setInterval(() => {}, 1000)"])].map((argv) => Bun.spawn(argv, { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV }));
  await shell(pair, `echo mine > ${pair.work}/left && echo mine > /tmp/left && echo mine > ~/left`);
  await Bun.sleep(300);
  await end();
  same(await Promise.all(running.map((child) => child.exited)), [137, 137], "what still ran");
  same(all.get("c"), undefined, "the pair");
  const next = await stood("c", stand, { memoryMb: 256, processes: 48 }, {
    diskGb: 1 / 16,
    fill: async (files) => {
      order.push("fill");
      mkdirSync(files.work);
      writeFileSync(`${files.work}/filled`, "filled");
    },
    emptied: async () => void order.push(existsSync(`${next.pair.files.work}/filled`) && !next.pair.command.alive() ? "emptied" : "emptied too early or too late"),
  });
  same((await shell(next.pair, `ls ${next.pair.work} /tmp ~`)).out.split("\n").filter((line) => line === "left" || line === "filled"), ["filled"], "what the next agent of that name finds");
  same((await script(next.pair, `console.log(require("node:fs").readFileSync("${next.pair.work}/filled", "utf8"))`)).out, "filled", "what was filled in, in the program box");
  await next.end();
  same(order, ["fill", "emptied"], "the caller's two moments");
});

await wall("a box whose first process is gone is never entered again, also when another process has its number", async () => {
  const { pair, end } = await stood("c", stand, { memoryMb: 256, processes: 48 }, { diskGb: 1 / 16 });
  const numbers = readFileSync(`${GROUPS}/c/keep/cgroup.procs`, "utf8").trim().split("\n").map(Number);
  same((await shell(pair, "echo in")).out, "in", "a command while the box stands");
  const inIt = () => [() => pair.command.command(["echo", "in"]), () => pair.program.command(["-e", "console.log('in')"])];
  const begun = inIt().map((start) => start());
  const refused = () => inIt().map((start) => { try { return start(); } catch (e) { return (e as Error).message; } });
  const gone = ["the agent's boxes are gone", "the agent's boxes are gone"];
  writeFileSync(`${GROUPS}/c/keep/cgroup.kill`, "1");
  for (const until = Date.now() + 5000; pair.stands() && Date.now() < until; ) await Bun.sleep(5);
  // The numbers go round soon, so each one the group had comes to a process of the machine's own.
  const most = "/proc/sys/kernel/pid_max";
  const was = readFileSync(most, "utf8");
  const taken: Bun.Subprocess[] = [];
  writeFileSync(most, String(Math.max(1024, ...numbers) + 1));
  try {
    const free = new Set(numbers);
    for (let tries = 0; free.size && tries < 5000; tries++) {
      const child = Bun.spawn(["/usr/bin/sleep", "1000"], { stdio: ["ignore", "ignore", "ignore"], env: {} });
      if (free.delete(child.pid)) taken.push(child);
      else {
        child.kill(9);
        await child.exited;
      }
    }
    same([...free], [], "the numbers nobody got again");
    same(refused(), gone, "a new start in the dead pair");
    for (const argv of begun) {
      const tried = await output(argv);
      same([tried.code, tried.out], [125, ""], `a start on its way when the pair died: ${tried.err}`);
    }
    same(pair.stands(), false, "the pair");
  } finally {
    writeFileSync(most, was);
    for (const child of taken) child.kill(9);
    await Promise.all(taken.map((child) => child.exited));
    await end();
  }
  // The next pair's first processes are held by the numbers this one's were.
  const next = await stood("d", stand, { memoryMb: 256, processes: 48 }, { diskGb: 1 / 16 });
  same(refused(), gone, "a start in the ended pair");
  same((await shell(next.pair, "echo in")).out, "in", "a command in the next pair");
  await next.end();
});

await wall("a pair that is there, or one with a name that leads elsewhere, isn't made", async () => {
  const limits = { memoryMb: 64, processes: 16 };
  const refusedToMake = async (make: Make) => all.make(make).then(() => false, () => true);
  must(await refusedToMake({ agent: "a", program: stand, limits, diskGb: 1 / 16 }), "agent a a second time");
  for (const agent of ["", "../x", "a/b", ".x"]) must(await refusedToMake({ agent, program: stand, limits, diskGb: 1 / 16 }), `an agent named ${JSON.stringify(agent)}`);
  must(await refusedToMake({ agent: "x", program: { ...stand, start: "../../fleetd/starter" }, limits, diskGb: 1 / 16 }), "a program outside its folder");
  must(await refusedToMake({ agent: "x", program: { ...stand, own: ["/home/fleetd"] }, limits, diskGb: 1 / 16 }), "a program's own folder outside /tmp");
  const elsewhere = ["", "/", "/etc", "/tmp/x", "/run/fleetd/agents/a", "bots/x", "/home/fleetd", "/home/fleetd/", "/home/fleetd/bots", "/home/fleetd/bots/", "/home/fleetd//x", "/home/fleetd/bots/..", "/home/fleetd/bots/.", "/home/fleetd/../../etc", "/home/fleetd/bots/../../etc", "/home/fleetd/.claude/projects", "/home/fleetd/.fleetd/node", "/home/fleetd/bots/a/b", "/home/fleetd/bots/a\nmount", "/home/other/bots/a"];
  for (const work of elsewhere) must(await refusedToMake({ agent: "x", program: stand, limits, diskGb: 1 / 16, work }), `a working folder at ${JSON.stringify(work)}`);
});

await wall("a folder with a place of its own is that agent's there, and nobody else's", async () => {
  // Two agents that name one place, and one that names where another agent's folder usually shows.
  const [place, taken] = [`${HOME_IN_BOX}/bots/My bot`, workInBox("a")];
  const placed: [Stood, string][] = [];
  for (const [agent, work] of [["p", place], ["q", place], ["r", taken]] as const) placed.push([await stood(agent, stand, { memoryMb: 128, processes: 48 }, { work, diskGb: 1 / 16 }), work]);
  for (const [{ pair }, work] of placed) {
    same(pair.work, work, "where the pair says its folder is");
    same((await shell(pair, `pwd; ls -A; echo ${pair.agent} > mine`)).out, work, `the command box of ${pair.agent}: where it starts, and what is there`);
  }
  for (const [{ pair }, work] of placed) {
    same((await script(pair, `console.log(require("node:fs").readFileSync(${JSON.stringify(`${work}/mine`)}, "utf8").trim(), require("node:fs").readdirSync(${JSON.stringify(work)}).join())`)).out, `${pair.agent} mine`, `the program box of ${pair.agent}: what its command box wrote`);
    same(readFileSync(`${pair.files.work}/mine`, "utf8"), `${pair.agent}\n`, `the folder of ${pair.agent} on its own disk`);
  }
  for (const [each] of placed) await each.end();
});

await wall("the command box's programs are the listed ones", () => {
  same([...new Set([...readdirSync("/usr/bin"), ...readdirSync("/usr/local/bin")])].sort(), [...COMMAND_PROGRAMS].sort(), "the image's programs");
});

await wall("a command in the locale every box is started in gets no warning, and a letter of two bytes counts as one", async () => {
  const got = await shell(agents[0]!.pair, `LC_ALL=${BOX_ENV.LANG} bash -c 'x=é; echo "\${#x}"'`);
  same([got.out, got.err, got.code], ["1", "", 0], "bash, asked for the locale by name");
});

await wall("a new agent gets the space of an idle repository copy before the machine refuses it", async () => {
  const dir = `${DATA}/repos`;
  const copy = `${dir}/copies/1`;
  mkdirSync(copy, { recursive: true });
  writeFileSync(`${copy}/copy.json`, JSON.stringify({ n: 1, repo: repoKeyOf("example/repo"), commit: "a".repeat(40), used: 1, bytes: 2 ** 31 }));
  same((await output(["fallocate", "-l", "2G", `${copy}/files`])).code, 0, "making the copy");
  const repos = await Repos.open({ dir, owner: BOX_USER, keep: ADMIT, pending: () => all.disks.pending });
  const { space, admit } = capacity(repos, all.disks);
  const { diskMb, disk } = space();
  same([disk?.sizeMb, disk?.agentMb, disk?.reposMb], [4096, 2048, 2048], "the disk sizes");
  must(disk!.freeMb < 2048 && diskMb! >= 2048, "the idle copy didn't count as available");
  await admit();
  must(!existsSync(copy), "the idle copy is still there");
  // Just over 2 GiB free, but not enough for the new disk's own overhead as well.
  const pad = repos.used().free - all.disks.pending - ADMIT - (4 << 20);
  same((await output(["fallocate", "-l", String(pad), `${dir}/busy`])).code, 0, "the busy space");
  try {
    same(await admit().then(() => "admitted", (e) => e.why), "room", "the refusal");
    same(space().diskMb, 0, "the machine's answer after eviction");
    must(existsSync(`${dir}/busy`), "something else was removed");
  } finally {
    rmSync(`${dir}/busy`);
  }
});

await wall("a disk held longer than the first ten seconds goes in the end, while the other agents go on", async () => {
  const started = all.make({ agent: "slow", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 16 });
  const mounting = existsSync(`${RUN}/agents/slow/private`);
  const pair = await started;
  const fd = openSync(pair.files.private, "r");
  const ending = pair.end().catch((e: Error) => e.message);
  try {
    same((await shell(agents[0]!.pair, "echo here")).out, "here", "another agent while the disk is busy");
    await Bun.sleep(10_500);
  } finally {
    closeSync(fd);
  }
  same(await Promise.race([ending, Bun.sleep(5_000).then(() => "still held")]), undefined, "the last unmount");
  must(!existsSync(`${DATA}/agents/slow.disk`), "the file is still there");
  must(!mounting, "making a disk ran to the mount without yielding");
});

await wall("full command output still leaves room to save the end, reconnect and free space", async () => {
  const pair = await all.make({ agent: "noisy", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 8 });
  const { files, work, command, owner } = pair;
  const place = await Place.open({
    disk: "noisy", state: files.state, files: [{ path: work, dir: files.work }], owner, cgroup: command.cgroup,
    output: { path: OUTPUT_IN_BOX, dir: files.output },
    launch: ({ argv }, leaf) => ({ argv: command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
  });
  const record = new FakeRecord("noisy");
  const connect = () => {
    const keeper = new FakeKeeper(record);
    const [a, b] = link((head) => {
      if (head.t === "ready") same(head.open, [], "unsaved commands");
      return undefined;
    });
    place.join(a);
    keeper.join(b);
    return keeper;
  };
  const wait = async (what: string, ready: () => boolean) => {
    for (const end = Date.now() + 15000; !ready(); await Bun.sleep(10)) must(Date.now() < end, what);
  };
  try {
    const first = connect();
    // Seed a git repo in work (refreshed past the racy-git second so plain git status needs no index rewrite).
    first.begin("repo", ["sh", "-c", 'git init -q && git config user.email a@b && git config user.name a && echo hello > tracked && git add tracked && git commit -qm init && sleep 1.1 && git status >/dev/null && echo extra > untracked'], { cwd: work });
    await wait("repo init", () => !!record.ops.get("repo")?.end);
    same(record.ops.get("repo")!.end!.result, { how: "exit", code: 0 }, "repo init exit");
    const { bavail, bsize } = statfsSync(files.home);
    first.begin("fill", ["sh", "-c", `fallocate -l ${bavail * bsize - (2 << 20)} "$HOME/junk" && head -c 32M /dev/zero`], { cwd: work });
    await wait("no end on a full disk", () => !!record.ops.get("fill")?.end);
    const gate = first.gate();
    await wait("saved closed the link", () => first.gated.has(gate));
    same(record.ops.get("fill")!.end!.result, { how: "exit", code: 0 }, "fill exit without SIGTERM");
    same(record.ops.get("fill")!.end!.limit, undefined, "fill limit");
    must(record.ops.get("fill")!.out[0].length > 0 && record.output("fill")[1].includes("disk is full") && record.output("fill")[1].includes("output was cut"), "no output or disk error");
    same(readdirSync(`${files.state}/output`), [], "saved output files");
    const next = connect();
    next.begin("free", ["rm", `${HOME_IN_BOX}/junk`], { cwd: work });
    await wait("could not reconnect and remove the file", () => !!record.ops.get("free")?.end);
    same(record.ops.get("free")!.end!.result, { how: "exit", code: 0 }, "freeing space");
    // Fill user space all the way to bavail === 0 from the agent's own files (not stdout).
    next.begin("exhaust", ["sh", "-c", 'dd if=/dev/zero of="$HOME/full" bs=1M 2>/dev/null; dd if=/dev/zero of="$HOME/full2" bs=4096 2>/dev/null; true'], { cwd: work });
    await wait("exhaust did not finish", () => !!record.ops.get("exhaust")?.end);
    const exhaustGate = next.gate();
    await wait("exhaust saved", () => next.gated.has(exhaustGate));
    same(statfsSync(files.home).bavail, 0, "user space was not exhausted");
    for (const [op, argv, expectOut] of [
      ["df", ["df", HOME_IN_BOX], "/"],
      ["du", ["du", "-s", HOME_IN_BOX], HOME_IN_BOX],
      ["ls", ["ls", "-la", HOME_IN_BOX], "full"],
      ["git", ["git", "status"], "untracked"],
    ] as const) {
      next.begin(op, [...argv], { cwd: work });
      await wait(`${op} on full disk`, () => !!record.ops.get(op)?.end);
      same(record.ops.get(op)!.end!.result, { how: "exit", code: 0 }, `${op} exit: ${JSON.stringify(record.output(op))}`);
      same(record.ops.get(op)!.end!.limit, undefined, `${op} limit`);
      must(record.output(op)[0].includes(expectOut), `${op} output missing ${expectOut}: ${JSON.stringify(record.output(op))}`);
    }
    next.begin("spam", ["head", "-c", "32M", "/dev/zero"], { cwd: work });
    await wait("spam on full disk", () => !!record.ops.get("spam")?.end);
    const spamGate = next.gate();
    await wait("spam saved", () => next.gated.has(spamGate));
    same(record.ops.get("spam")!.end!.result, { how: "exit", code: 0 }, "spam own exit code");
    same(record.ops.get("spam")!.end!.limit, undefined, "spam no output limit");
    must(record.ops.get("spam")!.out[0].length === (256 << 10) && record.output("spam")[1].includes("output was cut"), "spam 256 KiB cap or notice");
    next.begin("clean", ["sh", "-c", 'echo cleaning; sleep 0.2; rm "$HOME/full" "$HOME/full2"'], { cwd: work });
    await wait("verbose cleanup on full disk", () => !!record.ops.get("clean")?.end);
    same(record.ops.get("clean")!.end!.result, { how: "exit", code: 0 }, "verbose cleanup exit");
    same(record.ops.get("clean")!.end!.limit, undefined, "verbose cleanup limit");
    same(record.output("clean"), ["cleaning\n", ""], "verbose cleanup output");
    must(statfsSync(files.home).bavail > 0, "verbose cleanup did not free space");
    // Fill again and test rm -v finishes and frees space.
    next.begin("exhaust2", ["sh", "-c", 'dd if=/dev/zero of="$HOME/full" bs=1M 2>/dev/null; dd if=/dev/zero of="$HOME/full2" bs=4096 2>/dev/null; true'], { cwd: work });
    await wait("exhaust2", () => !!record.ops.get("exhaust2")?.end);
    same(statfsSync(files.home).bavail, 0, "user space not exhausted before rm -v");
    next.begin("rmv", ["rm", "-v", `${HOME_IN_BOX}/full`, `${HOME_IN_BOX}/full2`], { cwd: work });
    await wait("rm -v on full disk", () => !!record.ops.get("rmv")?.end);
    same(record.ops.get("rmv")!.end!.result, { how: "exit", code: 0 }, "rm -v exit");
    must(record.output("rmv")[0].includes("full") && statfsSync(files.home).bavail > 0, "rm -v output or freed space");
    next.begin("again", ["sh", "-c", 'fallocate -l 32M "$HOME/new" && echo done'], { cwd: work });
    await wait("no next command", () => !!record.ops.get("again")?.end);
    same(record.output("again")[0], "done\n", "using the space again");
    // Output past 64 MiB that fills the disk is not hard-linked into read-only /output, so saved frees it.
    next.begin("flood", ["head", "-c", "150M", "/dev/zero"], { cwd: work });
    await wait("no end after oversized output filled disk", () => !!record.ops.get("flood")?.end);
    const floodGate = next.gate();
    await wait("flood saved", () => next.gated.has(floodGate));
    same(readdirSync(files.output), [], "oversized output pinned on a full disk");
    same(readdirSync(`${files.state}/output`), [], "flood output files");
    const afterFlood = statfsSync(files.home);
    must(afterFlood.bavail * afterFlood.bsize > 64 << 20, `flood space not freed: ${afterFlood.bavail * afterFlood.bsize}`);
    // Incoming lots write via User.as: dropping caps stops them at the user's limit, leaving root's 1% reserve.
    const workFd = openSync(files.work, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const user = new User(owner);
      const chunk = Buffer.alloc(64 << 10);
      let code: string | undefined;
      try {
        for (let i = 0; i < 4000; i++) user.as(() => writeFileSync(`/proc/self/fd/${workFd}/lot-${i}`, chunk));
      } catch (e) {
        code = (e as NodeJS.ErrnoException).code;
      }
      same(code, "ENOSPC", "User.as stopped at user limit");
      writeFileSync(`${files.state}/reserve-check`, Buffer.alloc(1 << 20));
    } finally {
      closeSync(workFd);
    }
  } finally {
    await place.close();
    await pair.end();
  }
});

await wall("a squeezed peer still reads and runs git status, and 150,000 files on a full disk leave the peer alive", async () => {
  const wait = async (what: string, ready: () => boolean, ms = 30_000) => {
    for (const end = Date.now() + ms; !ready(); await Bun.sleep(10)) must(Date.now() < end, what);
  };
  const openPlace = async (pair: Pair) => {
    const place = await Place.open({
      disk: pair.agent, state: pair.files.state, files: [{ path: pair.work, dir: pair.files.work }], owner: pair.owner,
      cgroup: pair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: pair.files.output },
      launch: ({ argv }, leaf) => ({ argv: pair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
    });
    const record = new FakeRecord(pair.agent);
    const keeper = new FakeKeeper(record);
    const [a, b] = link();
    place.join(a);
    keeper.join(b);
    return { place, record, keeper };
  };
  // 1. Peer squeezed to bavail === 0 by another agent filling the machine's shared space.
  const hog = await all.make({ agent: "hog", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 2 });
  const peer = await all.make({ agent: "peer", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 2 });
  const peerPlace = await openPlace(peer);
  try {
    peerPlace.keeper.begin("init", ["sh", "-c", 'git init -q && git config user.email a@b && git config user.name a && echo hi > note && git add note && git commit -qm init && sleep 1.1 && git status >/dev/null && echo extra > untracked'], { cwd: peer.work });
    await wait("peer git init", () => !!peerPlace.record.ops.get("init")?.end);
    const extra = statfsSync(DATA).bavail * statfsSync(DATA).bsize - (1104 << 20);
    same((await output(["fallocate", "-l", String(extra), `${DATA}/squeeze`])).code, 0, "squeeze padding");
    await shell(hog, 'for i in $(seq 1 40); do dd if=/dev/zero of=big.$i bs=1M count=64 conv=fsync 2>/dev/null; dd if=/dev/zero of=tail.$i bs=4096 count=256 conv=fsync 2>/dev/null; sleep 0.02; done; true');
    await wait("peer squeezed to bavail 0", () => statfsSync(peer.files.work).bavail === 0);
    peerPlace.keeper.begin("read", ["cat", "note"], { cwd: peer.work });
    await wait("squeezed peer read", () => !!peerPlace.record.ops.get("read")?.end);
    same(peerPlace.record.ops.get("read")!.end!.result, { how: "exit", code: 0 }, `squeezed peer read exit: ${JSON.stringify(peerPlace.record.output("read"))}`);
    same(peerPlace.record.output("read")[0], "hi\n", "squeezed peer read output");
    peerPlace.keeper.begin("status", ["git", "status"], { cwd: peer.work });
    await wait("squeezed peer git status", () => !!peerPlace.record.ops.get("status")?.end);
    same(peerPlace.record.ops.get("status")!.end!.result, { how: "exit", code: 0 }, `squeezed peer git status exit: ${JSON.stringify(peerPlace.record.output("status"))}`);
    must(peerPlace.record.output("status")[0].includes("untracked"), "squeezed peer git status output");
  } finally {
    rmSync(`${DATA}/squeeze`, { force: true });
    await peerPlace.place.close();
    await peer.end();
    await hog.end();
  }
  // 2. 150,000 small files on the smallest disk that holds 150,000 inodes (2.5 GiB: 163,840 inodes, 25.6 MiB 1% reserve < ~37 MiB index) and then full.
  const diskGb = 2.5;
  const many = await all.make({ agent: "many", program: stand, limits: { memoryMb: 256, processes: 48 }, diskGb });
  const manyPlace = await openPlace(many);
  try {
    // ENOSPC can just mean this agent spent its current share. As the guard grants more, extend the pad
    // until only mkfs -m 1 and ext4's normal 4096 reserved clusters are withheld on this disk.
    manyPlace.keeper.begin("crowd", [
      "python3", "-c", `
import os, subprocess, time
home = os.environ["HOME"]

def fill(leave):
    with open(home + "/pad", "ab") as pad:
        fd = pad.fileno()
        while True:
            st = os.fstatvfs(fd)
            n = st.f_bavail * st.f_frsize - leave
            if n > 0:
                os.posix_fallocate(fd, os.fstat(fd).st_size, n)
            reserve = ${diskGb * 2 ** 30} // st.f_frsize // 100 + 4096
            if st.f_bfree - st.f_bavail <= reserve:
                return
            time.sleep(0.01)

fill(12 << 20)
for d in range(150):
    if d == 130:
        fill(1536 << 10)
    p = f"many/{d}"
    os.makedirs(p, exist_ok=True)
    for i in range(1000):
        open(f"{p}/{i}", "w").close()
subprocess.run(["dd", "if=/dev/zero", "of=" + home + "/full", "bs=4096"])
`,
    ], { cwd: many.work });
    const crowd = manyPlace.record.ops.get("crowd")!;
    try {
      await wait("150k files + full disk end", () => !!crowd.end, 60_000);
      same(crowd.end!.result, { how: "exit", code: 0 }, "150k exit");
      same(statfsSync(many.files.work).bavail, 0, "150k disk not full");
      same(crowd.end!.left, "size", "150k left size");
    } catch (error) {
      const detail = {
        end: crowd.end ?? "still waiting", output: manyPlace.record.output("crowd"),
        agent: statfsSync(many.files.work), shared: statfsSync(DATA),
      };
      throw new Error(`${error}: ${JSON.stringify(detail)}`);
    }
    // The peer agent on the same machine lives on.
    same((await shell(agents[0]!.pair, "echo alive")).out, "alive", "other agent alive after 150k full disk");
  } finally {
    await manyPlace.place.close();
    await many.end();
  }
});

await wall("a burst can use idle agents' space, and command output cannot refill its root reserve", async () => {
  const others: Pair[] = [];
  const free = () => statfsSync(DATA).bavail * statfsSync(DATA).bsize;
  try {
    for (const agent of ["one", "two", "three"]) others.push(await all.make({ agent, program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 8 }));
    const first = others[0]!;
    const pad = free() - (1792 << 20);
    same((await output(["fallocate", "-l", String(pad), `${DATA}/padding`])).code, 0, "the padding");
    await Bun.sleep(250);
    const burst = await shell(first, "dd if=/dev/zero of=burst bs=1M count=256 conv=fsync");
    const noisy = await output(["bash", "-c", `for i in {1..17}; do dd if=/dev/zero bs=1M count=48 conv=fsync >> ${first.files.state}/log || exit 1; sleep 0.22; done`]);
    must(noisy.code !== 0 && noisy.err.includes("No space left") && free() >= 2 ** 30, `root drained the machine to ${free()}`);
    writeFileSync(`${others[1]!.files.state}/save`, Buffer.alloc(1 << 20));
    same(burst.code, 0, `a burst with idle peers: ${burst.err}`);
    must(all.disks.pending < 300 << 20, "sparse inode tables counted as writes");
  } finally {
    await Promise.all(others.map((pair) => pair.end()));
    rmSync(`${DATA}/padding`, { force: true });
  }
});

await wall("concurrent writers stop before the machine fills, the helper can save and deleted data gives space back", async () => {
  const writers: Pair[] = [];
  const space = (dir: string) => {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  };
  try {
    // Leave only a little over the saving line on this 4 GiB machine.
    const extra = space(DATA) - (1536 << 20);
    same((await output(["fallocate", "-l", String(extra), `${DATA}/padding`])).code, 0, "the padding");
    for (const agent of ["fast1", "fast2", "fast3"]) writers.push(await all.make({ agent, program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 2 }));
    const first = writers[0]!;
    const size = () => statSync(`${DATA}/agents/${first.agent}.disk`).blocks * 512;
    const before = size();
    const results = await Promise.all(writers.map((pair) => shell(pair, "dd if=/dev/zero of=big bs=1M count=256 conv=fsync")));
    const free = space(DATA);
    must(free >= 2 ** 30, `only ${free} bytes left for saving`);
    for (const ran of results) must(ran.code !== 0 && ran.err.includes("No space left"), `a writer: ${ran.code} ${ran.err}`);
    const program = await script(first, 'require("node:fs").writeFileSync("more", Buffer.alloc(100 << 20))');
    must(program.err.includes("ENOSPC"), `the program: ${program.err}`);
    // With no user blocks available, the helper can still save on each agent's own disk.
    for (const pair of writers) writeFileSync(`${pair.files.state}/saved`, Buffer.alloc(1 << 20));
    const full = size();
    must(full > before, "the writer wrote nothing");
    same((await shell(first, "rm big && sync")).code, 0, "deleting the big file");
    must(size() < full, "deleting data didn't return blocks to the machine");
    await first.end();
    const again = await all.make({ agent: first.agent, program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 2 });
    writers.push(again);
    must(space(again.files.work) < 512 << 20, "a new mount lost its limit");
  } finally {
    await Promise.all(writers.map((pair) => pair.end()));
    rmSync(`${DATA}/padding`, { force: true });
  }
});

await wall("small edits save on a nearly full disk, a completely full disk reports incomplete without losing edits, and a restore that doesn't fit refuses with room", async () => {
  const wait = async (what: string, ready: () => boolean, ms = 15_000) => {
    for (const end = Date.now() + ms; !ready(); await Bun.sleep(10)) must(Date.now() < end, what);
  };
  const openRaw = (place: Place) => {
    const [a, b] = link();
    place.join(b);
    const msgs: Record<string, unknown>[] = [];
    const reader = new Reader(keeperward);
    const state = { closed: false, msgs, link: a };
    a.listen({
      bytes: (c) => {
        for (const f of reader.push(c)) msgs.push(f.message as unknown as Record<string, unknown>);
      },
      closed: () => {
        state.closed = true;
      },
    });
    return state;
  };
  const overwriteInPlace = (path: string, content: string) => {
    const fd = openSync(path, "r+");
    try {
      writeSync(fd, Buffer.from(content), 0, content.length, 0);
    } finally {
      closeSync(fd);
    }
  };

  // 1. Small edits save below 2 MiB and at bavail === 0; a completely full disk reports incomplete and recovers when space is freed.
  const savePair = await all.make({ agent: "savefull", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 8 });
  const restedPath = `${RUN}/savefull-rested`;
  const savePlace = await Place.open({
    disk: "savefull", state: savePair.files.state, files: [{ path: savePair.work, dir: savePair.files.work }], owner: savePair.owner,
    cgroup: savePair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: savePair.files.output }, rested: restedPath,
    launch: ({ argv }, leaf) => ({ argv: savePair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
  });
  const saveRecord = new FakeRecord("savefull");
  const connectKeeper = async () => {
    const keeper = new FakeKeeper(saveRecord);
    let ready = false;
    const [a, b] = link((head) => {
      if (head.t === "ready") ready = true;
      return undefined;
    });
    savePlace.join(a);
    keeper.join(b);
    await wait("keeper ready", () => ready);
    return keeper;
  };
  try {
    const k1 = await connectKeeper();
    k1.begin("seed", ["sh", "-c", "printf 'before-overwrit\\n' > overwrite"], { cwd: savePair.work });
    await wait("seed end", () => !!saveRecord.ops.get("seed")?.end);
    const g0 = k1.gate(false, true);
    await wait("seed gate", () => k1.gated.has(g0));
    same(k1.gatedIncomplete.get(g0), false, "seed gate complete");

    // Below 2 MiB free user space (~1 MiB left): small edit still saves cleanly.
    const s1 = statfsSync(savePair.files.home);
    const pad1 = Math.max(0, s1.bavail * s1.bsize - (1 << 20));
    k1.begin("under2m", ["sh", "-c", `fallocate -l ${pad1} "$HOME/pad1" && printf 'under-2m\\n' > small1`], { cwd: savePair.work });
    await wait("under2m end", () => !!saveRecord.ops.get("under2m")?.end);
    same(saveRecord.ops.get("under2m")!.end!.result, { how: "exit", code: 0 }, "under2m exit");
    same(saveRecord.ops.get("under2m")!.end!.left, undefined, "under2m did not skip scan");
    const g1 = k1.gate(false, true);
    await wait("under2m gate", () => k1.gated.has(g1));
    same(k1.gatedIncomplete.get(g1), false, "under2m gate complete");
    same(Buffer.from(saveRecord.files.get(`${savePair.work}/small1`) ?? []).toString(), "under-2m\n", "small edit saved under 2 MiB");

    // User space exhausted to bavail === 0: small in-place edit still saves using root's 1% reserve.
    k1.begin("zero", ["sh", "-c", 'dd if=/dev/zero of="$HOME/full1" bs=1M 2>/dev/null; dd if=/dev/zero of="$HOME/full2" bs=4096 2>/dev/null; true'], { cwd: savePair.work });
    await wait("zero end", () => !!saveRecord.ops.get("zero")?.end);
    same(statfsSync(savePair.files.home).bavail, 0, "user space at 0");
    overwriteInPlace(`${savePair.files.work}/overwrite`, "at-zero-bavail!\n");
    const g2 = k1.gate(false, true);
    await wait("bavail 0 gate", () => k1.gated.has(g2));
    same(k1.gatedIncomplete.get(g2), false, "bavail 0 gate complete");
    same(Buffer.from(saveRecord.files.get(`${savePair.work}/overwrite`) ?? []).toString(), "at-zero-bavail!\n", "small edit saved at bavail === 0");

    // Completely full disk (root reserve also filled below 512 KiB): checked gate reports incomplete, unchecked closes without ack.
    const dev = BigInt(statSync(savePair.files.state).dev);
    const devName = basename(readlinkSync(`/sys/dev/block/${Number(((dev & 0xfff00n) >> 8n) | ((dev & 0xfffff00000000000n) >> 32n))}:${Number((dev & 0xffn) | ((dev & 0xffffff00000n) >> 12n))}`));
    const reserved = Number(readFileSync(`/sys/fs/ext4/${devName}/reserved_clusters`, "utf8")) || 0;
    const sRoot = statfsSync(savePair.files.state);
    const rootPad = Math.max(0, (sRoot.bfree - reserved) * sRoot.bsize - (256 << 10));
    writeFileSync(`${savePair.files.state}/root-fill`, Buffer.alloc(rootPad));
    overwriteInPlace(`${savePair.files.work}/overwrite`, "final-unsaved!!\n");

    const checked = openRaw(savePlace);
    checked.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 10, disk: "savefull", us: saveRecord.us, own: saveRecord.own }));
    await wait("checked ready", () => checked.msgs.some((m) => m.t === "ready"));
    checked.link.send(encode({ t: "gate", n: 1, sleep: true, check: true }));
    await wait("checked incomplete gate", () => checked.msgs.some((m) => m.t === "gated" && m.n === 1));
    same(checked.msgs.find((m) => m.t === "gated")?.incomplete, true, "full disk reports incomplete: true");
    same(checked.closed, false, "checked gate keeps link open");
    checked.link.close();
    await Bun.sleep(60);
    same(existsSync(restedPath), false, "incomplete gate did not allow rest");
    same(readFileSync(`${savePair.files.work}/overwrite`, "utf8"), "final-unsaved!!\n", "unsaved edit kept on disk");

    const unchecked = openRaw(savePlace);
    unchecked.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 11, disk: "savefull", us: saveRecord.us, own: saveRecord.own }));
    await wait("unchecked ready", () => unchecked.msgs.some((m) => m.t === "ready"));
    unchecked.link.send(encode({ t: "gate", n: 2, sleep: true }));
    await wait("unchecked gate closes", () => unchecked.closed);
    same(unchecked.msgs.some((m) => m.t === "gated"), false, "older cloud gets no gated on incomplete scan");
    same(readFileSync(`${savePair.files.work}/overwrite`, "utf8"), "final-unsaved!!\n", "unsaved edit still on disk");

    // Free space and confirm saving works again and recovers the last edit.
    rmSync(`${savePair.files.state}/root-fill`, { force: true });
    for (const f of ["pad1", "full1", "full2"]) rmSync(`${savePair.files.home}/${f}`, { force: true });
    saveRecord.holder = 20;
    const k2 = await connectKeeper();
    const g3 = k2.gate(false, true);
    await wait("recovered gate", () => k2.gated.has(g3));
    same(k2.gatedIncomplete.get(g3), false, "recovered gate complete");
    same(Buffer.from(saveRecord.files.get(`${savePair.work}/overwrite`) ?? []).toString(), "final-unsaved!!\n", "last edit recovered once space is free");
  } finally {
    rmSync(`${savePair.files.state}/root-fill`, { force: true });
    rmSync(restedPath, { force: true });
    await savePlace.close();
    await savePair.end();
  }

  // 2. Initial restore larger than the disk hits real ext4 ENOSPC, refuses with room, cleans state/in, and poisons disk.
  const bigPair = await all.make({ agent: "toobig", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 8 });
  const bigPlace = await Place.open({
    disk: "toobig", state: bigPair.files.state, files: [{ path: bigPair.work, dir: bigPair.files.work }], owner: bigPair.owner,
    cgroup: bigPair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: bigPair.files.output },
    launch: ({ argv }, leaf) => ({ argv: bigPair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
  });
  try {
    const raw = openRaw(bigPlace);
    raw.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "toobig", us: 0, own: 0 }));
    await wait("toobig ready", () => raw.msgs.some((m) => m.t === "ready"));
    const chunk = Buffer.alloc(4 << 20, 7);
    const parts = 40; // 160 MiB into a 128 MiB ext4 disk
    for (let i = 0; i < parts; i++) {
      raw.link.send(
        encode(
          {
            t: "lot", no: 1, after: 0, seen: 0, piece: i, last: i === parts - 1, ...(i === 0 ? { initial: true } : {}),
            entries: [{ path: `${bigPair.work}/huge.bin`, kind: "file", mode: 0o644, mtime: 1, size: chunk.length, part: [i, parts] }],
          },
          chunk,
        ),
      );
      if (raw.msgs.some((m) => m.t === "refused")) break;
    }
    await wait("initial restore refused room", () => raw.msgs.some((m) => m.t === "refused" && m.why === "room"));
    same(raw.closed, false, "initial restore refusal keeps link open");
    same(readdirSync(`${bigPair.files.state}/in`), [], "staged files cleaned up after initial restore ENOSPC");
    same(existsSync(`${bigPair.files.work}/huge.bin`), false, "huge file never moved into work");
    // Reconnect hello on poisoned disk is refused with room and closed.
    const reconn = openRaw(bigPlace);
    reconn.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "toobig", us: 0, own: 0 }));
    await wait("poisoned reconnect closed", () => reconn.closed);
    same(reconn.msgs, [{ t: "refused", why: "room" }], "poisoned disk refuses hello with room");
  } finally {
    await bigPlace.close();
    await bigPair.end();
  }

  // 3. Live disk non-initial lot that doesn't fit refuses room without poisoning; freeing space lets it apply.
  const livePair = await all.make({ agent: "livefull", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 8 });
  const livePlace = await Place.open({
    disk: "livefull", state: livePair.files.state, files: [{ path: livePair.work, dir: livePair.files.work }], owner: livePair.owner,
    cgroup: livePair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: livePair.files.output },
    launch: ({ argv }, leaf) => ({ argv: livePair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
  });
  try {
    const raw = openRaw(livePlace);
    raw.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "livefull", us: 0, own: 0 }));
    await wait("livefull ready", () => raw.msgs.some((m) => m.t === "ready"));
    const s = statfsSync(livePair.files.home);
    const pad = Math.max(0, s.bavail * s.bsize - (8 << 20));
    writeFileSync(`${livePair.files.home}/pad`, Buffer.alloc(pad));
    chownSync(`${livePair.files.home}/pad`, BOX_USER.uid, BOX_USER.gid);
    const chunk = Buffer.alloc(4 << 20, 3);
    const sendLot = (target: ReturnType<typeof openRaw>) => {
      for (let i = 0; i < 4; i++) {
        target.link.send(
          encode(
            {
              t: "lot", no: 1, after: 0, seen: 0, piece: i, last: i === 3,
              entries: [{ path: `${livePair.work}/incoming.bin`, kind: "file", mode: 0o644, mtime: 1, size: chunk.length, part: [i, 4] }],
            },
            chunk,
          ),
        );
      }
    };
    sendLot(raw);
    await wait("live lot refused room", () => raw.msgs.some((m) => m.t === "refused" && m.why === "room"));
    same(raw.closed, false, "live lot refusal keeps link open");
    same(readdirSync(`${livePair.files.state}/in`), [], "live lot cleaned state/in");
    rmSync(`${livePair.files.home}/pad`, { force: true });
    // Reconnect is not poisoned, and resending the lot applies it.
    const next = openRaw(livePlace);
    next.link.send(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "livefull", us: 0, own: 0 }));
    await wait("livefull reconnect ready", () => next.msgs.some((m) => m.t === "ready"));
    sendLot(next);
    await wait("livefull lot got", () => next.msgs.some((m) => m.t === "got" && m.no === 1 && m.last === true));
    same(statSync(`${livePair.files.work}/incoming.bin`).size, 16 << 20, "incoming lot applied once space returned");
  } finally {
    await livePlace.close();
    await livePair.end();
  }

  // 4. Repo-backed overlayfs pair: stat(state).dev has major 0, yet Place resolves upperdir's ext4 reserved_clusters.
  const lowerDir = `${DATA}/ov-lower`;
  mkdirSync(`${lowerDir}/work`, { recursive: true });
  writeFileSync(`${lowerDir}/work/file.txt`, "initial\n");
  chownSync(`${lowerDir}/work`, BOX_USER.uid, BOX_USER.gid);
  chownSync(`${lowerDir}/work/file.txt`, BOX_USER.uid, BOX_USER.gid);
  let ovDir = "";
  let ovUp = "";
  const ovPair = await all.make({
    agent: "ovfull",
    program: stand,
    limits: { memoryMb: 128, processes: 48 },
    diskGb: 1 / 8,
    fill: async (files) => {
      ovDir = files.dir;
      ovUp = `${files.layer}/up`;
      const ovWork = `${files.layer}/work`;
      mkdirSync(ovUp, { recursive: true, mode: 0o755 });
      mkdirSync(ovWork, { recursive: true, mode: 0o755 });
      overlay(files.dir, [lowerDir], ovUp, ovWork);
    },
    emptied: async () => {
      if (ovDir) unmount(ovDir, { inUse: true });
    },
  });
  let ovPlace: Place | undefined;
  const ovRecord = new FakeRecord("ovfull");
  try {
    ovPlace = await Place.open({
      disk: "ovfull", state: ovPair.files.state, files: [{ path: ovPair.work, dir: ovPair.files.work }], owner: ovPair.owner,
      cgroup: ovPair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: ovPair.files.output },
      launch: ({ argv }, leaf) => ({ argv: ovPair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
    });
    const ovDev = BigInt(statSync(ovPair.files.state).dev);
    const ovMajor = Number(((ovDev & 0xfff00n) >> 8n) | ((ovDev & 0xfffff00000000000n) >> 32n));
    same(ovMajor, 0, "overlayfs state directory has major 0");
    const ovKeeper = new FakeKeeper(ovRecord);
    let ovReady = false;
    const [a, b] = link((head) => {
      if (head.t === "ready") ovReady = true;
      return undefined;
    });
    ovPlace.join(a);
    ovKeeper.join(b);
    await wait("ov keeper ready", () => ovReady);
    const g0 = ovKeeper.gate(false, true);
    await wait("ov seed gate", () => ovKeeper.gated.has(g0));
    same(ovKeeper.gatedIncomplete.get(g0), false, "ov seed gate complete");

    // Pad shared DATA down to SAVE so Disks.#share() raises reserved_clusters on the overlay's loop device (bavail === 0 while bfree stays >64 MiB).
    const dataS = statfsSync(DATA);
    const squeezePad = Math.max(0, dataS.bavail * dataS.bsize - (1 << 30));
    same((await output(["fallocate", "-l", String(squeezePad), `${DATA}/ov-squeeze`])).code, 0, "ov squeeze padding");
    await wait("ov bavail squeezed to 0", () => statfsSync(ovPair.files.state).bavail === 0);
    // Spend most of the loop device's root reserve so (bfree - reserved_clusters) < SAVE_KEEP while bfree * bsize stays huge (>64 MiB).
    const upDev = BigInt(statSync(ovUp).dev);
    const upName = basename(readlinkSync(`/sys/dev/block/${Number(((upDev & 0xfff00n) >> 8n) | ((upDev & 0xfffff00000000000n) >> 32n))}:${Number((upDev & 0xffn) | ((upDev & 0xffffff00000n) >> 12n))}`));
    const ovReserved = Number(readFileSync(`/sys/fs/ext4/${upName}/reserved_clusters`, "utf8")) || 0;
    const ovStat = statfsSync(ovPair.files.state);
    must(ovStat.bfree * ovStat.bsize > 64 << 20, "overlayfs bfree is still huge while reserved_clusters squeezes root");
    const rootPad = Math.max(0, (ovStat.bfree - ovReserved) * ovStat.bsize - (256 << 10));
    writeFileSync(`${ovPair.files.state}/root-fill`, Buffer.alloc(rootPad));
    writeFileSync(`${ovPair.files.work}/file.txt`, "edited-under-squeeze\n");
    chownSync(`${ovPair.files.work}/file.txt`, BOX_USER.uid, BOX_USER.gid);

    const g1 = ovKeeper.gate(false, true);
    await wait("ov squeezed gate", () => ovKeeper.gated.has(g1));
    same(ovKeeper.gatedIncomplete.get(g1), true, "overlayfs respects upperdir reserved_clusters and reports incomplete: true");

    // Release space and verify the edit saves cleanly.
    rmSync(`${ovPair.files.state}/root-fill`, { force: true });
    rmSync(`${DATA}/ov-squeeze`, { force: true });
    await wait("ov space restored", () => statfsSync(ovPair.files.state).bavail * statfsSync(ovPair.files.state).bsize > 2 << 20);
    const g2 = ovKeeper.gate(false, true);
    await wait("ov recovered gate", () => ovKeeper.gated.has(g2));
    same(ovKeeper.gatedIncomplete.get(g2), false, "ov recovered gate complete");
    same(Buffer.from(ovRecord.files.get(`${ovPair.work}/file.txt`) ?? []).toString(), "edited-under-squeeze\n", "ov edit saved after space restored");
  } finally {
    rmSync(`${ovPair.files.state}/root-fill`, { force: true });
    rmSync(`${DATA}/ov-squeeze`, { force: true });
    await ovPlace?.close();
    await ovPair.end();
    rmSync(lowerDir, { recursive: true, force: true });
  }
});

await wall("a second agent starting while the first works as its owner leaves both alive", async () => {
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => (a instanceof Error ? a.stack ?? a.message : String(a))).join(" "));
    origError(...args);
  };
  const openPlace = async (pair: Pair) => {
    const t0 = performance.now();
    const place = await Place.open({
      disk: pair.agent, state: pair.files.state, files: [{ path: pair.work, dir: pair.files.work }], owner: pair.owner,
      cgroup: pair.command.cgroup, output: { path: OUTPUT_IN_BOX, dir: pair.files.output },
      launch: ({ argv }, leaf) => ({ argv: pair.command.command(argv, { cgroup: leaf.dir }), env: BOX_ENV }),
    });
    const record = new FakeRecord(pair.agent);
    const keeper = new FakeKeeper(record);
    const events: string[] = [];
    let helloSeen = false;
    let readySeen = false;
    let closed = false;
    const [a, b] = link((head, to, n) => {
      if (head.t === "hello") helloSeen = true;
      if (head.t === "ready") readySeen = true;
      events.push(`+${Math.round(performance.now() - t0)}ms #${n} to=${to} ${JSON.stringify(head)}`);
      return undefined;
    });
    const origA = a.close.bind(a);
    const origB = b.close.bind(b);
    a.close = () => {
      closed = true;
      events.push(`+${Math.round(performance.now() - t0)}ms a.close`);
      origA();
    };
    b.close = () => {
      closed = true;
      events.push(`+${Math.round(performance.now() - t0)}ms b.close`);
      origB();
    };
    place.join(a);
    keeper.join(b);
    return {
      place,
      record,
      keeper,
      diag: () =>
        `us=${record.us} lot=${record.lot} own=${record.own} hello=${helloSeen} ready=${readySeen} closed=${closed} refusals=${JSON.stringify(keeper.refusals)} errors=${JSON.stringify(errors.slice(-5))} events=${events.slice(-20).join(" ; ")}`,
    };
  };
  const wait = async (what: string, target: Awaited<ReturnType<typeof openPlace>>, ready: () => boolean, ms = 15_000) => {
    for (const end = Date.now() + ms; !ready(); await Bun.sleep(10)) {
      must(Date.now() < end, `${what} (${target.diag()})`);
    }
  };
  const one = await openPlace(agents[0]!.pair);
  let two: Awaited<ReturnType<typeof openPlace>> | undefined;
  try {
    // Agent one works as its owner, driving JIT and GC inside User.as() so engine threads inherit empty caps.
    one.keeper.edit({ [`${agents[0]!.pair.work}/from-one`]: "first\n" });
    await wait("agent one first edit", one, () => one.record.us === one.record.lot);
    const user = new User(agents[0]!.pair.owner);
    user.as(() => {
      const hot = (n: number) => {
        let s = 0;
        for (let i = 0; i < n; i++) s = (s + i * 3) | 0;
        return s;
      };
      let acc = 0;
      for (let k = 0; k < 2000; k++) acc += hot(1000);
      const objs: unknown[] = [];
      for (let i = 0; i < 100_000; i++) objs.push({ i, pair: [i, acc] });
      Bun.gc(true);
      if (acc === -1) console.error(objs.length);
    });
    // Agent two starts its Place (new Tree -> new User) while agent one is live.
    two = await openPlace(agents[1]!.pair);
    two.keeper.edit({ [`${agents[1]!.pair.work}/from-two`]: "second\n" });
    await wait("agent two edit", two, () => two!.record.us === two!.record.lot);
    two.keeper.begin("read-two", ["cat", "from-two"], { cwd: agents[1]!.pair.work });
    await wait("agent two read", two, () => !!two!.record.ops.get("read-two")?.end);
    same(two.record.output("read-two")[0], "second\n", "agent two output");
    // Agent one goes on cleanly.
    one.keeper.edit({ [`${agents[0]!.pair.work}/from-one`]: "still-going\n" });
    await wait("agent one second edit", one, () => one.record.us === one.record.lot);
    one.keeper.begin("read-one", ["cat", "from-one"], { cwd: agents[0]!.pair.work });
    await wait("agent one read", one, () => !!one.record.ops.get("read-one")?.end);
    same(one.record.output("read-one")[0], "still-going\n", "agent one output");
  } finally {
    console.error = origError;
    await two?.place.close();
    await one.place.close();
  }
});

await wall("nothing of an agent is left once all have ended", async () => {
  for (const agent of agents) await agent.end();
  same(all.all(), [], "pairs");
  same(all.disks.running, false, "disk timer still running with no disks");
  const restarted = await all.make({ agent: "restarted", program: stand, limits: { memoryMb: 128, processes: 48 }, diskGb: 1 / 8 });
  try {
    same(all.disks.running, true, "disk timer did not start on mount after stopping");
  } finally {
    await restarted.end();
  }
  same(all.disks.running, false, "disk timer still running after unmount");
  same(held(), before, "what the machine holds");
});

done();
