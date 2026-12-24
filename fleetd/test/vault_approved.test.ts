// An approved command that names a bot's Vault variable kept for the orders that name it (src/hub/vault/approved.ts):
// the hub sends the value with that one run, sealed to the run's computer, once a person approved the card. The node
// here is the real one's `runGated` with the fake node's key, so both ends of the frame are the code that ships.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { approvals } from "../src/hub/approvals/index.ts";
import { chatItem } from "../src/hub/approvals/outcome.ts";
import { deliveries } from "../src/hub/vault/deliver.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { runGated, type SecretsContext } from "../src/node/secrets/index.ts";
import type { GatedRun } from "../src/node/wire.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

// Each command is a process of its own on a machine that may be busy.
setDefaultTimeout(30_000);

const VALUE = "planted-approved-value-never-shown";
const NAME = "PROD_KEY";
const ENTRY = { name: NAME, secretKey: "vault.env", envName: NAME };
// The value's length and the value itself, which the node hides in what it reports.
const PRINTS = ["sh", "-c", `echo "got \${#${NAME}} $${NAME}"`];

let k: VaultHub;
let nodeHome: string;
let ctx: SecretsContext;
/** Each frame the hub sent the node, as sent. */
let frames: Record<string, unknown>[];
beforeEach(async () => {
  k = vaultHub();
  startVault(k.hub);
  await k.v.load();
  nodeHome = join(k.home, "node");
  mkdirSync(nodeHome);
  ctx = { machineId: M, roots: [nodeHome], home: nodeHome, boxKey: new NodeBoxKey(k.node.secret) };
  k.node.caps.add("gated_sealed");
  frames = [];
  approvals(k.hub).deps.nodes.runGated = async (_machine, input) => {
    frames.push(input);
    // The node's answer as the hub reads it off the link (src/hub/approvals/wire.ts `gatedOutcome`).
    const { exitCode, outputTail, timedOut, error } = await runGated({ id: `g${frames.length}`, ...input } as GatedRun, ctx);
    return { ...(typeof exitCode === "number" ? { exitCode } : {}), outputTail, timedOut, ...(error === undefined ? {} : { error }) };
  };
});
afterEach(() => k.done());

const save = (input: Record<string, unknown>) =>
  k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", { kind: "env", scope: "project", ...input }).then((o) => o.item.itemId);
const secret = (r: ProjectRef, reach: "all" | "orders", envName = NAME) => save({ ...r, envName, sealed: k.sealToHub({ value: VALUE }), reach });
const ask = (r: ProjectRef, secretEnv: Record<string, unknown>[], argv = PRINTS) =>
  approvals(k.hub).gatedRun(r, { argv, cwd: nodeHome, class: "credential", reason: "ship", timeoutSec: 20, secretEnv } as never);
const approve = async (requestId: string) => {
  const a = approvals(k.hub);
  await a.runApproved(a.changeFrom(requestId, "open", (r) => { r.state = "approved"; r.answeredBy = "human:Ada"; })!);
  return a.get(requestId)!;
};
const sent = (frame: Record<string, unknown>) => (frame.secretEnv as { sealed?: string }[]).map((e) => e.sealed);
const delivered = () => k.v.audit.list("action = 'deliver'", [], undefined, 50).filter((e) => (e.data as { via?: string } | undefined)?.via === "gated_run");
/** Every row of every table of the hub, as text. */
const stored = () =>
  k.hub.db
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => JSON.stringify(k.hub.db.all(`SELECT * FROM "${name}"`)))
    .join("\n");
/** Every file under the node's home, as text. */
const onDisk = (dir = nodeHome): string =>
  readdirSync(dir, { withFileTypes: true })
    .map((f) => (f.isDirectory() ? onDisk(join(dir, f.name)) : readFileSync(join(dir, f.name), "latin1")))
    .join("\n");

test("an approved command gets the variable it names for that one run, and nothing keeps the value", async () => {
  await secret(PROJECT, "orders");
  await deliveries(k.hub).reconcile(M);
  expect(k.node.projectFiles.get("p1")?.has(NAME) ?? false).toBe(false);

  // The card names the variable, the command and the computer; nothing leaves the hub until a person approves it.
  const asked = await ask(PROJECT, [ENTRY]);
  expect(asked.text).toStartWith(`Run ${PRINTS[0]} `);
  expect(asked.text).toContain(` on ${M} in ${nodeHome}: ship`);
  expect(chatItem(asked)).toMatchObject({ gated: { argv: PRINTS, cwd: nodeHome, secretEnv: [ENTRY] } });
  expect(frames).toEqual([]);
  expect(delivered()).toEqual([]);

  const ran = await approve(asked.requestId);
  expect(ran.state).toBe("ran");
  expect(ran.outputTail).toBe(`got ${VALUE.length} [secret]`);
  expect(frames).toHaveLength(1);
  const [sealed] = sent(frames[0]!);
  expect(sealed).toBeString();

  // Not in the request, its outcome, an event, a notification or any other row; not on the node's disk; one use logged.
  for (const kept of [stored(), onDisk(), JSON.stringify([ran, chatItem(ran)])]) {
    expect(kept).not.toContain(VALUE);
    expect(kept).not.toContain(sealed!);
  }
  expect(delivered()).toMatchObject([{ action: "deliver", outcome: "ok", machineId: M, projectId: "p1", data: { names: [NAME], host: M, via: "gated_run" } }]);

  // The value sent is for that run alone: another request's frame carrying it runs nothing.
  const replay = await runGated({ id: "r1", ...frames[0], requestId: "Q-other" } as GatedRun, ctx);
  expect(replay).toMatchObject({ exitCode: null, outputTail: "" });
  expect(replay.error).toContain(`the value sent for ${NAME} is not for this command on ${M}`);
  const other = await runGated({ id: "r2", ...frames[0], argv: ["sh", "-c", `echo "$${NAME}" | rev`] } as GatedRun, ctx);
  expect(other).toMatchObject({ exitCode: null, outputTail: "" });
});

test("only the variables the command names, of its own bot, are sent", async () => {
  await secret(PROJECT, "orders");
  await secret(PROJECT, "orders", "OTHER_KEY");
  await secret(PROJECT, "all", "EVERY_KEY");

  // Another bot's command naming it gets no value: the name is looked up for the command's own bot.
  const theirs = await approve((await ask(OTHER, [ENTRY])).requestId);
  expect(theirs.state).toBe("failed");
  expect(theirs.evidence).toContain("secret vault.env was never delivered");
  expect(sent(frames[0]!)).toEqual([undefined]);
  expect(delivered()).toEqual([]);

  // Its own bot's: the one it names is sent, the one it doesn't name is not, and a variable every agent gets is read
  // from the bot's file on the computer, as before.
  const every = { name: "EVERY_KEY", secretKey: "vault.env", envName: "EVERY_KEY" };
  const mine = await approve((await ask(PROJECT, [ENTRY, every], ["true"])).requestId);
  expect(mine.evidence).toContain("secret vault.env was never delivered");
  const [named, fromFile] = sent(frames[1]!);
  expect(named).toBeString();
  expect(fromFile).toBeUndefined();
  expect(delivered().map((e) => (e.data as { names: string[] }).names)).toEqual([[NAME]]);
  expect(JSON.stringify(frames)).not.toContain("OTHER_KEY");
  expect(`${stored()}${JSON.stringify([theirs, mine])}`).not.toContain(VALUE);
});

test("a computer whose fleetd can't take a sent value gets a plain refusal, and nothing is sent", async () => {
  await secret(PROJECT, "orders");
  await secret(PROJECT, "all", "EVERY_KEY");
  k.node.caps.delete("gated_sealed");
  const ran = await approve((await ask(PROJECT, [ENTRY])).requestId);
  expect(ran.state).toBe("failed");
  expect(ran.evidence).toContain(`fleetd on ${M} is too old to take ${NAME}`);
  expect(ran.evidence).toContain(`update fleetd on ${M}`);
  expect(frames).toEqual([]);
  expect(delivered()).toEqual([]);

  // What exists today still runs there: a variable every agent gets goes out as it always did.
  await approve((await ask(PROJECT, [{ name: "EVERY_KEY", secretKey: "vault.env", envName: "EVERY_KEY" }], ["true"])).requestId);
  expect(frames).toHaveLength(1);
  expect(sent(frames[0]!)).toEqual([undefined]);
});

test("a lead that named such a variable under another key is told the entry that reads it", async () => {
  await secret(PROJECT, "orders");
  const ran = await approve((await ask(PROJECT, [{ name: NAME, secretKey: "prod.key" }])).requestId);
  expect(ran.state).toBe("failed");
  expect(ran.evidence).toContain(`${NAME} is this bot's Vault variable kept for the orders that name it`);
  expect(ran.evidence).toContain(JSON.stringify(ENTRY));
  expect(sent(frames[0]!)).toEqual([undefined]);

  // Another bot's lead learns nothing of it.
  const theirs = await approve((await ask(OTHER, [{ name: NAME, secretKey: "prod.key" }])).requestId);
  expect(theirs.evidence).toContain("secret prod.key was never delivered");
  expect(theirs.evidence).not.toContain("Vault variable");
});

test("with the vault locked the command isn't run", async () => {
  await secret(PROJECT, "orders");
  const asked = await ask(PROJECT, [ENTRY]);
  await k.v.keys.store("passphrase", crypto.randomUUID());
  await k.v.reload();
  expect(k.v.keys.locked).toBe(true);
  const ran = await approve(asked.requestId);
  expect(ran.state).toBe("failed");
  expect(ran.evidence).toContain("fleetd's vault is locked");
  expect(frames).toEqual([]);
});
