// A browser for agents after a plain install: Chrome's temp dir short enough for its socket, Node.js brought to a
// machine without it, and, where Chrome doesn't start, the reason and the command that mends it: on the heartbeat (the
// machine's page, the doctor, where sessions go), to the agent, and in `fleetd init`.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hereOnly } from "../../src/hub/machine_roles/placement.ts";
import { browserSessions } from "../../src/hub/doctor/checks.ts";
import { findChrome, installDir, launch, Pool } from "../../src/node/browser/chrome.ts";
import { type BrowserHealth, librariesCommand, readHealth, startTrouble, writeHealth } from "../../src/node/browser/health.ts";
import { Broker, start } from "../../src/node/browser/index.ts";
import type { Launched } from "../../src/node/browser/launch_args.ts";
import { shortTmp } from "../../src/node/browser/short_tmp.ts";
import { withBrowser } from "../../src/node/hosts/index.ts";
import { changesMade } from "../../src/node/secrets/files.ts";
import { scratchBusy } from "../../src/node/storage_guard.ts";
import { browserStep, type BrowserStepDeps } from "../../src/cli/setup/browser_step.ts";
import type { Checklist } from "../../src/cli/setup/checklist.ts";
import { tempHome } from "../helpers.ts";
import { testNode } from "../node_helpers.ts";

const linux = test.skipIf(process.platform !== "linux");
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const LACKS = "chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory";

function home(): string {
  const t = tempHome();
  cleanups.push(t.done);
  return t.dir;
}

/** `name` in `dir`, a script. */
function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/bash\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

/** A Chrome as far as its launch goes: it stops where its socket's path would be too long, as the real one does, else
 * writes down its environment and answers on its pipe until that closes. */
const stubChrome = (dir: string) =>
  script(
    dir,
    "chrome",
    `[ "$1" != --version ] || { echo "Chromium 140.0.0.0"; exit 0; }
if [ $((\${#TMPDIR} + 45)) -gt 107 ]; then echo "FATAL: Socket path too long: $TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket" >&2; exit 133; fi
printf '%s\\n%s\\n' "$TMPDIR" "$TMP" > "$0.env"
while IFS= read -r -d '' m <&3; do id="\${m#*\\"id\\":}"; printf '{"id":%s,"result":{}}\\0' "\${id%%[!0-9]*}" >&4; case "$m" in *Browser.close*) exit 0;; esac; done
`,
  );

/** A node's own temp dir, deeper than any Chrome's socket fits under. */
function deepTmp(): string {
  const dir = join(home(), "a-long-user-name-and-home".repeat(3), "own-tmp", crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  return dir;
}

function withEnv(name: string, value: string): void {
  const was = process.env[name];
  process.env[name] = value;
  cleanups.push(() => void (was === undefined ? delete process.env[name] : (process.env[name] = was)));
}

linux("Chrome starts under a temp dir too deep for its socket, and the clean-up still sees it uses that folder", async () => {
  const tmp = deepTmp();
  withEnv("TMPDIR", tmp);
  const dir = home();
  const chrome = stubChrome(dir);
  const browser = await launch(chrome, join(dir, "profiles"), true);
  const [short, own] = readFileSync(`${chrome}.env`, "utf8").split("\n");
  cleanups.push(() => rmSync(short!, { force: true }));
  expect(own).toBe(tmp);
  expect(readlinkSync(short!)).toBe(tmp);
  expect(await scratchBusy([tmp])).toBe(true);
  await browser.close();
  expect(await scratchBusy([tmp])).toBe(false);
});

linux("the short link: this user's own and reused, another's file of its name left alone, gone ones cleared", () => {
  // Short itself, as a user's runtime dir is.
  const runtime = mkdtempSync("/tmp/run-");
  cleanups.push(() => rmSync(runtime, { recursive: true, force: true }));
  expect(shortTmp("/tmp/x", runtime)).toBe("/tmp/x");
  const dir = deepTmp();
  const link = shortTmp(dir, runtime);
  expect(link.startsWith(`${runtime}/fleetd-tmp-`)).toBe(true);
  expect(shortTmp(dir, runtime)).toBe(link);
  // Its name taken by something else: that stays as it is, and the link gets another name.
  rmSync(link);
  writeFileSync(link, "not ours");
  const other = shortTmp(dir, runtime);
  expect(other).not.toBe(link);
  expect(readlinkSync(other)).toBe(dir);
  expect(readFileSync(link, "utf8")).toBe("not ours");
  // The next one made clears the links whose folder is gone, and nothing else.
  rmSync(dir, { recursive: true });
  const next = shortTmp(deepTmp(), runtime);
  expect(() => lstatSync(other)).toThrow();
  expect(existsSync(link)).toBe(true);
  expect(existsSync(next)).toBe(true);
});

test("a Chrome that is gone before it is spoken to is reported in its own words", async () => {
  const dir = home();
  const chrome = script(dir, "chrome", `echo "${LACKS}" >&2\nexit 127\n`);
  // The pipe breaks under the first command in some of the launches only.
  const said = await Promise.all(Array.from({ length: 40 }, () => launch(chrome, join(dir, "profiles"), true).then(() => "started", (e: Error) => e.message)));
  expect(said.filter((s) => !s.includes("libglib-2.0.so.0"))).toEqual([]);
});

test("Chrome for ARM Linux is found where Playwright unpacks it", () => {
  const root = home();
  const bin = join(root, "chromium-1248", "chrome-linux-arm64");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "chrome"), "");
  writeFileSync(join(bin, "../INSTALLATION_COMPLETE"), "");
  expect(findChrome(root)).toBe(join(bin, "chrome"));
});

test("a machine without Node.js gets it first, and a failed install is said with its reason", async () => {
  const t = testNode();
  cleanups.push(() => t.done());
  const steps: string[] = [];
  const step = (name: string, fail = false) => async () => {
    steps.push(name);
    if (fail) throw new Error("the network is away");
  };
  const broker = start(t.node, new Broker(t.node, undefined, { warm: 0, installer: { nodejs: step("node"), agentBrowser: step("agent-browser"), chrome: step("chrome", true) } }));
  cleanups.push(() => broker.shutdown());
  broker.prepare();
  while (broker.health().state !== "failed") await Bun.sleep(5);
  expect(steps).toEqual(["node", "agent-browser", "chrome"]);
  expect(broker.health().detail).toContain("Chrome isn't installed: ");
  expect(broker.health().detail).toContain("the network is away");
});

linux("a Chrome that lacks a library: the agent, the machine's line and setup's file say so with the command, until it starts", async () => {
  const t = testNode();
  cleanups.push(() => t.done());
  const nodeHome = t.node.home;
  const root = join(installDir(nodeHome), "chromium-1248", "chrome-linux64");
  mkdirSync(root, { recursive: true });
  script(root, "chrome", `echo "${LACKS}" >&2\nexit 127\n`);
  const broker = start(t.node, new Broker(t.node, undefined, { warm: 1 }));
  cleanups.push(() => broker.shutdown());
  broker.ready(join(root, "chrome"));
  while (broker.health().state !== "failed") await Bun.sleep(5);
  const health = broker.health();
  expect(health.detail).toContain("lacks libraries it needs (libglib-2.0.so.0 first)");
  expect(health.fix).toBe(librariesCommand());
  await changesMade();
  expect(readHealth(nodeHome)).toEqual(health);
  // On a profile of a bot's: launched there and then, as on a machine without socat.
  const profile = join(home(), "profile");
  const session = () => (broker as unknown as { launchHere: (thread: string, profile: string) => Promise<Launched> }).launchHere("t1", profile);
  await expect(session()).rejects.toMatchObject({ message: expect.stringContaining("libglib-2.0.so.0"), fix: expect.stringContaining(health.fix ?? "say so in your result") });
  // The libraries came: the next launch works, and everything says so with no restart.
  stubChrome(root);
  const browser = await session();
  await browser.close?.();
  expect(broker.health()).toEqual({ state: "ready", detail: "Chrome starts here" });
  await changesMade();
  expect(readHealth(nodeHome)?.state).toBe("ready");
});

test("tries while the libraries were missing don't put off the tries after", async () => {
  let why = LACKS;
  const pool = new Pool<Launched>(async () => Promise.reject(new Error(why)), 0);
  for (let i = 0; i < 6; i++) await pool.take().catch(() => {});
  why = "something else";
  await pool.take().catch(() => {});
  expect(pool.failing).toEqual({ why: "something else", times: 1 });
});

test("the command that adds Chrome's libraries, by package manager, and the same list the installer uses", () => {
  const has = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
  expect(librariesCommand(has("apt-get", "sudo"), () => true)).toStartWith("sudo apt-get update && sudo apt-get install -y libnss3 libatk-bridge2.0-0t64 libcups2t64 ");
  expect(librariesCommand(has("apt-get"), () => false)).toStartWith("apt-get update && apt-get install -y libnss3 libatk-bridge2.0-0 libcups2 ");
  expect(librariesCommand(has("dnf", "sudo"))).toStartWith("sudo dnf install -y nss ");
  expect(librariesCommand(has("pacman", "sudo"))).toStartWith("sudo pacman -S --needed ");
  expect(librariesCommand(has())).toBeUndefined();
  expect(startTrouble(LACKS, () => undefined)).toEqual({ state: "failed", detail: expect.stringContaining("install them with its package manager") });
  const installer = readFileSync(join(import.meta.dir, "../../../site/install.sh"), "utf8");
  const listed = /^ {2}libs="(libnss3 [^"]+)"$/m.exec(installer)?.[1];
  for (const t64 of ["t64", ""]) {
    expect(librariesCommand(has("apt-get"), () => t64 !== "")).toEndWith(`install -y ${listed?.replaceAll("$t", t64)}`);
  }
});

const HOSTS = [{ host: "browser" as const, ready: true, detail: "Chrome" }];
const BROKEN: BrowserHealth = { state: "failed", detail: "Chrome doesn't start here: this machine lacks libraries it needs", fix: "sudo apt-get install -y libnss3" };

test("the machine's line, the doctor and a refused session carry the reason and the command", () => {
  const [line] = withBrowser(HOSTS, BROKEN);
  expect(line).toMatchObject({ host: "browser", ready: false, detail: BROKEN.detail, fix: BROKEN.fix });
  expect(withBrowser(HOSTS, { state: "installing", detail: "Installing Chrome" })[0]).toMatchObject({ ready: true, detail: "Installing Chrome" });
  expect(withBrowser(HOSTS, undefined)).toBe(HOSTS);

  const said = browserSessions("box", false, [line!]);
  expect(said).toMatchObject({ id: "box/browser", status: "warn", message: `Agents on box can't use a browser. ${BROKEN.detail}.` });
  expect(JSON.stringify(said?.fix)).toContain(BROKEN.fix!);
  expect(browserSessions("box", false, withBrowser(HOSTS, { state: "ready", detail: "Chrome starts here" }))).toMatchObject({ status: "ok" });
  expect(browserSessions("box", false, undefined)).toBeUndefined();

  const refused = hereOnly("box", "browser", { machineId: "box", name: "box", sessions: true, hosts: [line] } as unknown as Parameters<typeof hereOnly>[2]);
  expect(refused.fix).toContain(`mend it by running on box: ${BROKEN.fix}`);
});

/** Setup's browser step against a node that says `healths` in turn, an answer to its offer, and a clock of its own. */
async function step(healths: (BrowserHealth | undefined)[], { may = true, yes = true, fixed = undefined as BrowserHealth | undefined } = {}) {
  let now = 0;
  const said: string[] = [];
  const ran: string[] = [];
  const say = (kind: string) => (...words: unknown[]) => void said.push([kind, ...words].join(" "));
  const list = { start: () => {}, progress: () => {}, stopSpinner: () => {}, done: say("done"), skipped: say("skipped"), warn: say("warn"), todo: say("todo") } as unknown as Checklist;
  const deps: BrowserStepDeps = {
    health: () => (healths.length > 1 ? healths.shift() : healths[0]),
    mayFix: () => may,
    run: (command) => {
      ran.push(command);
      if (fixed) healths = [fixed];
      return true;
    },
    sleep: async (ms) => void (now += ms),
    now: () => now,
  };
  await browserStep(list, "/none", async () => yes, deps);
  return { said, ran, now };
}
const READY: BrowserHealth = { state: "ready", detail: "Chrome starts here" };

test("setup claims a browser only once one started, and adds what's missing or leaves the command", async () => {
  expect((await step([undefined, { state: "installing", detail: "Installing Chrome" }, READY])).said).toEqual(["done Agents' browser works: Chrome starts on this machine"]);
  expect(await step([BROKEN], { fixed: READY })).toMatchObject({ ran: [BROKEN.fix], said: ["done Agents' browser works: Chrome starts on this machine"] });
  for (const how of [{ yes: false }, { may: false }]) {
    const left = await step([BROKEN], how);
    expect(left.ran).toEqual([]);
    expect(left.said).toEqual([`todo Agents' browser ${BROKEN.detail} add the libraries agents' browser needs ${BROKEN.fix}`]);
  }
  // Nothing heard, or an install that takes long: no tick, and setup goes on.
  const silent = await step([undefined]);
  expect(silent.said[0]).toStartWith("skipped Agents' browser not checked");
  expect(silent.now).toBeLessThan(20_000);
  expect((await step([{ state: "installing", detail: "Installing Chrome" }])).said[0]).toStartWith("skipped Agents' browser still installing");
});

test("a health file from a node that is gone says nothing", async () => {
  const dir = home();
  await writeHealth(dir, READY);
  expect(readHealth(dir)).toEqual(READY);
  const path = join(dir, "browser", "health.json");
  writeFileSync(path, readFileSync(path, "utf8").replace(/"pid":\d+/, '"pid":2147483646'));
  expect(readHealth(dir)).toBeUndefined();
});
