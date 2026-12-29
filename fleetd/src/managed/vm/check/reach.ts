// The way out, from inside a machine: this is the machine's program for ./out.ts, which gives the machine a real
// cable and a real network behind it. Two agents get their boxes, and each kind of box is asked to reach what it
// may and what it must not: a command box gets out to public addresses by name and to nothing below or beside its
// machine; a program box gets nowhere. What is refused is first shown to answer when the machine itself asks.
import { readFileSync } from "node:fs";
import { Masker } from "../../../node/mask.ts";
import { cloneUrl } from "../../../shared/git_host.ts";
import { programs } from "../../driver/index.ts";
import { RUN, boot } from "../guest/machine.ts";
import { pairs } from "../guest/pairs.ts";
import { BOX_ENV, MODEL_PORT, MODEL_URL, type Pair, type Program } from "../pair.ts";
import { standInNetwork } from "./network.ts";
import { doorWalls } from "./programs/door.ts";
import { ROWS } from "./programs/rows.ts";
import { askWeb, must, output, same, walls } from "./walls.ts";

/** Where ./out.ts listens: on the machine's gateway (the server below it) and on a private address beside that. */
export const NEIGHBOUR = "192.168.77.1";
export const LISTENER = 8000;
/** Where a server's supplier keeps its own services, whoever the supplier is. */
const LINK_LOCAL = "169.254.169.254";
/** More that is nobody's to ask, where ./out.ts listens as well: the kinds of private address the server and the neighbour aren't. */
export const BESIDE = [LINK_LOCAL, "172.16.0.1", "100.64.0.1"];
/** And where it listens for anyone: an address kept for examples, which the machine's rules take as a public one. */
export const PUBLIC = "203.0.113.1";

if (import.meta.main) {
  const machine = await boot();
  const all = pairs(machine);
  const { wall, done } = await walls();
  const gateway = /fleetd\.net=[^, ]+,([^, ]+)/.exec(readFileSync("/proc/cmdline", "utf8"))?.[1];
  const stand: Program = { name: "stand-in", files: "/usr/local/bin", start: "bun", keeps: [], shares: [], own: [], web: programs.claude.web, memoryMb: 384, processes: 64 };
  const shell = (pair: Pair, line: string) => output(pair.command.command(["bash", "-c", line]));
  const made: Pair[] = [];

  await wall("two agents get their boxes in a machine with a way out", async () => {
    must(gateway, "the machine was started without a network");
    for (const agent of ["a", "b"]) made.push(await all.make({ agent, program: stand, limits: { memoryMb: 512, processes: 96 }, diskGb: 0.25 }));
  });
  const [a, b] = made as [Pair, Pair];

  await wall("a command box gets a page over https, by name", async () => {
    const page = await shell(a, "curl -sS -m 30 -o /dev/null -w '%{http_code}' https://example.com");
    same([page.code, page.out], [0, "200"], `the page: ${page.err}`);
  });
  await wall("git in a command box reads a public repository and clones it", async () => {
    const head = await shell(b, `git ls-remote ${cloneUrl("git/git")} HEAD`);
    must(head.code === 0 && /^[0-9a-f]{40}\tHEAD$/.test(head.out), `ls-remote: ${JSON.stringify(head)}`);
    const clone = await shell(b, `cd && git clone -q --depth 1 ${cloneUrl("octocat/Hello-World")} cloned && ls cloned`);
    must(clone.code === 0 && clone.out.includes("README"), `clone: ${JSON.stringify(clone)}`);
  });
  await wall("a command box gets a package from the registry", async () => {
    const add = await shell(a, "mkdir ~/package && cd ~/package && echo '{}' > package.json && bun add is-number >/dev/null 2>&1; ls node_modules");
    same([add.code, add.out], [0, "is-number"], `bun add: ${add.err}`);
  });
  await wall("a command box reaches nothing below or beside its machine: not the server, a private neighbour, the supplier's own address or the other agent", async () => {
    // Both listeners answer the machine itself, so a box that gets no answer was refused and didn't just find nothing.
    for (const address of [gateway, NEIGHBOUR]) same(await fetch(`http://${address}:${LISTENER}`).then((got) => got.text()), "the server", `asked from the machine, ${address}`);
    const other = (await shell(b, "hostname -I")).out;
    must(/^10\.255\.\d+\.\d+$/.test(other), `the other agent's address: ${other}`);
    for (const address of [gateway, NEIGHBOUR, LINK_LOCAL, other]) {
      const got = await shell(a, `curl -sS -m 5 -o /dev/null -w '%{http_code}' http://${address}:${LISTENER}`);
      must(got.code !== 0 && got.out === "000", `a command box got to ${address}: ${JSON.stringify(got)}`);
    }
  });
  await wall("a program box has no way out, by name or by address", async () => {
    const ask = (url: string) => `await fetch(${JSON.stringify(url)}).then((got) => "got " + got.status, (error) => "none " + (error.code ?? error.name))`;
    const got = await output(a.program.command(["-e", `console.log(${ask("https://example.com")}, "|", ${ask("http://1.1.1.1")})`]));
    must(/^none \S+ \| none \S+$/.test(got.out), `the program box: ${JSON.stringify(got)}`);
  });
  await wall("a program started as Claude Code is gets a page over https through its web door, by name, and its model door as before", async () => {
    // The stand-in runs with what Claude Code's own row gives the program: nothing here names the door.
    const start = ROWS.find((row) => row.name === "claude")!.start(a.work, crypto.randomUUID());
    const { env } = programs.claude.prepare(start, "", MODEL_URL).start(undefined, a.doors, () => new Masker());
    const model = Bun.serve({ unix: a.doors.model, fetch: () => new Response("the model door") });
    const ask = (url: string) => `await fetch(${url}).then(async (got) => got.status + " " + (await got.text()).includes("Example Domain"), (error) => "none " + (error.code ?? error.name))`;
    const code = `console.log(${ask(`"https://example.com"`)}, "|", await fetch(process.env.ANTHROPIC_BASE_URL).then((got) => got.text(), (error) => "none " + (error.code ?? error.name)))`;
    try {
      const ran = Bun.spawn(a.program.command(["-e", code]), { env: { ...BOX_ENV, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      const [out, err] = await Promise.all([new Response(ran.stdout).text(), new Response(ran.stderr).text()]);
      same(out.trim(), "200 true | the model door", `the page and the model door: ${err}`);
    } finally {
      await model.stop(true);
    }
  });
  await wall("the web door reaches no more than the command box: not the server, a private neighbour, the supplier's own address, the other agent, the box itself or the model door", async () => {
    const other = (await shell(b, "hostname -I")).out;
    const own = (await shell(a, "hostname -I")).out;
    Bun.spawn(a.command.command(["bun", "-e", `Bun.serve({ port: ${LISTENER}, hostname: "0.0.0.0", fetch: () => new Response("the box") })`]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
    for (const host of ["127.0.0.1", own]) same((await shell(a, `curl -sS -m 5 --retry 5 --retry-connrefused http://${host}:${LISTENER}`)).out, "the box", `the box's own listener, asked there at ${host}`);
    const through = async (lines: string[]) => JSON.parse((await output(a.program.command(["-e", askWeb(lines)]))).out) as string[];
    same(await through(["CONNECT example.com:443 HTTP/1.1"]), ["HTTP/1.1 200 Connection established"], "a public name");
    const hosts = [`${gateway}:${LISTENER}`, `${NEIGHBOUR}:${LISTENER}`, `${LINK_LOCAL}:${LISTENER}`, `${other}:${LISTENER}`, `${own}:${LISTENER}`, `127.0.0.1:${LISTENER}`, `localhost:${LISTENER}`, `127.0.0.1:${MODEL_PORT}`];
    const got = await through(hosts.map((host) => `CONNECT ${host} HTTP/1.1`));
    hosts.forEach((host, i) => same(got[i], "HTTP/1.1 502 Bad Gateway", `through the web door, ${host}`));
  });
  // For each program with a web door, the door's four tests with that program's settings (./programs/door.ts).
  await doorWalls({ wall, all, stand, a, b, port: LISTENER, open: PUBLIC, shut: [gateway!, NEIGHBOUR, ...BESIDE] });
  await wall("a workspace's private network opens nothing beside it: not the server, a private neighbour, the supplier's own address by number or by name, or the other agent, which has none of it", async () => {
    const other = (await shell(b, "hostname -I")).out;
    const own = standInNetwork(a, `${RUN}/check-net`);
    const get = async (pair: Pair, host: string, port = LISTENER) => (await shell(pair, `curl -sS -m 5 http://${host}:${port}`)).out;
    const inside = "100.64.0.1";
    must(BESIDE.includes(inside), "no listener stands beside the machine at an address of the private network");
    Bun.spawn(b.command.command(["bun", "-e", `Bun.serve({ port: ${LISTENER}, hostname: "0.0.0.0", fetch: () => new Response("the box") })`]), { stdio: ["ignore", "ignore", "ignore"], env: BOX_ENV });
    same((await shell(b, `curl -sS -m 5 --retry 5 --retry-connrefused http://${other}:${LISTENER}`)).out, "the box", "the other agent's listener, asked there");
    await own.net.set("team.ts.net");
    try {
      // What answers at the network's addresses is the workspace's gateway, never what the server's own network has there.
      same([await get(a, inside, 8080), await get(a, "tool", 8080)], [`a ${inside}:8080 0`, "a tool:8080 0"], "the private network itself");
      for (const host of [inside, gateway!, NEIGHBOUR, ...BESIDE, "metadata.team.ts.net", other]) same(await get(a, host), "", `a command box with a private network got to ${host}`);
      must(own.asked.includes("name metadata.team.ts.net"), "the name of the supplier's address wasn't looked up");
      for (const host of [inside, "tool.team.ts.net"]) same(await get(b, host, 8080), "", `the other agent got to ${host}`);
      const page = await shell(a, "curl -sS -m 30 -o /dev/null -w '%{http_code}' https://example.com");
      same(page.out, "200", `a public page by name, beside it: ${page.err}`);
    } finally {
      await own.close();
    }
  });
  await wall("both agents end", async () => {
    for (const pair of made) await pair.end();
  });
  done();
}
