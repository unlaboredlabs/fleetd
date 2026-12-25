// A lead's setup calls for its own project (W614) against a fake node: repo_add (by path, by GitHub URL, a clone's end
// and failure), repo_remove and project_setup, the chat line each change posts, a person's Undo of each, and every
// refusal, to a lead and to a task.
import { expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { githubApps } from "../src/hub/github_app/index.ts";
import { clones } from "../src/hub/projects/add.ts";
import { addingGh } from "../src/hub/projects/discover.ts";
import { registerLeadCalls } from "../src/hub/projects/calls.ts";
import { PEOPLE_ONLY, type PeopleOnly } from "../src/hub/projects/people_only.ts";
import { projectSettings } from "../src/hub/projects/settings.ts";
import * as repos from "../src/hub/repos/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { events } from "../src/hub/store/events.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import type { ChatActivityEventData, ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { refusal as refusalOf } from "./people-kit.ts";
import { type Answer, gh, node, settle } from "./project-kit.ts";
import { PROJECT, vaultHub } from "./vault-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const NOTES = { machineId: "devbox", projectId: "notes" };
const API = { kind: "repo_facts" as const, exists: true, isGit: true, remote: "git@github.com:acme/api.git", defaultBranch: "main", workflowFiles: [] };
const ada = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });

/** Notes on devbox with its lead (th-lead) and a task of it (T4, th-task), the project Site beside it, and the wakes its lead gets. */
async function rig(answer: Answer = () => undefined) {
  const k = kit();
  clones(k.hub);
  const n = await node(k, ["repos", "project_env_copy"], (call) => {
    const own = answer(call);
    if (own) return own;
    if (call.op === "repo_inspect" && call.path === "/home/me/src/api") return { ok: API };
    return undefined;
  });
  gh(k, { "repos/acme/api": { default_branch: "main", allow_squash_merge: true }, "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  n.event({ type: "project_upserted", projectId: "notes", title: "Notes", workspaceRoot: "/home/me/notes", updatedAt: AT });
  n.event({ type: "project_upserted", projectId: "site", title: "Site", workspaceRoot: "/home/me/site", updatedAt: AT });
  await settle();
  const db = k.hub.db.conn;
  db.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'notes', 'th-lead', '', 1)");
  db.run(
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (4, 'devbox', 'notes', 'W1', 'running', 'th-task', '{"taskId":"T4","projectRef":{"machineId":"devbox","projectId":"notes"}}')`,
  );
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  registerLeadCalls(k.hub);
  const send = (threadId: string | undefined, call: Record<string, unknown>, cwd = "/home/me/notes") =>
    leadCalls(k.hub).answer("devbox", { id: "c1", cwd, call: call as never, ...(threadId === undefined ? {} : { threadId }) });
  /** The lead's call: its result, or throws with the refusal. */
  const lead = async (call: Record<string, unknown>): Promise<Record<string, any>> => {
    const frame = await send("th-lead", call);
    if ("error" in frame) throw new Error(`${call.op}: ${JSON.stringify(frame.error)}`);
    return frame.result;
  };
  const lines = () =>
    events(k.hub)
      .page(0, ["chat.activity"])
      .events.filter((e) => e.machineId === NOTES.machineId && e.projectId === NOTES.projectId)
      .map((e) => e.data as ChatActivityEventData)
      .filter((d) => d.setupId !== undefined);
  const undo = (m: ChatActivityEventData, by = ada) => k.call(by, "project_setup_undo", { projectRef: NOTES, messageId: m.setupId });
  const names = () => repos.of(db, NOTES).map((r) => r.name);
  return { ...k, n, db, wakes, send, lead, lines, undo, names };
}

const refusal = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);

test("a lead adds a repo by path and takes it out; each is recorded in Activity, and a person's Undo puts each back", async () => {
  const k = await rig();
  const out = await k.lead({ op: "repo_add", path: "/home/me/src/api/" });
  expect(out).toMatchObject({ op: "repo_add", repo: "api", path: "/home/me/src/api" });
  expect(out.next).toContain("spawn_agent takes it with repo");
  expect(k.names()).toEqual(["api"]);
  expect(chat(k.hub).page(NOTES, undefined, undefined, 50).messages).toEqual([]);
  expect(k.lines().map((d) => [d.label, d.setupKind])).toEqual([["Added the repo api", "repo_added"]]);

  const gone = await k.lead({ op: "repo_remove", repo: "api" });
  expect(gone).toMatchObject({ removed: "api", cancelled: [] });
  expect(k.names()).toEqual([]);
  expect(k.lines().map((d) => d.label)).toEqual(["Added the repo api", "Removed the repo api"]);
  expect(refusal(await k.send("th-lead", { op: "repo_remove", repo: "api" }))?.code).toBe("not_found");

  // Undo is a person's: an agent's key and a read-only one are refused, and nothing changes.
  const [added, removed] = k.lines() as [ChatActivityEventData, ChatActivityEventData];
  expect(await k.refused(key("operate"), "project_setup_undo", { projectRef: NOTES, messageId: removed.setupId })).toBe("forbidden");
  expect(await k.refused(key("read", { human: true }), "project_setup_undo", { projectRef: NOTES, messageId: removed.setupId })).toBe("forbidden");
  expect(await k.refused(ada, "project_setup_undo", { projectRef: { machineId: "devbox", projectId: "site" }, messageId: removed.setupId })).toBe("not_found");
  expect(k.names()).toEqual([]);

  // Undoing the remove adds it back under its name; Activity records it undone, and the lead hears of it with its next wake.
  expect(await k.ok(ada, "project_setup_undo", { projectRef: NOTES, messageId: removed.setupId })).toEqual({ ok: true });
  expect(k.names()).toEqual(["api"]);
  expect(k.lines().at(-1)).toMatchObject({ setupId: removed.setupId, setupKind: "repo_removed", undone: true });
  expect(k.wakes.at(-1)).toEqual({
    kind: "line",
    line: "quiet",
    text: 'Ada undid a setup change of yours: "Removed the repo api". It is as it was before; make it again only if they ask.',
  });
  expect(await k.ok(ada, "project_setup_undo", { projectRef: NOTES, messageId: removed.setupId })).toEqual({ ok: true, next: "Already undone." });

  // Undoing the add takes it out, and the node forgets the checkout the add registered; its files stay.
  const checkout = repos.of(k.db, NOTES)[0]?.checkout.projectId;
  expect(await k.ok(ada, "project_setup_undo", { projectRef: NOTES, messageId: added.setupId })).toEqual({ ok: true, next: "Its checkout stays on disk at /home/me/src/api." });
  expect(k.names()).toEqual([]);
  expect(k.n.calls.filter((c) => c.op === "project_remove")).toEqual([{ op: "project_remove", projectId: checkout as string }]);
  expect(k.lines().filter((d) => d.undone === true).map((d) => d.setupId)).toEqual([removed.setupId, added.setupId]);
  expect(k.db.query("SELECT COUNT(*) AS n FROM project_setup_changes WHERE undone_ms IS NULL").get()).toEqual({ n: 0 });
});

test("the setup calls are a lead's, for its own bot: a task, a person's shell and another bot's session are refused", async () => {
  const k = await rig();
  for (const call of [{ op: "repo_add", path: "/home/me/src/api" }, { op: "repo_remove", repo: "api" }, { op: "project_setup", title: "Mine" }]) {
    const task = refusal(await k.send("th-task", call));
    expect([task?.code, task?.message]).toEqual(["forbidden", `${call.op} is a lead's call, and T4 is a task.`]);
    expect(task?.fix).toContain("ask your lead");
    // A person's shell in the project's folder: the app is where a person changes it.
    expect(refusal(await k.send(undefined, call))).toEqual({
      code: "forbidden",
      message: `${call.op} is a bot's lead's call, from its own session.`,
      fix: "A person changes the same in the bot's settings in the app.",
    });
    // The lead's session from another project's folder acts on no project but its own.
    expect(refusal(await k.send("th-lead", call, "/home/me/site"))?.message).toBe(
      "this session works for bot devbox/notes, not for the bot its working directory is in",
    );
  }
  expect(k.names()).toEqual([]);
  expect(store(k.hub).projectGet(NOTES)?.title).toBe("Notes");
  expect(store(k.hub).projectGet({ machineId: "devbox", projectId: "site" })?.title).toBe("Site");
  expect(k.lines()).toEqual([]);
});

// What guards people has no field in a setup call: named anyway, it is refused with who can do it and where. The
// riskiest of them; the rest share the same check.
const NAMED: [PeopleOnly, string, unknown][] = [
  ["approval_mode", "approvalMode", "yolo"],
  ["card", "card", "V12"],
  ["vault", "vault", [{ kind: "login", site: "example.org" }]],
  ["mcp_servers", "mcpServers", [{ name: "mail", command: "npx" }]],
  ["delete", "delete", true],
  ["another_project", "projectId", "site"],
];
test.each(NAMED)("%s is people's: project_setup with %s is refused to a lead and to a task", async (thing, field, value) => {
  const k = await rig();
  for (const thread of ["th-lead", "th-task"]) {
    expect(refusal(await k.send(thread, { op: "project_setup", title: "Mine", [field]: value }))).toEqual({
      code: "forbidden",
      message: `project_setup has no ${field}. ${PEOPLE_ONLY[thing]}`,
    });
  }
  // Nothing of the call took, its allowed field included.
  expect(store(k.hub).projectGet(NOTES)?.title).toBe("Notes");
  expect(k.lines()).toEqual([]);
});

// ---- project_setup.

const setupLines = (hub: Hub, r: ProjectRef) =>
  events(hub)
    .page(0, ["chat.activity"])
    .events.filter((e) => e.machineId === r.machineId && e.projectId === r.projectId)
    .map((e) => e.data as ChatActivityEventData)
    .filter((d) => d.setupId !== undefined);

/** Shop (p1) on devbox with a vault, its lead (th-lead) and a task of it; `files` are what the node reads from the lead's working directory. */
async function setupRig(files: Record<string, Uint8Array> = {}) {
  const k = vaultHub();
  startVault(k.hub);
  await k.v.load();
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  const n = await node(k, ["repos", "project_settings"], (call) => {
    if (call.op !== "read_image") return undefined;
    const f = files[`${call.sessionId}:${call.path}`];
    if (!f) return { err: { code: "invalid", message: `${call.path} is outside your working directory.` } };
    const at = call.offset ?? 0;
    return { ok: { kind: "image", name: call.path, mime: "image/png", bytes: f.length, dataB64: b64(f.subarray(at, at + 4096)) } };
  });
  n.event({ type: "project_upserted", projectId: "p1", title: "Shop", workspaceRoot: "/srv/p1", updatedAt: AT });
  n.event({ type: "project_upserted", projectId: "p2", title: "Blog", workspaceRoot: "/srv/p2", updatedAt: AT });
  await settle();
  const db = k.hub.db.conn;
  db.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'p1', 'th-lead', '', 1)");
  db.run(
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (4, 'devbox', 'p1', 'W1', 'running', 'th-task', '{"taskId":"T4","projectRef":{"machineId":"devbox","projectId":"p1"}}')`,
  );
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  registerLeadCalls(k.hub);
  const send = (threadId: string, call: Record<string, unknown>) => leadCalls(k.hub).answer("devbox", { id: "c1", cwd: "/srv/p1", call: { op: "project_setup", ...call } as never, threadId });
  /** The lead's project_setup: its result, or throws with the refusal. */
  const setup = async (call: Record<string, unknown>): Promise<Record<string, any>> => {
    const frame = await send("th-lead", call);
    if ("error" in frame) throw new ToolError(frame.error.code as never, frame.error.message, frame.error.fix);
    return frame.result;
  };
  const lines = () => setupLines(k.hub, PROJECT);
  const undo = (m: ChatActivityEventData | undefined, by = k.ownerDevice) => k.call<{ ok: true; next?: string }>(by, "project_setup_undo", { projectRef: PROJECT, messageId: m?.setupId });
  const shop = () => store(k.hub).projectGet(PROJECT);
  return { ...k, n, db, wakes, send, setup, lines, undo, shop };
}

test("project_setup refuses a value that looks like a key, a secret a person set, and fleetd's own names; nothing of the call takes", async () => {
  const k = await setupRig();
  const token = `sk-ant-api03-${"a".repeat(48)}`;
  // A payment key by its shape under any name, and an opaque value under a name that usually holds a credential.
  const paid = `sk_live_${"4eC3".repeat(6)}`;
  const keys = [
    { name: "MODEL_KEY", value: token },
    { name: "DB_PASSWORD", value: "hunter2hunter2" },
    { name: "DATABASE_URL", value: "postgres://shop:s3cretpass@db.example/shop" },
    { name: "STRIPE_KEY", value: paid },
    { name: "PAYMENTS", value: paid.replace("sk_live", "rk_test") },
    { name: "SESSION_COOKIE", value: "f3a91c07b2d84e65" },
    // A URL with a password in it under any name, and what only dresses as an address under a credential's name.
    { name: "REDIS_URL", value: "redis://:s3cretpw9@localhost:6379" },
    { name: "SESSION_STORE", value: "redis://app:s3cretpw9@localhost:6379" },
    { name: "AUTH_HEADER", value: "bearer:f3a91c07b2d84e65" },
    { name: "API_TOKEN", value: "MTk4NjIyNDgz.Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs" },
    { name: "PRIVATE_KEY", value: `/${"Zm9vYmFy".repeat(5)}9` },
    { name: "AUTH_ORIGINS", value: "http://localhost:3000,f3a91c07b2d84e65" },
  ];
  for (const v of keys) {
    const refused = await refusalOf(k.setup({ title: "Storefront", env: { set: [{ name: "REGION", value: "eu" }, v] } }));
    expect([refused.code, refused.message, refused.fix]).toEqual([
      "forbidden",
      `${v.name}'s value looks like a key or a password, and project_setup sets plain variables only.`,
      `Call request_secret for ${v.name}: the person enters it on their own device, and it never passes through you`,
    ]);
  }
  // A secret a person set is theirs: a lead neither overwrites nor removes it.
  const sealed = Buffer.from((await import("../src/shared/sealed_box.ts")).seal(k.hubPub(), Buffer.from("planted-setup-1"))).toString("base64");
  await k.call(k.ownerDevice, "project_env_set", { ...PROJECT, set: [{ kind: "secret", name: "STRIPE", sealed }] });
  for (const env of [{ set: [{ name: "STRIPE", value: "off" }] }, { remove: ["STRIPE"] }]) {
    expect((await refusalOf(k.setup({ env }))).message).toBe(`STRIPE is a secret a person set. ${PEOPLE_ONLY.vault}`);
  }
  expect((await refusalOf(k.setup({ env: { set: [{ name: "FLEETD_HOME", value: "/x" }] } }))).code).toBe("invalid");
  expect((await refusalOf(k.setup({ env: { set: [{ name: "A", value: "1" }], remove: ["A"] } }))).message).toBe("A is both set and removed.");
  // The rule: a name that changes what later sessions run, or where they connect, is a person's to set, never a
  // lead's: the same names an agent's vault_store refuses. Setup commands are the lead's as before.
  for (const name of ["BASH_ENV", "NODE_OPTIONS", "LD_PRELOAD", "GIT_SSH_COMMAND", "git_ssh_command"]) {
    const refused = await refusalOf(k.setup({ env: { set: [{ name: "REGION", value: "eu" }, { name, value: "/tmp/x" }] } }));
    expect([refused.code, refused.message], name).toEqual(["invalid", `${name} changes what later sessions run: an agent can't store it.`]);
  }
  for (const name of ["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "PIP_INDEX_URL"]) {
    const refused = await refusalOf(k.setup({ env: { set: [{ name, value: "http://localhost:8080" }] } }));
    expect(refused.message, name).toBe(`${name} changes where later sessions connect or read their settings: an agent can't store it.`);
    expect(refused.fix).toContain("a person may set it in the bot's Vault");
  }
  // A person still sets one, in the bot's Vault.
  await k.call(k.ownerDevice, "project_env_set", { ...PROJECT, set: [{ kind: "plain", name: "NODE_OPTIONS", value: "--max-old-space-size=4096" }] });
  expect(projectSettings(k.hub).env(PROJECT).map((v) => v.name)).toContain("NODE_OPTIONS");
  await k.call(k.ownerDevice, "project_env_set", { ...PROJECT, remove: ["NODE_OPTIONS"] });
  expect([k.shop()?.title, projectSettings(k.hub).env(PROJECT).map((v) => [v.name, v.kind]), k.lines()]).toEqual(["Shop", [["STRIPE", "secret"]], []]);
  // Such a name alone refuses nothing: a word, a number, a host, a path and a URL with no login in it are plain,
  // digits in them or not, and so is a list of them.
  const plainOnes = [
    { name: "SORT_KEY", value: "createdAt" },
    { name: "SESSION_TTL", value: "3600" },
    { name: "SESSION_MAX_AGE", value: "2592000000" },
    { name: "AUTH_URL", value: "https://login.example.com" },
    { name: "NEXTAUTH_URL", value: "http://localhost:3000" },
    { name: "KEYCLOAK_URL", value: "http://localhost:8080" },
    { name: "SESSION_STORE", value: "redis://localhost:6379" },
    { name: "AUTH0_DOMAIN", value: "dev-shop1.us.auth0.com" },
    { name: "COOKIE_DOMAIN", value: "app1.example.com" },
    { name: "AUTH_HOST", value: "127.0.0.1:8080" },
    { name: "AUTH_ORIGINS", value: "http://localhost:3000,http://localhost:5173" },
    { name: "KEY_FILE", value: "./certs/dev1/server.pem" },
    { name: "SESSION_DIR", value: "/var/lib/shop1/sessions" },
    { name: "PUBLISHABLE", value: paid.replace("sk_", "pk_") },
  ];
  // One at a time, as one refused variable refuses its whole call.
  for (const v of plainOnes) expect((await k.setup({ env: { set: [v] } })).changed).toEqual([`Set the variable ${v.name}`]);
  expect(projectSettings(k.hub).env(PROJECT).filter((v) => v.kind === "plain").map((v) => v.name).sort()).toEqual(plainOnes.map((v) => v.name).sort());
  k.done();
});

test("project_setup archives the bot, and only a person brings it back", async () => {
  const k = await setupRig();
  const out = await k.setup({ archive: true });
  expect(out.changed).toEqual(["Archived the bot"]);
  expect(out.next).toEndWith("The bot is archived: say so in one line and end your turn; nothing wakes you until a person brings it back.");
  expect(k.shop()?.archivedAt).toBeDefined();
  expect((await k.setup({ archive: true })).changed).toEqual([]);
  expect((await refusalOf(k.setup({ archive: false }))).message).toBe("archive takes true only: a person brings an archived bot back, from the app.");
  expect(await k.undo(k.lines()[0])).toEqual({ ok: true, next: "Its lead starts with the next chat message." });
  expect(k.shop()?.archivedAt).toBeUndefined();
  k.done();
});

test("project_setup checks the whole call before it changes anything", async () => {
  const k = await setupRig();
  const bad: [Record<string, unknown>, string][] = [
    [{}, "project_setup changes nothing as sent."],
    [{ title: "Mine", icon: { face: "wink", color: "teal" }, picture: "logo.png" }, "Give icon or picture, not both: an icon replaces a picture."],
    [{ title: "   " }, "A bot's title has at least one letter."],
  ];
  for (const [call, message] of bad) expect((await refusalOf(k.setup(call))).message).toBe(message);
  expect((await refusalOf(k.setup({ title: "Mine", setup: { commands: ["make"], repo: "nope" } }))).code).toBe("not_found");
  // An icon or a color fleetd doesn't draw never passes the call's contract.
  expect((await refusalOf(k.setup({ title: "Mine", icon: { face: "dragon", color: "teal" } }))).code).toBe("invalid");
  expect((await refusalOf(k.setup({ title: "Mine", color: "neon" }))).code).toBe("invalid");
  expect([k.shop()?.title, k.lines()]).toEqual(["Shop", []]);
  k.done();
});

test("a repo GitHub doesn't show the workspace: the lead is told to put Connect GitHub in the chat, not a menu path", async () => {
  const k = await rig((call) => (call.op === "repo_clone" ? { err: { code: "git", message: "fatal: could not read Username for 'https://github.com'" } } : undefined));
  const card = '{"v":1,"kind":"ask","connect":"github","repo":"acme/web",';
  const refused = refusal(await k.send("th-lead", { op: "repo_add", url: "acme/web" }));
  expect(refused?.fix).toContain(card);
  expect(refused?.fix).not.toContain("gh auth login");
  // With no gh login to say so, only the clone finds out.
  await k.lead({ op: "repo_add", url: "acme/shop" });
  await settle();
  expect(k.wakes.at(-1)).toMatchObject({ text: expect.stringContaining('"connect":"github","repo":"acme/shop"') });
  // A person's own add that failed: the same card, asked of the lead.
  k.wakes.length = 0;
  await k.call(ada, "project_repo_add", { ...NOTES, url: "acme/web" });
  expect(k.wakes).toEqual([expect.objectContaining({ text: expect.stringContaining(card) })]);
  // GitHub has the whole account already: the name is what is wrong, and no card asks for what is there.
  githubApps(k.hub).reaches = () => true;
  const misspelled = refusal(await k.send("th-lead", { op: "repo_add", url: "acme/web" }));
  expect(misspelled?.fix).toContain("ask the person for the right name");
});

test("a repo is read as the workspace's GitHub App where it reaches it", async () => {
  const k = kit();
  const asked: string[] = [];
  githubApps(k.hub).tokenFor = async (repo) => void asked.push(repo) as undefined;
  const path = process.env.PATH;
  process.env.PATH = "/nowhere";
  try {
    await addingGh(k.hub).github().inspectRepo("acme/web", undefined).catch(() => undefined);
  } finally {
    process.env.PATH = path;
  }
  expect(asked).toContain("acme/web");
});
