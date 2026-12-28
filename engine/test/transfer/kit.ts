// What the transfer tests stand on besides the harness: self-hosted hubs on throwaway homes, made and filled with
// fleetd's own code (its tests' transfer kit and the hub's modules, from the package's files: the hub's import is
// `fleetd import` itself, not a copy), and the cloud's side of an upload.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectRef, ProjectSummary, Task } from "fleetd/contracts";
import { publish } from "../../node_modules/fleetd/fleetd/src/hub/artifacts/index.ts";
import { chat } from "../../node_modules/fleetd/fleetd/src/hub/chat/index.ts";
import { answer } from "../../node_modules/fleetd/fleetd/src/hub/checklist/calls.ts";
import { claim } from "../../node_modules/fleetd/fleetd/src/hub/intake/attachments.ts";
import type { LeadCall, LeadCaller } from "../../node_modules/fleetd/fleetd/src/hub/leads/seams.ts";
import { people } from "../../node_modules/fleetd/fleetd/src/hub/people/store.ts";
import { answer as purchaseCall } from "../../node_modules/fleetd/fleetd/src/hub/project_lead/purchases.ts";
import { store } from "../../node_modules/fleetd/fleetd/src/hub/store/hub_store.ts";
import { TaskRecords } from "../../node_modules/fleetd/fleetd/src/hub/tasks/records.ts";
import { loadOrCreateBoxKey, publicKeyOf, seal } from "../../node_modules/fleetd/fleetd/src/shared/sealed_box.ts";
import { AT, type Opened, type Place } from "../../node_modules/fleetd/fleetd/test/transfer-kit.ts";

export { AT, exportOf, importInto, open, type Opened, PASS, place, type Place, rewritten, textOf } from "../../node_modules/fleetd/fleetd/test/transfer-kit.ts";
export { loadOrCreateBoxKey, openSealed } from "../../node_modules/fleetd/fleetd/src/shared/sealed_box.ts";

export const M = "devbox";
export const PROJECT: ProjectRef = { machineId: M, projectId: "p1" };
const ISO = new Date(AT).toISOString();
export const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
export const SESSION = "B0123456789abcdef0123456789abcdef";
/** A recording's video, past one piece of the cloud's (512 KiB). */
export const VIDEO = new Uint8Array(1_300_000).map((_, i) => (i * 7) & 255);

/** Values that must never be readable in a file. */
export const CANARY = { password: "canary-password-Qq11", appKey: "canary-app-private-key-Kk33", relay: "canary-push-relay-key-Rr77", oauth: "canary-mcp-client-secret-Oo88" };

/** Fills a self-hosted hub with what the cloud serves, through its tools and the stores its agents write through. */
export async function fillHub(p: Place, k: Opened) {
  const { hub, call } = k;
  const db0 = () => hub.db.conn;
  const boxPub = publicKeyOf(loadOrCreateBoxKey(p.home));
  const sealed = (value: string) => seal(boxPub, Buffer.from(value));
  const me = k.device().caller;
  // A second person, made after the owner: people are listed by when they joined.
  k.clock.ms += 1000;
  people(hub).create("Bo", "member");
  k.clock.ms -= 1000;
  store(hub).machineUpsert({ machineId: M, name: "Dev box", nodeVersion: "1", status: "online", lastSeenAt: ISO, boxPubKey: b64(boxPub) } as never, "node-pub-key");
  store(hub).projectsUpsertMany(M, [{ ...PROJECT, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: ISO, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary]);
  await call(me, "prompt_set", { id: "lead.voice", scope: "global", text: "Be brief." });
  await call(me, "prompt_set", { id: "lead.voice", scope: "project", projectRef: PROJECT, text: "Be brief in the shop." });

  const lead: LeadCaller = { projectRef: PROJECT, by: `lead:${M}/p1`, agent: { kind: "lead" } };
  chat(hub).add(PROJECT, { author: "human", text: "Ship dark mode this week.", request: "r1" });
  chat(hub).add(PROJECT, { author: "lead", text: "On it: one order, two agents.", source: "lead:t1:m1" });
  const n = hub.db.conn.query<{ n: number }, [string, string]>("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, 'open', '{}') RETURNING n").get(M, "p1")!.n;
  const order = { workstreamId: `W${n}`, projectRef: PROJECT, title: "Dark mode", source: { channel: "app", by: "human" }, state: "open", createdAt: ISO, updatedAt: ISO };
  hub.db.conn.query("UPDATE workstreams SET data = ? WHERE n = ?").run(JSON.stringify(order), n);
  const task = TaskRecords.create(hub.db.conn, {
    taskId: "T0",
    projectRef: PROJECT,
    workstreamId: order.workstreamId,
    title: "Dark mode: the settings screen",
    kind: "write",
    prompt: "Add the switch.",
    state: "done",
    attempt: 1,
    createdAt: ISO,
    endedAt: ISO,
    result: { tail: "Done: the switch is in.", prUrl: "https://github.com/acme/shop/pull/7" },
  } as unknown as Task);
  await call(me, "decisions_record", { key: "db.engine", scope: { kind: "project", projectRef: PROJECT }, value: "Postgres for orders", why: "joins" });
  await call(me, "decisions_record", { key: "ui.accent", scope: { kind: "global" }, value: "Neutral accent" });
  answer(hub, lead, { op: "checklist", items: [{ text: "Dark mode", state: "doing", link: { workstreamId: order.workstreamId } }, { text: "Release notes" }] } as LeadCall);
  publish(hub, lead, { op: "artifact_publish", name: "sweep-report", title: "Sweep", content: "# one" } as LeadCall);
  publish(hub, lead, { op: "artifact_publish", name: "sweep-report", title: "Sweep", content: "# two\n\nMore." } as LeadCall);
  await call(me, "memory_set", { scope: "project", projectRef: PROJECT, text: "- The shop's tests need Postgres 16.\n" });
  await call(me, "memory_set", { scope: "user", text: "- Prefers short updates.\n" });
  // A topic of their own memory: `people/<person>/<topic>.md` on the hub, a row of its own here.
  await call(me, "memory_set", { scope: "user", topic: "phone", text: "- Native iOS 26, no web look.\n" });
  const skill = "---\nname: deploy\ndescription: Ships the shop.\n---\n\n# deploy\n\nRun make ship.\n";
  await call(me, "skill_set", { scope: "project", projectRef: PROJECT, name: "deploy", text: skill, create: true });
  await call(me, "skill_set", { scope: "project", projectRef: PROJECT, name: "deploy", text: skill.replace("make ship", "make ship-it"), why: "renamed" });
  await call(me, "skill_set", { scope: "global", name: "review", text: "---\nname: review\ndescription: Reviews a PR.\n---\n\nRead it twice.\n", create: true });
  // A skill installed with a file beside its SKILL.md, as an install leaves its folder.
  const folder = join(p.home, "skills", "global", "lint");
  mkdirSync(join(folder, "rules"), { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\nname: lint\ndescription: Lints the shop.\n---\n\nRun the rules.\n");
  writeFileSync(join(folder, "rules", "style.txt"), "no tabs\n");
  writeFileSync(join(folder, ".fleetd-install.json"), JSON.stringify({ source: "acme/skills", path: "lint", ref: "main", sha: "0123456789abcdef0123456789abcdef01234567" }, null, 2));
  // A browser session's recording: more than one piece of the cloud's, so it comes back whole from several.
  db0().query("INSERT INTO browser_sessions (session_id, machine_id, project_id, started_ms, state, bytes, data) VALUES (?, ?, 'p1', ?, 'recorded', ?, ?)").run(
    SESSION,
    M,
    AT,
    VIDEO.length,
    JSON.stringify({ sessionId: SESSION, projectRef: PROJECT, state: "recorded", threadId: "t-lead", startedAt: ISO, purpose: "Check the shop", files: [{ file: "video", bytes: VIDEO.length }] }),
  );
  mkdirSync(join(p.home, "browser", SESSION), { recursive: true });
  writeFileSync(join(p.home, "browser", SESSION, "video.webm"), VIDEO);
  // An event the hub acted on long ago, of the message it delivered since; its summary holds a NUL, which SQLite keeps.
  db0().query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, 'write.expired', ?, ?)").run(
    AT,
    M,
    JSON.stringify({ type: "write.expired", machineId: M, at: ISO, summary: "gave up\u0000 on r1", data: { clientRequestId: "r1" } }),
  );
  // An endpoint the owner added, with one of its two models switched on; its key stays with the hub's machine.
  db0().query("INSERT INTO ai_connections (id, name, address, kinds, key_header, has_key, sealed_on, tested_at, created_at, updated_at, updated_by) VALUES ('abcd2345', 'Acme', 'https://ai.acme.example/v1', '[\"chat\"]', 'bearer', 1, ?, ?, ?, ?, 'Ada')").run(
    JSON.stringify([{ machineId: M, at: ISO }]),
    ISO,
    ISO,
    ISO,
  );
  for (const [id, enabled] of [["acme/kimi-k3", 1], ["acme/small", 0]] as const) {
    db0().query("INSERT INTO ai_connection_models (connection_id, id, facts, enabled, updated_at) VALUES ('abcd2345', ?, ?, ?, ?)").run(id, JSON.stringify({ kind: "chat", context: 128_000, efforts: ["low", "high"] }), enabled, ISO);
  }
  // The flags and a variable Claude Code starts with; the value stays with the hub's machine.
  db0().query("INSERT INTO tool_options (tool, flags, variables, starts, updated_at, updated_by) VALUES ('claude', '--fancy --level 3', ?, ?, ?, 'Ada')").run(
    JSON.stringify([{ name: "ACME_MODE", sealedOn: [{ machineId: M, at: ISO }] }]),
    JSON.stringify([{ machineId: M, names: ["--fancy"], at: ISO }]),
    ISO,
  );
  const notes = "The shop's notes, line by line.\n".repeat(2000);
  const attachment = await call<{ attachmentId: string }>(me, "attachment_put", { name: "notes.txt", mime: "text/plain", dataB64: b64(notes) });
  claim(hub, [attachment.attachmentId as never], PROJECT);
  // Corrected since: a second version of the same file.
  const corrected = await call<{ attachmentId: string }>(me, "attachment_put", { name: "notes.txt", mime: "text/plain", dataB64: b64("Corrected notes.\n") });
  claim(hub, [corrected.attachmentId as never], PROJECT);
  hub.db.conn.query("UPDATE attachments SET version_of = ? WHERE n = ?").run(Number(attachment.attachmentId.slice(1)), Number(corrected.attachmentId.slice(1)));
  const sealToHub = (fields: unknown) => b64(seal(boxPub, Buffer.from(JSON.stringify(fields))));
  const login = await call<{ item: { itemId: string } }>(me, "vault_save", { kind: "login", label: "Shop", sites: ["shop.example"], sealed: sealToHub({ username: "ada", password: CANARY.password }) });
  // The card the project pays with, and a purchase its lead asked for: asked of the person, as a node that would wait does.
  const card = await call<{ item: { itemId: string } }>(me, "vault_save", { kind: "card", label: "Shop card", sealed: sealToHub({ number: "4242424242424242", cvc: "123", month: "12", year: "2040", name: "Ada" }) });
  await call(me, "project_card_set", { ...PROJECT, card: `vault:${card.item.itemId}` });
  await purchaseCall(hub, lead, {
    op: "purchase_open",
    sessionId: SESSION,
    page: "https://mugs.example/checkout",
    purchase: { shop: { name: "Mugs", domain: "mugs.example" }, total: { amount: "12.50", currency: "EUR" }, items: [{ name: "Mug", quantity: 1 }] },
  } as unknown as LeadCall);
  const db = hub.db.conn;
  db.query("INSERT INTO github_app (id, data, sealed_key, sealed_client_secret, sealed_webhook_secret) VALUES (1, ?, ?, NULL, NULL)").run(JSON.stringify({ appId: 42, slug: "shop-fleetd" }), sealed(CANARY.appKey));
  db.query("INSERT INTO push_relay (id, url, key_sealed) VALUES (1, 'https://relay.example', ?)").run(b64(sealed(CANARY.relay)));
  db.query("INSERT INTO mcp_oauth (machine_id, project_id, name, data, state) VALUES (?, 'p1', 'linear', ?, NULL)").run(
    M,
    JSON.stringify({ issuer: "https://linear.example", client: { id: "c1", sealedSecret: b64(sealed(CANARY.oauth)) } }),
  );
  return { me, order, task, attachment, login, notes };
}

export type Filled = Awaited<ReturnType<typeof fillHub>>;

/**
 * A hub of two people, each with what is theirs alone: Bo (a member) has a vault item of his own (set aside, as the
 * team vault's upgrade leaves one) and a GitHub connection; the owner has the same of theirs. Each also made a project with a chat, which is the team's like the
 * project everyone shares.
 */
export async function fillTwoPeople(p: Place, k: Opened) {
  const { hub, call } = k;
  const boxPub = publicKeyOf(loadOrCreateBoxKey(p.home));
  const sealToHub = (fields: unknown) => b64(seal(boxPub, Buffer.from(JSON.stringify(fields))));
  const me = k.device().caller;
  const bo = people(hub).create("Bo", "member");
  const boDevice = k.device(bo.personId, "bo-phone", [{ role: "operate", machines: "*" }]).caller;
  const ref = (projectId: string): ProjectRef => ({ machineId: M, projectId });
  store(hub).machineUpsert({ machineId: M, name: "Dev box", nodeVersion: "1", status: "online", lastSeenAt: ISO, boxPubKey: b64(boxPub) } as never, "node-pub-key");
  store(hub).projectsUpsertMany(
    M,
    ["shared", "bos", "mine"].map((id) => ({ ...ref(id), title: id, workspaceRoot: `/srv/${id}`, lastActivityAt: ISO, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } }) as unknown as ProjectSummary),
  );
  chat(hub).add(ref("shared"), { author: "human", text: "The shared plan.", request: "r1" });
  chat(hub).add(ref("bos"), { author: "human", text: "canary-bo-chat: Bo's own plan.", request: "r2" });
  chat(hub).add(ref("mine"), { author: "human", text: "The owner's own plan.", request: "r3" });
  // A session of Bo's project, with the prompt text it was given, and one of the owner's. Each one's personal memory
  // section is kept apart from its shared text, as the hub pins it (its session_prompts.memory_view): only its person's.
  hub.db.conn.query("INSERT INTO prompt_versions (ref, text) VALUES (?, ?)").run("lead.voice@canary-bo", "canary-bo-prompt: Bo's own lead voice.");
  const pinned = hub.db.conn.query("INSERT INTO session_prompts (machine_id, thread_id, project_id, started_at, refs, text_sha, text, memory_view) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const view = (personId: string, section: string, offset: number) => JSON.stringify({ personId, section, offset });
  pinned.run(M, "bo-lead", "bos", ISO, JSON.stringify(["lead.voice@canary-bo"]), "0".repeat(64), "canary-bo-session: what Bo's lead started with.", view(bo.personId, "canary-bo-memory: Bo's own notes.", 10));
  pinned.run(M, "my-lead", "mine", ISO, JSON.stringify([]), "1".repeat(64), "What the owner's lead started with.", view(k.owner.personId, "The owner's own notes.", 4));
  // Bo's own settings: his sidebar's order, which names his own project.
  hub.db.conn.query("INSERT INTO sidebar_orders (person_id, refs) VALUES (?, ?)").run(bo.personId, JSON.stringify([`${M}/bos`, `${M}/shared`]));
  // Asks between projects, as a lead's go: one from Bo's own project to the shared one, one from the shared one to his.
  const ask = hub.db.conn.query("INSERT INTO project_asks (from_machine_id, from_project_id, to_machine_id, to_project_id, text, at_ms) VALUES (?, ?, ?, ?, ?, ?)");
  ask.run(M, "bos", M, "shared", "canary-bo-ask-out: from Bo's own project.", AT);
  ask.run(M, "shared", M, "bos", "canary-bo-ask-in: to Bo's own project.", AT);
  ask.run(M, "shared", M, "mine", "An ask to the owner's own project.", AT);
  const boItem = await call<{ item: { itemId: string } }>(boDevice, "vault_save", { kind: "login", label: "canary-bo-vault", sites: ["bank.example"], sealed: sealToHub({ username: "bo", password: "canary-bo-password" }) });
  const myItem = await call<{ item: { itemId: string } }>(me, "vault_save", { kind: "login", label: "The owner's bank", sites: ["bank.example"], sealed: sealToHub({ username: "ada", password: "owner-password" }) });
  // Set aside: its owner's alone, still sealed under the scope it was saved in.
  hub.db.conn.query("UPDATE vault_items SET scope = 'person', sealed_scope = 'hub' WHERE item_id IN (?, ?)").run(boItem.item.itemId, myItem.item.itemId);
  const sealed = (value: string) => seal(boxPub, Buffer.from(value));
  for (const person of [bo.personId, k.owner.personId]) {
    hub.db.conn.query("INSERT INTO github_accounts (person_id, data, sealed_access, access_expires_ms) VALUES (?, ?, ?, ?)").run(person, JSON.stringify({ login: person === bo.personId ? "canary-bo-login" : "owner-login" }), sealed(`token-of-${person}`), AT + 3600_000);
  }
  return { me, bo, owner: k.owner.personId, boItem, myItem, ref };
}

/** The reads both the hub and the cloud serve, about what `fillHub` made: tool and input. */
export const reads = (f: { order: { workstreamId: string }; task: { taskId: string }; attachment: { attachmentId: string } }): [string, unknown][] => [
  ["prompt_get", { id: "lead.voice" }],
  ["prompt_get", { id: "lead.voice", projectRef: PROJECT }],
  ["chat_history", { projectRef: PROJECT }],
  ["orders_board", { projectRef: PROJECT }],
  ["order_get", { workstreamId: f.order.workstreamId }],
  ["tasks_list", { projectRef: PROJECT }],
  ["task_get", { taskId: f.task.taskId }],
  ["decisions_list", { projectRef: PROJECT }],
  ["decisions_search", { query: "postgres" }],
  ["checklist_get", { projectRef: PROJECT }],
  ["artifacts_list", { projectRef: PROJECT }],
  ["artifact_get", { projectRef: PROJECT, name: "sweep-report" }],
  ["artifact_get", { projectRef: PROJECT, name: "sweep-report", version: 1 }],
  ["attachment_get", { attachmentId: f.attachment.attachmentId, projectRef: PROJECT }],
  ["people_list", {}],
  ["project_purchases", PROJECT],
  ["ai_connections_get", {}],
  ["ai_connection_models_get", { connectionId: "abcd2345" }],
  ["tool_options_get", {}],
  ["memory_get", { projectRef: PROJECT }],
  ["skills_list", { projectRef: PROJECT }],
  ["skill_get", { origin: "project", projectRef: PROJECT, name: "deploy" }],
  ["skill_get", { origin: "global", name: "lint" }],
  ["browser_sessions", { projectRef: PROJECT }],
  ["browser_recording_get", { sessionId: SESSION, file: "video" }],
  ["browser_recording_get", { sessionId: SESSION, file: "video", offset: 524_288 }],
  ["browser_recording_get", { sessionId: SESSION, file: "video", offset: 1_048_576 }],
];

/**
 * Answers by a line naming each read; a device's sign-ins aren't carried, so people_list keeps the people only, and
 * the cloud keeps recordings for a time of its own, so browser_sessions leaves out the retention.
 */
export async function answersOf(call: (tool: string, input: unknown) => Promise<unknown>, list: [string, unknown][]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [tool, input] of list) {
    const got = (await call(tool, input)) as Record<string, unknown>;
    if (tool === "people_list") {
      const { people: who } = got as { people: unknown[] };
      out[`${tool} ${JSON.stringify(input)}`] = { people: who };
    } else if (tool === "browser_sessions") {
      const { retention: _, ...rest } = got;
      out[`${tool} ${JSON.stringify(input)}`] = rest;
    } else out[`${tool} ${JSON.stringify(input)}`] = got;
  }
  return out;
}

/** A file's bytes in `n` pieces, about equal. */
export function split(file: string, n: number): Uint8Array[] {
  const bytes = new Uint8Array(readFileSync(file));
  const size = Math.ceil(bytes.length / n);
  return Array.from({ length: n }, (_, i) => bytes.subarray(i * size, Math.min(bytes.length, (i + 1) * size))).filter((b) => b.length > 0);
}
