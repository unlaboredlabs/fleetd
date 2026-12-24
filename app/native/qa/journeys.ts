// Both ways in, and what can go wrong on them, in the real app: from an empty data folder to a chat, against
// accounts.ts. Each journey is a fresh app with a home of its own; pictures of every step go to `out`.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a bun app/native/qa/journeys.ts <out> [light|dark] [journey…]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const native = resolve(import.meta.dir, "..");
const [dir, theme = "light", ...only] = process.argv.slice(2);
if (!dir) throw new Error("journeys.ts <out> [light|dark] [journey…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));

const service = Bun.spawn(["bun", join(import.meta.dir, "accounts.ts"), "0"], { stdout: "pipe", stderr: "ignore" });
const { accounts, own }: { accounts: string; own: string } = JSON.parse(
  new TextDecoder().decode((await service.stdout.getReader().read()).value),
);
const qa = async (what: string, hub = "own") =>
  (await fetch(`${accounts}/qa/${what}?hub=${hub}`, { method: "POST" })).text();

/** The app in a window of the smallest size, driven over Rune's inspect socket. */
const open = async (name: string, home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-home-"))) => {
  // The browser: it only notes the address.
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin/xdg-open"), `#!/bin/sh\necho "$1" >> "${home}/opened"\n`, { mode: 0o755 });
  const app = Bun.spawn([join(native, "target/debug/fleetd-native"), "--theme", theme, "--inspect-socket", join(home, "s")], {
    env: {
      ...process.env,
      HOME: home,
      PATH: `${home}/bin:${process.env.PATH}`,
      FLEETD_NATIVE_HOME: join(home, "data"),
      FLEETD_NATIVE_ACCOUNTS: accounts,
      // Its own session: beside another copy of the app, and never in this machine's keyring.
      XDG_RUNTIME_DIR: home,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/no-bus`,
    },
    stdout: "ignore",
    stderr: Bun.file(join(home, "log")),
  });
  const socket = await (async () => {
    for (let i = 0; i < 100; i++) {
      const s = connect(join(home, "s"));
      if (await new Promise((done) => s.once("connect", () => done(true)).once("error", () => done(false)))) return s;
      await nap(100);
    }
    throw new Error(`${name}: the app didn't start, see ${home}/log`);
  })();
  const waiting = new Map<number, (answer: { result?: unknown; error?: { message: string } }) => void>();
  let rest = "";
  socket.on("data", (bytes) => {
    const lines = (rest + bytes).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const answer = JSON.parse(line);
      waiting.get(answer.id)?.(answer);
    }
  });
  let id = 0;
  const call = (method: string, params: object) =>
    new Promise((done, fail) => {
      waiting.set(++id, ({ result, error }) =>
        error ? fail(new Error(`${name}: ${method} ${JSON.stringify(params)}: ${error.message}`)) : done(result),
      );
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  await call("window.resize", { width: 900, height: 560 });
  await call("window.appearance", { reduceMotion: true });
  return {
    home,
    see: (text: string, timeout = 8) => call("wait", { text, timeout }),
    gone: async (text: string) => {
      for (let i = 0; i < 100; i++) {
        if (await call("wait", { text, timeout: 0.05 }).then(() => false, () => true)) return;
        await nap(100);
      }
      throw new Error(`${name}: still says ${text}`);
    },
    tap: async (key: string) => {
      await call("wait", { key, timeout: 8 });
      await call("input", { type: "tap", key });
    },
    type: (text: string) => call("input", { type: "type", text }),
    key: (name: string, more = {}) => call("input", { type: "key", name, ...more }),
    snap: async (step: string) => {
      await nap(400);
      const path = join(out, `${name}-${step}-${theme}.png`);
      rmSync(path, { force: true });
      await call("snap", { path });
    },
    /** What the person does on the sign-in page. */
    browser: async (as: string) => {
      for (let i = 0; i < 50 && !(await Bun.file(join(home, "opened")).exists()); i++) await nap(100);
      const page = readFileSync(join(home, "opened"), "utf8").trim().split("\n").pop();
      await fetch(`${page}&as=${as}`);
    },
    close: async () => {
      app.kill();
      await app.exited;
    },
  };
};
type App = Awaited<ReturnType<typeof open>>;

const signIn = async (app: App, as: string) => {
  await app.tap("signin.cloud");
  await app.see("Continue in your browser");
  await app.snap("waiting");
  await app.browser(as);
};

const journeys: Record<string, (app: App) => Promise<unknown>> = {
  own: async (app) => {
    await app.snap("ways");
    await app.tap("signin.own");
    await app.snap("form");
    await app.tap("signin.address");
    await app.type(own);
    await app.key("Tab");
    await app.type("ABCD-2345");
    await app.key("Tab");
    await app.key("Enter");
    await app.see("already used");
    await app.snap("wrong-code");
    // The caret is back in the code after the button, reached by keyboard, was pressed.
    await app.key("a", { cmd: true });
    await app.type(await qa("code"));
    await app.key("Enter");
    await app.see("Billing");
    await app.snap("in");
    await qa("down");
    await app.see("Nothing is listening");
    await app.snap("down");
    await qa("up");
    await app.gone("Offline");
    await app.snap("up");
    await qa("revoke");
    await app.see("The workspace refused the key", 15);
    await app.snap("revoked");
    // The caret waits in the code, as in today's app.
    await app.type(await qa("code"));
    await app.key("Enter");
    await app.see("Billing");
  },
  ada: async (app) => {
    await signIn(app, "ada");
    await app.see("Billing");
    await app.snap("in");
    await app.close();
    const again = await open("ada", app.home);
    await again.see("Billing").finally(again.close);
  },
  robin: async (app) => {
    await signIn(app, "robin");
    await app.see("harbour");
    await app.snap("invited");
    await app.tap("signin.join");
    await app.see("juniper");
    await app.tap("signin.later");
    await app.see("Billing");
    await app.snap("in");
  },
  sam: async (app) => {
    await signIn(app, "sam");
    await app.see("No workspace yet");
    await app.snap("none");
    await app.tap("signin.make");
    await app.see("Billing", 15);
    await app.snap("in");
  },
  kit: async (app) => {
    await signIn(app, "kit");
    await nap(1500);
    await app.snap("refused");
  },
  none: async (app) => {
    await signIn(app, "none");
    await nap(1500);
    await app.snap("back");
  },
};

let failed = 0;
for (const [name, journey] of Object.entries(journeys)) {
  if (only.length > 0 && !only.includes(name)) continue;
  const app = await open(name);
  try {
    await journey(app);
    console.log(`${name}: in`);
  } catch (error) {
    failed++;
    await app.snap("failed").catch(() => undefined);
    console.log(`${name}: ${error instanceof Error ? error.message : error}\n  ${app.home}/log`);
  }
  await app.close();
}
service.kill();
process.exit(failed > 0 ? 1 : 0);
