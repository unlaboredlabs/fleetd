// The cards in the real app, against a throwaway workspace of this checkout and the part of a machine that opens
// secrets: a made-up value typed into the card reaches the machine's file and nothing else, a double click answers
// once, a card answered elsewhere says so here, and a crash with a value typed leaves none of it. Then a sign-in's
// form, a mail and an invitation, a click with its page's picture, a bot cloned while its card shows how far it is,
// and logins from a made-up 1Password: the machine's part of each is played here, with today's own sealing.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a bun app/native/qa/cards.ts <out> [light|dark]
import { randomBytes, randomUUID } from "node:crypto";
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
const { fingerprintOf } = await import("../../../fleetd/src/node/secrets/files.ts");
const { inspect } = await import("../../../fleetd/src/node/repos/index.ts");
const { CAP_FOLDER_MAKE, CAP_REPOS, CAP_VAULT } = await import("../../../fleetd/src/shared/node_link.ts");
const { seal } = await import("../../../fleetd/src/shared/sealed_box.ts");
const browsers = await import("../../../fleetd/src/hub/browser/store.ts");
const files = await import("../../../fleetd/src/hub/intake/attachments.ts");
const onePassword = await import("../../../fleetd/src/hub/onepassword/index.ts");
const people = await import("../../../fleetd/src/hub/people/store.ts");
const proposals = await import("../../../fleetd/src/hub/projects/propose.ts");
const imports = await import("../../../fleetd/src/hub/vault/import.ts");
const { store } = await import("../../../fleetd/src/hub/store/hub_store.ts");
const { vault } = await import("../../../fleetd/src/hub/vault/index.ts");
const signIns = await import("../../../fleetd/src/hub/vault/sign_in.ts");
const { gh } = await import("../../../fleetd/test/project-kit.ts");

const { hub, tools } = build(place("hub"), { host: "127.0.0.1", port: 0 });
start(hub);
signIns.start(hub);
proposals.fill(hub);
// What GitHub would say of the made-up repository.
gh({ hub }, { "repos/acme/pricing": { default_branch: "main" } });
// A refusal is the person's to read, so the workspace writes none down: kept here to say why a check failed.
const refused: string[] = [];
tools.observe((_hub, _caller, tool) => (end) => void ("error" in end && refused.push(`${tool}: ${end.error.code} ${end.error.message}`)));
await vault(hub).load();
const server = serve(hub, tools, 0);
const url = `http://127.0.0.1:${String(server.port)}`;

// The machine: it opens secrets with today's own code and notes the commands it is told to run, running none.
const machineId = "devbox";
const nodeHome = place("machine");
const work = place("work");
const boxKey = loadOrCreateBoxKey(nodeHome);
const ran: string[] = [];
const filled: unknown[] = [];
const made = () => `made-up-${randomBytes(18).toString("base64url")}`;
// The made-up 1Password: what it lists, and the password it gives of each; none has gone meanwhile.
const listed = [
  { ref: "op://Shop/Linen House", title: "Linen House", kind: "login", vault: "Shop", sites: ["linenhouse.example"] },
  { ref: "op://Shop/Button Box", title: "Button Box", kind: "login", vault: "Shop", sites: ["buttonbox.example"] },
  { ref: "op://Shop/Old Mill", title: "Old Mill", kind: "login", vault: "Shop", sites: ["oldmill.example"] },
];
const passwords: Record<string, string> = { "op://Shop/Linen House": made(), "op://Shop/Button Box": made() };
let reads = 0;

/** A bot as a machine reports it, with nothing running. */
const project = (projectId: string, title: string, workspaceRoot: string) =>
  ({ machineId, projectId, title, workspaceRoot, lastActivityAt: new Date().toISOString(), threads: { idle: 0, running: 0, waiting: 0, failed: 0 } });

/** The machine's answer to what the workspace asks of it. */
const asked = async (call: Record<string, unknown>, tell: (frame: unknown) => void): Promise<unknown> => {
  const path = String(call.path ?? "");
  if (call.op === "repo_scan") return { kind: "repos", cloneRoot: join(root, "src"), projectsRoot: join(root, "bots"), repos: [] };
  if (call.op === "folder_make") {
    if (call.dryRun !== true) mkdirSync(path, { recursive: true });
    return { kind: "folder", path };
  }
  if (call.op === "repo_inspect") return { kind: "repo_facts", ...(await inspect(path)) };
  if (call.op === "repo_clone") {
    // A clone as git reports one, slow enough to be looked at, of a repository that is only here.
    for (const [phase, percent] of [["receiving", 20], ["receiving", 70], ["resolving", 50], ["checking_out", 60]] as const) {
      tell({ t: "clone_progress", addId: call.addId, phase, percent });
      await Bun.sleep(900);
    }
    const dest = String(call.dest);
    mkdirSync(dest, { recursive: true });
    await Bun.$`git init -q -b main && git remote add origin https://github.com/acme/pricing && git -c user.name=qa -c user.email=qa@example.com commit -q --allow-empty -m first`.cwd(dest).quiet();
    return { kind: "repo_facts", ...(await inspect(dest)) };
  }
  if (call.op === "project_upsert") store(hub).projectsUpsertMany(machineId, [project(String(call.projectId), String(call.title), String(call.workspaceRoot))] as never);
  if (call.op === "vault_import_search") return { kind: "vault_import_found", items: listed };
  if (call.op === "vault_import_read") {
    reads++;
    const refs = call.refs as string[];
    const to = Buffer.from(String(call.to), "base64");
    return {
      kind: "vault_import_read",
      items: listed.filter((i) => refs.includes(i.ref) && passwords[i.ref]).map(({ ref, kind, title, sites }) => {
        const login = { username: "ada@example.com", password: passwords[ref] };
        return { ref, kind, sealed: Buffer.from(seal(to, Buffer.from(JSON.stringify({ title, sites, login })))).toString("base64") };
      }),
      errors: refs.filter((ref) => !passwords[ref]).map((ref) => ({ ref, message: "Old Mill was deleted in 1Password." })),
    };
  }
  // It has no session; the workspace counts it as online once this is answered.
  return { kind: "done" };
};
const stop = new AbortController();
const linked = Promise.withResolvers<void>();
void runNode({
  settings: { hub: url, machineId, name: machineId, nodeVersion: "1.0.0" },
  identity: loadOrCreateIdentity(nodeHome),
  boxPubKey: boxKey.publicKey(),
  enrollToken: hub.auth.nodes.createEnrollToken(machineId, "qa").token,
  capabilities: () => [CAP_FOLDER_MAKE, CAP_REPOS, CAP_VAULT],
  heartbeat: async () => ({}),
  attach: () => (linked.resolve(), () => undefined),
  handle: (frame, link) => {
    const ctx = { machineId, roots: [work], home: nodeHome, boxKey };
    const id = String((frame as { id?: unknown }).id ?? "");
    if (frame.t === "secret_deliver" && String((frame as { sink?: unknown }).sink).startsWith("fill:")) {
      // The browser's part: it opens the form and types it into the page.
      const plain = boxKey.open(Buffer.from(String((frame as { sealed?: unknown }).sealed), "base64"));
      if (plain) filled.push(JSON.parse(Buffer.from(plain).toString("utf8")));
      link.send({ t: "secret_result", id, ...(plain ? { fingerprint: fingerprintOf(plain) } : { error: "it can't be opened" }) });
    } else if (frame.t === "secret_deliver") void deliverSecret(frame as never, ctx).then((r) => link.send({ t: "secret_result", ...r }));
    else if (frame.t === "node_action" && frame.action === "secret_sink_check") {
      const why = checkSecretSink(String(frame.sink), ctx);
      link.send({ t: "node_action_result", id, ok: why === undefined, message: why ?? "" });
    } else if (frame.t === "session_call") {
      const { call } = frame as unknown as { call: Record<string, unknown> };
      void asked(call, (said) => link.send(said as never)).then((ok) => link.send({ t: "session_reply", id, result: { ok } } as never));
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
store(hub).projectsUpsertMany(machineId, [project(bot.projectId, "Website", work)] as never);

// How often the app's answers reach the workspace.
const cards = approvals(hub);
let answers = 0;
let gives = 0;
const answer = cards.answer.bind(cards);
const give = cards.submitSecret.bind(cards);
cards.answer = (...with_) => (answers++, answer(...with_));
cards.submitSecret = (...with_) => (gives++, give(...with_));

// What a bot's lead would ask for: a tool's request counts only while its lead's session is the current one.
const thread = randomUUID();
hub.db.conn
  .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, ?, ?, 1)")
  .run(machineId, bot.projectId, thread, new Date().toISOString());
const lead = { projectRef: bot, by: `lead:${machineId}/${bot.projectId}`, agent: { kind: "lead" as const }, threadId: thread };
const prompt = (permission: Record<string, unknown>) =>
  cards.create({
    projectRef: bot,
    kind: "approval",
    text: String(permission.summary),
    permission: { ...permission, threadId: thread, requestId: randomUUID() } as never,
    at: cards.now(),
    atMs: Date.now(),
  }).requestId;
const google = (nth: number) =>
  prompt((JSON.parse(readFileSync(join(import.meta.dir, "../../desktop/fixtures/inline/google.json"), "utf8")) as { items: { permission: Record<string, unknown> }[] }).items[nth]!.permission);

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
const typed = made();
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
  await cards.withdraw(bot, lead.by, next.requestId);

  // A sign-in: its fields go to the page's machine, sealed, and the login to the vault.
  const owner = people.ensureOwnerOn(hub.db.conn, "Ada", Date.now());
  const sessionId = `B${randomBytes(16).toString("hex")}`;
  const now = new Date().toISOString();
  browsers.putOn(hub.db.conn, { sessionId, projectRef: bot, threadId: thread, state: "live", purpose: "Upload the new build", startedAt: now } as never, Date.now());
  const site = { domain: "store.example", name: "Devbox Store" };
  const signIn = signIns.openSignIn(hub, lead as never, { op: "sign_in_open", sessionId, input: { site, why: "Upload the new build", username: "#email", password: "#password" } } as never);
  const form = `card:${String(signIn.requestId)}`;
  const password = made();
  await app.tap(`${form}:username`);
  await app.type("ada@example.com");
  await app.tap(`${form}:password`);
  await app.type(password);
  await snap("sign-in");
  await app.twice(`${form}:yes`);
  check("the page's machine got the login", await until(() => filled.length > 0) && JSON.stringify(filled[0]).includes(password));
  check("a double click signed in once", filled.length === 1 && state(String(signIn.requestId)) === "stored", filled.length);
  check("the login is in the vault", vault(hub).usable().some((row) => (vault(hub).store.open(row) as { password?: string }).password === password));
  await snap("signed-in");
  check("and written down nowhere else", holding(password).length === 0, holding(password).join(", "));

  // A mail and an invitation.
  const [mail, invite] = [google(0), google(2)];
  await app.at(`card:${invite}:yes`);
  // Both have come in and stand still.
  await Bun.sleep(700);
  await snap("mail");
  await app.twice(`card:${mail}:yes`);
  await app.tap(`card:${invite}:no`);
  check("the mail may go and the invitation not", await until(() => state(mail) !== "open" && state(invite) === "denied"), `${String(state(mail))}, ${String(state(invite))}`);

  // A last click, with the page it is on.
  const page = readFileSync(join(import.meta.dir, "../crates/ui/tests/page.jpg"));
  const shot = await files.store(hub, { bytes: page }, "page.jpg", "image/jpeg" as never, "lead");
  files.claim(hub, [shot.attachmentId], bot);
  const does = { site: "casalina.example", button: "Confirm booking", does: "Books lunch for two on Tuesday 3 November at 12:30" };
  const click = prompt({
    toolName: "mcp__fleetd__confirm_step",
    summary: "Click Confirm booking on the restaurant's site",
    screenshot: shot.attachmentId,
    preview: { server: "fleetd", tool: "confirm_step", action: "confirm", title: "Click “Confirm booking”", input: JSON.stringify(does) },
  });
  await app.at(`card:${click}:shot`);
  await Bun.sleep(700);
  await snap("click");
  await app.tap(`card:${click}:shot`);
  await app.at("viewer.stage");
  await Bun.sleep(400);
  await snap("click-large");
  await app.key("Escape");
  await app.tap(`card:${click}:yes`);
  check("the click may go", await until(() => state(click) !== "open"), state(click));

  // Logins from 1Password: one is left out, and one is gone there.
  onePassword.putToken(hub.db, owner.personId, { sealedOn: [{ machineId }] } as never);
  const refs = listed.map((i) => i.ref);
  const bring = await imports.propose(hub, lead as never, { op: "vault_import_propose", refs, why: "The suppliers' shops ask for these logins." } as never);
  const pick = `card:${String(bring.proposalId)}`;
  await app.tap(`${pick}:item:1`);
  await snap("import");
  await app.twice(`${pick}:import`);
  await app.see("Imported 1 item");
  await snap("imported");
  const has = (ref: string) => vault(hub).usable().some((row) => (vault(hub).store.open(row) as { password?: string }).password === passwords[ref]);
  check("a double click imported once, and only what was ticked", reads === 1 && has(refs[0]!) && !has(refs[1]!), reads);
  check("no password of it is written down", Object.values(passwords).every((p) => holding(p).length === 0));
  const again = await imports.propose(hub, lead as never, { op: "vault_import_propose", refs: refs.slice(1, 2), why: "The new buttons are ordered there." } as never);
  await app.tap(`card:${String(again.proposalId)}:dismiss`);
  await app.see("Not imported");

  // New bots: one in a folder of its own, one cloned.
  const plain = await proposals.answer(hub, lead as never, { op: "project_propose", title: "Garden" } as never);
  await app.tap(`card:${String(plain.requestId)}:yes`);
  check("a bot was made", await until(() => state(String(plain.requestId)) === "ran"), state(String(plain.requestId)));
  const cloned = await proposals.answer(hub, lead as never, { op: "project_propose", title: "Pricing page", url: "https://github.com/acme/pricing" } as never);
  const fresh = `card:${String(cloned.requestId)}`;
  await app.at(`${fresh}:yes`);
  await snap("new-bot");
  await app.twice(`${fresh}:yes`);
  await app.at(`${fresh}:bar`);
  await Bun.sleep(1500);
  await snap("cloning");
  await app.at(`${fresh}:open`);
  await snap("cloned");
  const bots = hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM projects").get()?.n;
  check("a double click cloned it once", state(String(cloned.requestId)) === "ran" && bots === 3, `${String(state(String(cloned.requestId)))}, ${String(bots)} bots`);
  await app.tap(`${fresh}:open`);
  await Bun.sleep(500);
  await snap("opened");
} catch (error) {
  failed++;
  tell(`FAIL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n     ${root}`);
  await snap("failed").catch(() => undefined);
}
// Everything here is made up, so what the workspace said may be read.
if (failed > 0) tell([...refused, ...said].filter((line) => /error|fail|: \w+ /iu.test(line)).slice(-12).join("\n"));
await app.end().catch(() => undefined);
stop.abort();
await server.stop(true);
process.exit(failed > 0 ? 1 : 0);
