// The real app in a window, driven as a person would over Rune's inspect socket, on a data folder of its own.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

const program = resolve(import.meta.dir, "../target/debug/fleetd-native");
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** `home` holds all it writes: its data in `data`, its output in `out`. Opened again on the same one, it starts again. */
export const open = async (home: string, theme: string, size = { width: 1000, height: 900 }) => {
  mkdirSync(home, { recursive: true });
  // macOS and Linux hold a socket's path to about 100 bytes, so it is named from its own folder.
  const socket = join(home, `s${String(Date.now() % 100_000)}`);
  // Cloud sign-in is offered, and never reached.
  const accounts = process.env.FLEETD_NATIVE_ACCOUNTS ?? "http://127.0.0.1:9";
  // The app runs once per person: with a runtime folder of its own, a run doesn't hand over to another one's app.
  chmodSync(home, 0o700);
  const app = Bun.spawn(["sh", "-c", 'ulimit -c 0; exec "$0" "$@" 2>>out', program, "--theme", theme, "--inspect-socket", socket], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, FLEETD_NATIVE_HOME: join(home, "data"), FLEETD_NATIVE_ACCOUNTS: accounts, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" },
    stdout: "ignore",
  });
  const line = await (async () => {
    for (let i = 0; i < 100; i++) {
      const s = connect(socket);
      if (await new Promise((done) => s.once("connect", () => done(true)).once("error", () => done(false)))) return s;
      await nap(100);
    }
    throw new Error(`the app didn't start, see ${home}/out`);
  })();
  const waiting = new Map<number, (answer: { result?: unknown; error?: { message: string } }) => void>();
  let rest = "";
  line.on("error", () => undefined);
  // An app that ended answers nothing more.
  let ended = false;
  line.on("close", () => {
    ended = true;
    for (const answer of waiting.values()) answer({ error: { message: `the app ended, see ${home}/out` } });
  });
  line.on("data", (bytes) => {
    const lines = (rest + String(bytes)).split("\n");
    rest = lines.pop() ?? "";
    for (const said of lines) {
      const answer = JSON.parse(said);
      waiting.get(answer.id)?.(answer);
    }
  });
  let id = 0;
  // An error names the step, never what was typed.
  const call = (method: string, params: Record<string, unknown>) =>
    new Promise((done, fail) => {
      if (ended) return fail(new Error(`${method}: the app ended, see ${home}/out`));
      const at = params.key ?? (method === "wait" ? params.text : (params.type ?? ""));
      waiting.set(++id, ({ result, error }) => (error ? fail(new Error(`${method} ${String(at)}: ${error.message}`)) : done(result)));
      line.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  await call("window.resize", size);
  const at = (key: string) => call("wait", { key, timeout: 8 });
  /** A press once it is there and in view: what has just come still glides into place. */
  const press = async (type: string, key: string) => {
    await at(key);
    for (let left = 100; ; left--) {
      try {
        return await call("input", { type, key });
      } catch (error) {
        if (left === 0 || !String(error).includes("is not shown")) throw error;
        await nap(20);
      }
    }
  };
  /** Turns the wheel over the window's middle, or `across` where a field there scrolls by itself, until `key` is in sight, a third down what scrolls; the refusal says how far. */
  const into = async (key: string, across = 0.6) => {
    await at(key);
    for (let left = 60; ; left--) {
      try {
        return await call("input", { type: "move", key });
      } catch (error) {
        const [, y, , , , top, , height] = String(error).match(/-?[\d.]+(?=[,\]])/g)?.slice(-8).map(Number) ?? [];
        if (left === 0 || y === undefined || top === undefined || height === undefined) throw error;
        await call("input", { type: "wheel", x: size.width * across, y: size.height * 0.5, dy: top + height / 3 - y });
        await nap(50);
      }
    }
  };
  return {
    into,
    see: (text: string, timeout = 8) => call("wait", { text, timeout }),
    at,
    tap: (key: string) => press("tap", key),
    twice: (key: string) => press("double-click", key),
    menu: (key: string) => press("secondary-click", key),
    type: (text: string) => call("input", { type: "type", text }),
    key: (name: string, more: { cmd?: boolean; shift?: boolean } = {}) => call("input", { type: "key", name, ...more }),
    /** Turns the wheel over it: up is above zero. */
    wheel: (key: string, dy: number) => call("input", { type: "wheel", key, dy }),
    /** The first key of the computer with one more, `code` where that one sits. */
    chord: (name: string, code: string) => call("input", { type: "key", name, cmd: true, code }),
    snap: async (path: string) => {
      await nap(400);
      rmSync(path, { force: true });
      await call("snap", { path });
    },
    /** Ends it, as a crash in a system library does with SIGABRT. */
    end: async (signal: NodeJS.Signals = "SIGTERM") => {
      app.kill(signal);
      await app.exited;
      line.destroy();
    },
  };
};
