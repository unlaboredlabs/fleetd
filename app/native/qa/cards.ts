// The cards in the real app, against a throwaway workspace of this checkout and the part of a machine that opens
// secrets: a made-up value typed into the card reaches the machine's file and nothing else, a double click answers
// once, a card answered elsewhere says so here, and a crash with a value typed leaves none of it.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a bun app/native/qa/cards.ts <out> [light|dark]
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";

const [dir, theme = "light"] = process.argv.slice(2);
if (!dir) throw new Error("cards.ts <out> [light|dark]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-cards-"));
const place = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};
process.env.FLEETD_HOME = place("hub");

// What the workspace and the machine write down, kept to be searched as well.
const said: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const)
  console[level] = (...words: unknown[]) => void said.push(words.map((w) => (typeof w === "string" ? w : Bun.inspect(w))).join(" "));
const tell = (line: string) => process.stdout.write(`${line}\n`);

const { executors } = await import("../../../fleetd/src/hub/executor/index.ts");
const { approvals } = await import("../../../fleetd/src/hub/approvals/index.ts");
const { start } = await import("../../../fleetd/src/hub/chat/loops.ts");
const { serve } = await import("../../../fleetd/src/hub/http/index.ts");
const { pairCodes } = await import("../../../fleetd/src/hub/pair/codes.ts");
const { build } = await import("../../../fleetd/src/hub/serve/index.ts");
const { loadOrCreateBoxKey, loadOrCreateIdentity } = await import("../../../fleetd/src/node/identity.ts");
const { runNode } = await import("../../../fleetd/src/node/link/index.ts");
const { checkSecretSink, deliverSecret } = await import("../../../fleetd/src/node/secrets/index.ts");

const { hub, tools } = build(place("hub"), { host: "127.0.0.1", port: 0 });
start(hub);
const server = serve(hub, tools, 0);
const url = `http://127.0.0.1:${String(server.port)}`;

// The machine: it opens secrets with today's own code and notes the commands it is told to run, running none.
const machineId = "devbox";
const nodeHome = place("machine");
const work = place("work");
const boxKey = loadOrCreateBoxKey(nodeHome);
const ran: string[] = [];
const stop = new AbortController();
const linked = Promise.withResolvers<void>();
void runNode({
  settings: { hub: url, machineId, name: machineId, nodeVersion: "1.0.0" },
  identity: loadOrCreateIdentity(nodeHome),
  boxPubKey: boxKey.publicKey(),
  enrollToken: hub.auth.nodes.createEnrollToken(machineId, "qa").token,
  capabilities: () => [],
  heartbeat: async () => ({}),
  attach: () => (linked.resolve(), () => undefined),
  handle: (frame, link) => {
    const ctx = { machineId, roots: [work], home: nodeHome, boxKey };
    const id = String((frame as { id?: unknown }).id ?? "");
    if (frame.t === "secret_deliver") link.send({ t: "secret_result", ...deliverSecret(frame as never, ctx) });
    else if (frame.t === "node_action" && frame.action === "secret_sink_check") {
      const why = checkSecretSink(String(frame.sink), ctx);
      link.send({ t: "node_action_result", id, ok: why === undefined, message: why ?? "" });
    } else if (frame.t === "session_call") {
      // It has no session; the workspace counts it as online once this is answered.
      link.send({ t: "session_reply", id, result: { ok: { kind: "done" } } } as never);
    } else if (frame.t === "gated_run") {
      ran.push((frame as unknown as { argv: string[] }).argv.join(" "));
      link.send({ t: "gated_result", id, exitCode: 0, outputTail: "Done", timedOut: false });
    }
  },
  signal: stop.signal,
});
await linked.promise;
await executors(hub).awaitLive(machineId);

const bot = { machineId, projectId: "website" };
hub.db.conn.query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)").run(
  machineId,
  bot.projectId,
  JSON.stringify({ ...bot, title: "Website", workspaceRoot: work, lastActivityAt: new Date().toISOString(), threads: { idle: 0, running: 0, waiting: 0, failed: 0 } }),
);

// How often the app's answers reach the workspace.
const cards = approvals(hub);
let answers = 0;
let gives = 0;
const answer = cards.answer.bind(cards);
const give = cards.submitSecret.bind(cards);
cards.answer = (...with_) => (answers++, answer(...with_));
cards.submitSecret = (...with_) => (gives++, give(...with_));

const run = (argv: string[], cls: string, reason: string) => cards.gatedRun(bot, { argv, cwd: work, class: cls, reason, timeoutSec: 60 });
const ask = (key: string, text: string) => cards.requestSecret(bot, { key, sink: `env:${machineId}:${join(work, ".env")}`, text });
const state = (id: string) => cards.get(id)?.state;

let failed = 0;
const check = (what: string, ok: boolean, seen: unknown = "") => {
  if (!ok) failed++;
  tell(`${ok ? "ok  " : "FAIL"} ${what}${ok || seen === "" ? "" : `: ${String(seen)}`}`);
};
const until = async (done: () => boolean) => {
  for (let i = 0; i < 80 && !done(); i++) await Bun.sleep(100);
  return done();
};

/** Every way `value` could have been written down: as it is, in UTF-16, in hex, and in base64 wherever it starts. */
const forms = (value: string): Buffer[] => {
  const plain = Buffer.from(value);
  const shifted = [0, 1, 2].map((by) => {
    const all = Buffer.concat([Buffer.alloc(by), plain]).toString("base64");
    return all.slice(by === 0 ? 0 : 4, Math.floor((by + plain.length) / 3) * 4);
  });
  return [plain, Buffer.from(value, "utf16le"), Buffer.from(plain.toString("hex")), ...shifted.flatMap((b) => [Buffer.from(b), Buffer.from(b.replaceAll("+", "-").replaceAll("/", "_"))])];
};
/** The files under the whole run's folder, and the workspace's output, that hold `value`. */
const holding = (value: string): string[] => {
  const all = forms(value);
  const has = (bytes: Buffer) => all.some((form) => bytes.includes(form));
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  return [...files.filter((f) => has(readFileSync(f))), ...(has(Buffer.from(said.join("\n"))) ? ["the output"] : [])].map((f) => f.replace(`${root}/`, ""));
};

const home = place("app");
const typed = `made-up-${randomBytes(18).toString("base64url")}`;
const half = `half-typed-${randomBytes(18).toString("base64url")}`;
let app = await open(home, theme);
const snap = (step: string) => app.snap(join(out, `cards-${step}-${theme}.png`));
try {
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(url);
  await app.key("Tab");
  await app.type(pairCodes(hub).create(undefined, "admin").code);
  await app.key("Enter");
  await app.tap(`row.${machineId}/${bot.projectId}`);

  const deploy = await run(["bun", "run", "deploy"], "credential", "Put the new pricing page live");
  const clean = await run(["rm", "-r", "old-images"], "irreversible", "Remove the images nothing uses");
  const key = await ask("stripe.key", "The test key from Stripe's dashboard, to check the new checkout");
  await app.at(`card:${key.requestId}:secret`);
  await snap("open");

  await app.twice(`card:${deploy.requestId}:yes`);
  check("an approved command ran", await until(() => ran.length > 0));
  await app.see("Approved, ran");
  check("a double click answered once", answers === 1 && ran.length === 1, `${String(answers)} answers, ${String(ran.length)} runs`);

  await answer({ human: true, name: "Phone", allowsOperate: () => true }, clean.requestId, false);
  await app.see("Denied");
  check("a card answered elsewhere says so here", state(clean.requestId) === "denied" && answers === 1);

  await app.tap(`card:${key.requestId}:secret`);
  await app.type(typed);
  await snap("typed");
  await app.twice(`card:${key.requestId}:save`);
  check("the value was stored", await until(() => state(key.requestId) === "stored"), state(key.requestId));
  check("a double click gave it once", gives === 1, gives);
  const env = join(work, ".env");
  check("the machine opened what was typed", existsSync(env) && readFileSync(env, "utf8") === `STRIPE_KEY=${typed}\n`);
  await snap("answered");
  check("it is in the machine's file and nowhere else", holding(typed).join() === "work/.env", holding(typed).join(", "));

  // The program breaks with a value typed, and starts again.
  const next = await ask("mail.password", "The mailbox the receipts come to");
  await app.tap(`card:${next.requestId}:secret`);
  await app.type(half);
  await app.at(`card:${next.requestId}:save`);
  await Bun.sleep(1500);
  await app.end("SIGABRT");
  check("the crash left its record", readdirSync(join(home, "data/crash")).some((f) => statSync(join(home, "data/crash", f)).size > 0));
  check("with none of what was typed", holding(half).length === 0, holding(half).join(", "));
  app = await open(home, theme);
  await app.tap(`row.${machineId}/${bot.projectId}`);
  await app.at(`card:${next.requestId}:secret`);
  await snap("again");
  check("nor after the next start", holding(half).length === 0 && holding(typed).join() === "work/.env", [...holding(half), ...holding(typed)].join(", "));
  check("the crash is in the log", /crash|signal|SIGABRT/iu.test(readFileSync(join(home, "data/app.log"), "utf8")));
} catch (error) {
  failed++;
  tell(`FAIL ${error instanceof Error ? error.message : String(error)}\n     ${root}`);
  await snap("failed").catch(() => undefined);
}
await app.end().catch(() => undefined);
stop.abort();
await server.stop(true);
process.exit(failed > 0 ? 1 : 0);
