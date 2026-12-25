// What an app under test needs of the phone fleetd starts in an agent's box, on the real emulator: the moment
// session_start answers, a web page opens by name over https inside the phone, and a server the agent runs on the box
// answers there at 10.0.2.2 and, after `adb reverse`, at localhost. Run by ./hosted-template-check.ts in a box of the
// image it built, or by itself on a Linux computer with KVM: bun scripts/android_phone_check.ts
import { connect } from "node:net";
import { AndroidSessions, type AndroidBox, type DeviceHost } from "../src/node/device/devices.ts";
import { sh, stopEmulator } from "../src/node/place/box_emulator.ts";

const PORT = 18_099;
const REVERSED = 18_098;
const PAGE = "fleetd phone check";
const THREAD = "phone-check";

/** How long the phone's first start may take: on a new computer, whose image is still being read in, its boot, or its
 * boot and its network, outlast one session_start, which then says to call again. */
const BOOT_MS = 4 * 60_000;

/** Starts an Android session in `box` as an agent's session_start does, and says what the phone can't reach. */
export async function phoneCheck(box: AndroidBox): Promise<string[]> {
  const host: DeviceHost = {
    inBox: () => box,
    call: async () => ({}),
    send() {},
    secrets: () => [],
    recordings: { open: () => ({ append() {}, filled() {}, end: async () => ({ files: [] }) }) },
  };
  const sessions = new AndroidSessions(host);
  const env = sessions.env(THREAD, "/usr/local/bin:/usr/bin:/bin").map(([k, v]) => `${k}='${v}'`).join(" ");
  // As the agent types it: plain adb, in its own environment.
  const adb = (args: string) => sh(box, `env -u ANDROID_ADB_SERVER_PORT ${env} adb ${args}`, 40);
  const failed: string[] = [];
  const reach = async (what: string, command: string, answer: string) => {
    const said = await adb(`shell "${command}"`).catch((e: Error) => e.message);
    const ok = said.includes(answer);
    console.log(`phone: ${ok ? "reached" : "didn't reach"} ${what}`);
    if (!ok) failed.push(`it didn't reach ${what}: ${said.trim().slice(0, 200) || "no answer"}`);
  };
  // The phone's shell has no curl. Its end stays open a second: adb reverse drops an answer to a half-closed one.
  const get = (host: string, port: number) => `(printf 'GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n'; sleep 1) | nc -w 5 ${host} ${port} 2>&1`;
  try {
    const until = Date.now() + BOOT_MS;
    const start = (): Promise<Record<string, unknown>> =>
      sessions.start(THREAD, "/", "the phone's check").catch((e: Error) => {
        if (!e.message.startsWith("The Android emulator is starting") || Date.now() > until) throw e;
        console.log(`phone: session_start called again: ${e.message}`);
        return start();
      });
    const started = await start();
    console.log(`phone: session_start answered in ${started.startMs} ms${started.offline === undefined ? "" : `, saying: ${started.offline}`}`);
    await sh(
      box,
      `setsid bun -e 'Bun.serve({ hostname: "127.0.0.1", port: ${PORT}, fetch: () => new Response("${PAGE}") }); setTimeout(() => process.exit(), 120000)' </dev/null >/dev/null 2>&1 &`,
    );
    await reach("a web page by name", get("example.com", 80), "HTTP/1.");
    // Android calls a network validated once it opened a page of its own by name over https.
    await reach("a page over https", "for i in 1 2 3 4 5 6 7 8 9 10; do dumpsys connectivity | grep NetworkAgentInfo{ | grep -o -m 1 IS_VALIDATED && break; sleep 1; done", "IS_VALIDATED");
    await reach("the box's server at 10.0.2.2", get("10.0.2.2", PORT), PAGE);
    await adb(`reverse tcp:${REVERSED} tcp:${PORT}`);
    await reach("the box's server at localhost, over adb reverse", get("localhost", REVERSED), PAGE);
  } catch (e) {
    failed.push((e as Error).message);
  } finally {
    if (sessions.live(THREAD)) await sessions.handle(THREAD, { id: "end", cwd: "/", call: { op: "session_end" } } as never).catch(() => {});
    sessions.letGo();
    await stopEmulator(box);
  }
  return failed;
}

if (import.meta.main) {
  const here: AndroidBox = {
    async run({ argv, cwd, env }) {
      const p = Bun.spawn(argv, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { exitCode: await p.exited, timedOut: false, outputTail: out + err };
    },
    write: async (path, data, mode) => void (await Bun.write(path, data, { createPath: true, mode })),
    read: async (path) => new Uint8Array(await Bun.file(path).arrayBuffer()),
    dial: (at, port) =>
      new Promise((ok, fail) => {
        const s = connect(port, at, () => ok(s)).once("error", fail);
      }),
  };
  const failed = await phoneCheck(here);
  for (const f of failed) console.error(`phone: ${f}`);
  process.exit(failed.length ? 1 : 0);
}
