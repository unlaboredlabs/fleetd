// The native link against a throwaway workspace on a bad network: `fleetd-link` beside today's own client, through the
// same proxy (scripts/netem.ts), on the same history. For each profile: connect, a session of three streamed replies,
// and a cut in the middle of a fourth; and every message's text held against the hub's own at the end.
//
//   bun scripts/net-app/hub.ts --history 300 --projects 24 > rig.json &
//   bun app/native/qa/link.ts --rig rig.json --bin <fleetd-link> [--profiles clean,3g] [--cut 5] [--only cut]
//
// Then, each once: the hub gone and back in the middle of a reply, a message sent meanwhile, and a hub newer than
// the app (a proxy that adds fields, kinds and frames this build has never heard of). Today's client is measured by
// `bun scripts/net-app/desktop.ts --rig rig.json --profiles …`, which asks the hub for the same page.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROFILES, startNetem } from "../../../scripts/netem.ts";

const flag = (name: string, d = "") => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? d : (process.argv[i + 1] ?? d);
};
interface Rig { hub: string; key: string; control: number }
const rig = JSON.parse(readFileSync(flag("rig"), "utf8").split("\n")[0] ?? "") as Rig;
const hubPort = Number(new URL(rig.hub).port);
const only = flag("only").split(",").filter(Boolean);
const wants = (part: string) => only.length === 0 || only.includes(part);
const BOT = "lab-a/p1";
const control = <T>(path: string) => fetch(`http://127.0.0.1:${String(rig.control)}${path}`).then((r) => r.json() as Promise<T>);
interface Truth { messageId: string; seq: number; text: string; state: string }

interface Message { seq: number; id: string; text: string; whole: boolean; streaming: boolean; clientId?: string; failed?: string }
type Said =
  | { t: "conn"; at: string; protocol?: number; resumed?: boolean }
  | { t: "message"; bot: string; message: Message }
  | { t: "page"; bot: string; messages: Array<Message> }
  | { t: "delta"; bot: string; id: string; append: string }
  | { t: "bytes"; down: number; up: number }
  | { t: "bots"; count: number }
  | { t: "other"; name: string };

/** One `fleetd-link` on a folder of its own, the messages as its events build them. */
const open = async (url: string) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-link-"));
  writeFileSync(join(dir, "key"), rig.key);
  const child = Bun.spawn([flag("bin"), dir, "--json"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" },
  });
  const messages = new Map<string, Message>();
  const waiters: Array<{ match: (s: Said) => boolean; done: (at: number) => void }> = [];
  const twice: Array<string> = [];
  const heard = (said: Said) => {
    if (said.t === "message") {
      // The hub's copy takes the place of the one shown while it was on its way.
      if (said.message.clientId !== undefined) messages.delete(said.message.clientId);
      messages.set(said.message.id || (said.message.clientId ?? ""), said.message);
    }
    if (said.t === "page") for (const m of said.messages) messages.set(m.id, m);
    if (said.t === "delta") {
      const m = messages.get(said.id);
      if (m === undefined) twice.push(`words for ${said.id}, which was never shown`);
      else m.text += said.append;
    }
    for (const w of [...waiters]) if (w.match(said)) (waiters.splice(waiters.indexOf(w), 1), w.done(performance.now()));
  };
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith("{")) heard(JSON.parse(line) as Said);
    }
  })();
  const next = (match: (s: Said) => boolean, ms = 90_000) =>
    new Promise<number>((resolve) => {
      waiters.push({ match, done: resolve });
      setTimeout(() => { resolve(Number.NaN); }, ms);
    });
  const say = (line: string) => {
    child.stdin.write(`${line}\n`);
    child.stdin.flush();
  };
  /** What differs from the hub's own copy, of the messages here. */
  const wrong = async () => {
    const truth = await control<Array<Truth>>("/truth");
    const of = new Map(truth.map((m) => [m.messageId, m]));
    const bad = [...messages.values()].flatMap((m) => {
      const t = of.get(m.id);
      if (t === undefined) return [`${m.id || String(m.clientId)} isn't the hub's`];
      // A message shown as bubbles has its words cut apart: only its length can't be compared then.
      return m.whole && m.text !== t.text ? [`${m.id} differs: ${String(m.text.length)} of ${String(t.text.length)}`] : [];
    });
    const seqs = [...messages.values()].map((m) => m.seq).sort((a, b) => a - b);
    const gaps = seqs.filter((s, i) => i > 0 && s !== (seqs[i - 1] ?? 0) + 1);
    return [...bad, ...twice, ...gaps.map((s) => `a gap before ${String(s)}`)];
  };
  say(`key ${url} ${join(dir, "key")}`);
  return { child, say, next, messages, wrong, stop: () => { child.kill(); } };
};
type Link = Awaited<ReturnType<typeof open>>;
const live = (s: Said) => s.t === "conn" && s.at === "live";
const away = (s: Said) => s.t === "conn" && s.at !== "live";
const final = (c: Link, id: string) => {
  const m = c.messages.get(id);
  return m !== undefined && !m.streaming ? Promise.resolve(performance.now()) : c.next((s) => s.t === "message" && s.message.id === id && !s.message.streaming);
};
const report = (name: string, row: Record<string, unknown>) => { process.stdout.write(`${name}: ${JSON.stringify(row)}\n`); };
const reply = (chars: number, every: number) => control<{ messageId: string; text: string }>(`/lead?chars=${String(chars)}&every=${String(every)}&chunk=40`);

const cutS = Number(flag("cut", "5"));
if (wants("cut"))
  for (const profile of flag("profiles", "clean,3g,lossy-wifi").split(",")) {
    const n = await startNetem({ target: hubPort, profile: { ...PROFILES[profile]!, flap: undefined }, seed: 1 });
    const t0 = performance.now();
    const c = await open(n.url);
    const liveMs = (await c.next(live)) - t0;
    c.say(`open ${BOT}`);
    const pageMs = (await c.next((s) => s.t === "page" && s.messages.length > 0)) - t0;
    await Bun.sleep(1500);
    const connect = n.stats();
    n.reset();
    for (let i = 0; i < 3; i++) await final(c, (await reply(2000, 50)).messageId);
    await Bun.sleep(1000);
    const session = n.stats();
    n.reset();
    const long = reply(3000, 80);
    await Bun.sleep(1500);
    const cutAt = performance.now();
    const gone = c.next(away);
    n.cut(cutS);
    const awayMs = (await gone) - cutAt;
    const backMs = (await c.next(live)) - (cutAt + cutS * 1000);
    await final(c, (await long).messageId);
    await Bun.sleep(1000);
    const drop = n.stats();
    const bad = await c.wrong();
    report(profile, {
      liveMs: Math.round(liveMs), pageMs: Math.round(pageMs), connectDown: connect.down, connectUp: connect.up,
      sessionDown: session.down, sessionUp: session.up, awayMs: Math.round(awayMs), backMs: Math.round(backMs),
      dropDown: drop.down, dropConns: drop.conns, messages: c.messages.size, wrong: bad,
    });
    c.stop();
    await n.close();
  }

if (wants("restart")) {
  const n = await startNetem({ target: hubPort, profile: PROFILES.clean!, seed: 1 });
  const c = await open(n.url);
  await c.next(live);
  c.say(`open ${BOT}`);
  await c.next((s) => s.t === "page" && s.messages.length > 0);
  const long = reply(2000, 40);
  await Bun.sleep(700);
  // Every connection killed and new ones refused, as while a hub starts again; the reply goes on behind it.
  const gone = c.next(away);
  n.drop(1.2);
  const at = performance.now();
  await gone;
  // Sent while there is nobody to send it to: it goes once, when there is.
  const words = `Sent while the workspace was away, ${String(Date.now())}`;
  c.say(`send ${BOT} ${words.replaceAll(/\D/g, "")} ${words}`);
  const backMs = (await c.next(live)) - at;
  await final(c, (await long).messageId);
  await Bun.sleep(1500);
  const sent = (await control<Array<Truth>>("/truth")).filter((m) => m.text === words).length;
  report("restart", { backMs: Math.round(backMs), sent, wrong: await c.wrong() });
  c.stop();
  await n.close();
}

if (wants("newer")) {
  const LATER = { t: "forecast", sky: "blue" };
  const proxy = Bun.serve<{ hub: WebSocket; early: Array<string> }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const hub = new WebSocket(`ws://127.0.0.1:${String(hubPort)}/app`);
      return server.upgrade(req, { data: { hub, early: [] } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        const { hub, early } = ws.data;
        hub.onopen = () => { for (const m of early.splice(0)) hub.send(m); };
        hub.onclose = (e) => { ws.close(e.code === 1005 ? 1000 : e.code, e.reason); };
        hub.onmessage = (e) => {
          const frame = JSON.parse(String(e.data)) as Record<string, unknown>;
          const odd = { ...frame, invented: { deep: [1, { two: null }] } };
          if (frame.t === "ready") Object.assign(odd, { protocol: 2, features: [...(frame.features as Array<string>), "telepathy"] });
          if (frame.t === "event") {
            const event = frame.event as { seq: number; data?: { message?: object } } | undefined;
            if (event?.data?.message !== undefined) Object.assign(event.data.message, { mood: "sunny", blocks2: [{ kind: "hologram" }] });
          }
          ws.send(JSON.stringify(LATER));
          ws.send(JSON.stringify(odd));
        };
      },
      message(ws, data) {
        const frame = JSON.parse(String(data)) as { features?: Array<string> };
        // Plain text both ways, so it can be read and written here.
        if (frame.features !== undefined) frame.features = frame.features.filter((f) => f !== "deflate");
        const text = JSON.stringify(frame);
        if (ws.data.hub.readyState === WebSocket.OPEN) ws.data.hub.send(text);
        else ws.data.early.push(text);
      },
      close(ws) { ws.data.hub.close(); },
    },
  });
  const c = await open(`http://127.0.0.1:${String(proxy.port)}`);
  let protocol: number | undefined;
  await c.next((s) => { if (s.t === "conn" && s.at === "live") protocol = s.protocol; return live(s); });
  c.say(`open ${BOT}`);
  await c.next((s) => s.t === "page" && s.messages.length > 0);
  await final(c, (await reply(800, 30)).messageId);
  await Bun.sleep(300);
  report("newer", { protocol, messages: c.messages.size, wrong: await c.wrong() });
  c.stop();
  await proxy.stop(true);
}
process.exit(0);
