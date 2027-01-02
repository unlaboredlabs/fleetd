// Concurrent sealedOn writers must serialize on row locks (`FOR UPDATE`) so neither a concurrent
// spread pass, renewal, sign-in, nor account update drops an entry or deadlocks.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import {
  CAP_CLAUDE_ACCOUNTS,
  CAP_CLAUDE_RESEAL,
  CAP_CODEX,
  CAP_GEMINI_KEY,
  CAP_MODEL_ACCOUNTS,
  CAP_MODEL_SIGNIN_RENEW,
  CAP_ONEPASSWORD,
  CAP_OPENAI_KEY,
  CAP_SECRET_RESEAL,
  CAP_XAI_KEY,
} from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import type { Tx } from "../../src/area.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { disconnect } from "../../src/github/people.ts";
import { PROVIDER as GOOGLE_PROVIDER, SCOPE as GOOGLE_SCOPE } from "../../src/google/server.ts";
import { put as putMcpServer } from "../../src/mcp_servers/store.ts";
import { removePerson } from "../../src/people/store.ts";
import { createPersonalComputer, revokePersonalComputer } from "../../src/personal/store.ts";
import { tested } from "../../src/vault/account_stop.ts";
import { renewSignins } from "../../src/vault/chatgpt_renew.ts";
import { toMachines } from "../../src/vault/claude_runner.ts";
import { fingerprint, keep, keepGrokRenewal, keepPlan, renewedOnFleetd } from "../../src/vault/kept_signins.ts";
import { spreadSecrets } from "../../src/vault/secret_spread.ts";
import { key, mcpClient, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const OWNER = "p_owneraaa";
const CAPS = [
  CAP_CLAUDE_ACCOUNTS,
  CAP_CLAUDE_RESEAL,
  CAP_CODEX,
  CAP_GEMINI_KEY,
  CAP_OPENAI_KEY,
  CAP_XAI_KEY,
  CAP_ONEPASSWORD,
  CAP_SECRET_RESEAL,
  CAP_MODEL_ACCOUNTS,
  CAP_MODEL_SIGNIN_RENEW,
];
const OLD_CAPS = [CAP_CLAUDE_ACCOUNTS, CAP_MODEL_ACCOUNTS];
const DAY = 24 * 60 * 60_000;
const ACCESS = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } })).toString("base64url")}.y`;
const signinFile = (refresh: string, endsMs: number, account = "acct-1") =>
  JSON.stringify({ version: 1, access_token: ACCESS, refresh_token: refresh, expires_at_ms: endsMs, account_id: account });
const grokFile = (refresh: string, access: string, endsMs: number) =>
  JSON.stringify({ access_token: access, refresh_token: refresh, expires_at: new Date(endsMs).toISOString() });

const codeFor = (t: TestTeam, machineId: string) =>
  one.service.db.transaction(t.id, async (tx) => (await (createEnrollToken as (...a: unknown[]) => Promise<{ token: string }>)(tx, clock, machineId, machineId === RUNNER_ID)).token);

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});

afterAll(async () => {
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, one, two);
});

type Call = {
  op: string;
  to?: string;
  provider?: string;
  personId?: string;
  account?: { kind: string; personId?: string };
  sealed?: string;
  set?: { sealed?: string; endpoint?: string };
  code?: string;
  renew?: boolean;
};

class Node {
  readonly holds = new Map<string, string>();
  onCall?: (c: Call) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId: string,
    readonly caps: string[] = CAPS,
  ) {}

  get boxKey(): string {
    return Buffer.from(publicKeyOf(this.secret)).toString("base64");
  }

  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities: this.caps, enrollToken: await codeFor(this.t, this.machineId) });
    nodes.push(this.node);
    const send = this.node.ws.send.bind(this.node.ws);
    this.node.ws.send = (data: string | ArrayBufferLike | ArrayBufferView) =>
      send(typeof data === "string" && data.startsWith('{"t":"hello"') ? JSON.stringify({ ...JSON.parse(data), boxPubKey: this.boxKey }) : (data as never));
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") void this.call(JSON.parse(e.data) as Frame & { id: string; call: Call });
    });
    await until(async () => (await this.t.link(this.machineId))?.connection_id && (await this.t.machine(this.machineId))?.boxPubKey === this.boxKey, `${this.machineId} linked`);
    return this;
  }

  seal(value: string) {
    return { machineId: this.machineId, sealed: Buffer.from(sealBox(publicKeyOf(this.secret), new Uint8Array(Buffer.from(value)))).toString("base64") };
  }

  private open(sealed: string): string | undefined {
    const opened = openSealed(this.secret, new Uint8Array(Buffer.from(sealed, "base64")));
    return opened ? Buffer.from(opened).toString("utf8") : undefined;
  }

  private async call(f: { t: string; id: string; call: Call }): Promise<void> {
    if (f.t !== "session_call") return;
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const err = (message: string) => this.node.send({ t: "session_reply", id: f.id, result: { err: { message } } } as never);
    const c = f.call;
    if (this.onCall) {
      const custom = await this.onCall(c);
      if (custom !== undefined) return ok(custom);
    }
    const resealed = (held: string | undefined, kind = "secret_resealed") =>
      ok({ kind, ...(held !== undefined ? { sealed: Buffer.from(sealBox(new Uint8Array(Buffer.from(c.to!, "base64")), new Uint8Array(Buffer.from(held)))).toString("base64") } : {}) });
    if (c.op === "gemini_key_reseal") return resealed(this.holds.get("gemini"));
    if (c.op === "openai_key_reseal") return resealed(this.holds.get("openai"));
    if (c.op === "xai_key_reseal") return resealed(this.holds.get("xai"));
    if (c.op === "onepassword_token_reseal") return resealed(this.holds.get(`op:${c.personId}`));
    if (c.op === "claude_account_reseal") {
      const k = c.account?.kind === "hub" ? "claude:hub" : `claude:${c.account?.personId}`;
      return resealed(this.holds.get(k), "claude_account_resealed");
    }
    if (c.op === "model_signin_reseal") return resealed(this.holds.get(`${c.provider}:${c.personId}`));
    if (c.op === "model_signin_renew") {
      const held = this.holds.get(`${c.provider}:${c.personId}`);
      if (!held) return ok({ kind: "model_signin_renewed" });
      const parsed = JSON.parse(held) as { refresh_token: string; expires_at_ms: number };
      return ok({ kind: "model_signin_renewed", fingerprint: fingerprintOf(parsed.refresh_token), expiresAtMs: parsed.expires_at_ms });
    }
    if (c.op === "gemini_key" && c.set?.sealed) {
      const v = this.open(c.set.sealed);
      if (!v) return err("bad box");
      this.holds.set("gemini", v);
      return ok({ kind: "gemini_key_saved", fingerprint: fingerprintOf(v) });
    }
    if (c.op === "openai_key" && c.set?.sealed) {
      const v = this.open(c.set.sealed);
      if (!v) return err("bad box");
      this.holds.set("openai", v);
      return ok({ kind: "openai_key_saved", fingerprint: fingerprintOf(v) });
    }
    if (c.op === "xai_key" && c.set?.sealed) {
      const v = this.open(c.set.sealed);
      if (!v) return err("bad box");
      this.holds.set("xai", v);
      return ok({ kind: "xai_key_saved", fingerprint: fingerprintOf(v) });
    }
    if (c.op === "onepassword_token" && c.sealed) {
      const v = this.open(c.sealed);
      if (!v) return err("bad box");
      this.holds.set(`op:${c.personId}`, v);
      return ok({ kind: "onepassword_token_saved", fingerprint: fingerprintOf(v) });
    }
    if (c.op === "claude_account_secret" && c.set?.sealed) {
      const v = this.open(c.set.sealed);
      if (!v) return err("bad box");
      const k = c.account?.kind === "hub" ? "claude:hub" : `claude:${c.account?.personId}`;
      this.holds.set(k, v);
      return ok({ kind: "claude_account_saved", fingerprint: fingerprintOf(v) });
    }
    if (c.op === "model_signin_secret") {
      if (!c.set?.sealed) {
        this.holds.delete(`${c.provider}:${c.personId}`);
        return ok({ kind: "model_signin_forgotten" });
      }
      const v = this.open(c.set.sealed);
      if (!v) return err("bad box");
      const parsed = JSON.parse(v) as { refresh_token: string };
      this.holds.set(`${c.provider}:${c.personId}`, v);
      return ok({ kind: "model_signin_saved", fingerprint: fingerprintOf(parsed.refresh_token) });
    }
    err(`unexpected ${c.op}`);
  }
}

/** Pauses the `skip + 1`-th transaction on `inst` for `team` whose SQL matches `needle` right after that statement resolves. */
function pauseAfterSelect(inst: Instance, team: string, needle: string, skip = 0) {
  const orig = inst.service.db.transaction;
  let remaining = skip;
  let armed = true;
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inst.service.db.transaction = (async <T>(t: string, work: (tx: Tx) => Promise<T>): Promise<T> =>
    orig(t, (tx) => {
      if (t !== team) return work(tx);
      const wrapped = new Proxy(tx, {
        apply(target, thisArg, argArray: [TemplateStringsArray, ...unknown[]]) {
          const strings = argArray[0];
          const sql = Array.isArray(strings) ? strings.join(" ") : "";
          const query = Reflect.apply(target, thisArg, argArray) as Promise<unknown>;
          if (!armed || !sql.includes(needle)) return query;
          if (remaining > 0) {
            remaining -= 1;
            return query;
          }
          armed = false;
          return query.then(async (rows) => {
            paused.resolve();
            await release.promise;
            return rows;
          });
        },
      });
      return work(wrapped);
    })) as typeof orig;
  return {
    paused: paused.promise,
    release: () => release.resolve(),
    restore: () => {
      inst.service.db.transaction = orig;
    },
  };
}

/** Waits until `other` finishes (no row lock held) OR Postgres reports a session in this database waiting on a Lock for any `tables`. */
async function waitForOverlap(other: Promise<unknown>, ...tables: string[]) {
  let done = false;
  void other.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await until(async () => {
    if (done) return true;
    const rows = await db.admin<{ query: string }[]>`
      select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    return rows.some((r) => tables.some((table) => r.query.toLowerCase().includes(table.toLowerCase())));
  }, `overlap or lock wait on ${tables.join("/")}`);
}

async function setupTeam(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${OWNER}, 'Ada', 'owner', 0)`;
  const owner = await mcpClient([one.httpPort], name, await key(db, t.id, OWNER, { role: "admin", human: true, person: OWNER }));
  return { t, owner };
}

test("secret_spread: concurrent sealedOn update on model_accounts keeps both machines", async () => {
  const { t } = await setupTeam("overlap-spread-model");
  await keep(one.service, t.id, "openai", OWNER, new TextEncoder().encode(signinFile("rt-1", NOW + 10 * DAY)), "ChatGPT Plus");
  const devbox = await new Node(t, "devbox").link(0);
  const linux = await new Node(t, "linux").link(1);
  await until(async () => {
    if (!devbox.holds.has(`openai:${OWNER}`) || !linux.holds.has(`openai:${OWNER}`)) return false;
    const [r] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    const ids = new Set(r?.data.sealedOn.map((x) => x.machineId));
    return ids.has("devbox") && ids.has("linux");
  }, "initial spread recorded");
  await Promise.all([spreadSecrets({ service: one.service, team: t.id }), spreadSecrets({ service: two.service, team: t.id })]);

  const rt1 = fingerprintOf("rt-1");
  await db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', ${[{ machineId: RUNNER_ID, fingerprint: rt1 }]}::jsonb)
    where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;

  const gate = pauseAfterSelect(one, t.id, "select data from model_accounts");
  try {
    const first = spreadSecrets({ service: one.service, team: t.id });
    await gate.paused;
    const old = { machineId: "old", fingerprint: fingerprintOf("acct-1") };
    const other = db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[old]}::jsonb)
      where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    gate.release();
    await Promise.all([first, other]);
  } finally {
    gate.restore();
  }

  const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(row!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "hosted", "linux", "old"]);
});

test("secret_spread: concurrent sealedOn updates on claude_accounts (gemini, openai, xai keys) keep all machines", async () => {
  const { t, owner } = await setupTeam("overlap-spread-keys");
  const seed = await new Node(t, "seed").link(0);
  await owner.call("gemini_key_set", { sealed: [seed.seal("AIza-test-1")] });
  await owner.call("openai_key_set", { sealed: [seed.seal("sk-openai-1")] });
  await owner.call("xai_key_set", { sealed: [seed.seal("xai-key-1")] });
  const devbox = await new Node(t, "devbox").link(0);
  await until(async () => {
    if (!devbox.holds.has("gemini") || !devbox.holds.has("openai") || !devbox.holds.has("xai")) return false;
    const rows = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account in ('gemini', 'openai', 'xai')`;
    return rows.length === 3 && rows.every((r) => r.data.sealedOn.some((x) => x.machineId === "devbox"));
  }, "initial key spread recorded");
  await spreadSecrets({ service: one.service, team: t.id });

  for (const [account, value] of [
    ["gemini", "AIza-test-1"],
    ["openai", "sk-openai-1"],
    ["xai", "xai-key-1"],
  ] as const) {
    const print = fingerprintOf(value);
    await db.admin`update claude_accounts set data = jsonb_set(data, '{sealedOn}', ${[{ machineId: "seed", fingerprint: print }]}::jsonb)
      where team_id = ${t.id} and account = ${account}`;
    // heldAll reads gemini, xai, openai first (3 selects); the 4th select is the target key's record().
    const gate = pauseAfterSelect(one, t.id, "select data from claude_accounts", 3);
    try {
      const first = spreadSecrets({ service: one.service, team: t.id });
      await gate.paused;
      const other = db.admin`update claude_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[{ machineId: "extra", fingerprint: print }]}::jsonb)
        where team_id = ${t.id} and account = ${account}`;
      await waitForOverlap(other, "claude_accounts");
      gate.release();
      await Promise.all([first, other]);
    } finally {
      gate.restore();
    }
    const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${account}`;
    expect(row!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "extra", "seed"]);
  }
});

test("secret_spread: concurrent sealedOn update on onepassword_tokens keeps all machines", async () => {
  const { t, owner } = await setupTeam("overlap-spread-op");
  const seed = await new Node(t, "seed").link(0);
  await owner.call("onepassword_set", { sealed: [seed.seal("ops_token_1")] });
  const devbox = await new Node(t, "devbox").link(0);
  await until(async () => {
    if (!devbox.holds.has(`op:${OWNER}`)) return false;
    const [r] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from onepassword_tokens where team_id = ${t.id} and person_id = ${OWNER}`;
    return Boolean(r?.data.sealedOn.some((x) => x.machineId === "devbox"));
  }, "initial op spread recorded");
  await spreadSecrets({ service: one.service, team: t.id });

  const print = fingerprintOf("ops_token_1");
  await db.admin`update onepassword_tokens set data = jsonb_set(data, '{sealedOn}', ${[{ machineId: "seed", fingerprint: print }]}::jsonb)
    where team_id = ${t.id} and person_id = ${OWNER}`;
  // heldAll reads token once (skip=1 pauses inside record()).
  const gate = pauseAfterSelect(one, t.id, "select data from onepassword_tokens", 1);
  try {
    const first = spreadSecrets({ service: one.service, team: t.id });
    await gate.paused;
    const other = db.admin`update onepassword_tokens set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[{ machineId: "extra", fingerprint: print }]}::jsonb)
      where team_id = ${t.id} and person_id = ${OWNER}`;
    await waitForOverlap(other, "onepassword_tokens");
    gate.release();
    await Promise.all([first, other]);
  } finally {
    gate.restore();
  }
  const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from onepassword_tokens where team_id = ${t.id} and person_id = ${OWNER}`;
  expect(row!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "extra", "seed"]);
});

test("claude_runner: concurrent sealedOn updates on hub API key and subscription keep all machines", async () => {
  const { t, owner } = await setupTeam("overlap-claude-runner");
  const seed = await new Node(t, "seed").link(0);
  await owner.call("claude_hub_api_set", { sealed: [seed.seal("sk-ant-hub-1")] });
  await owner.call("claude_subscription_set", { sealed: [seed.seal("sk-ant-oat-1")] });
  await until(async () => (await db.admin`select 1 from claude_account_copies where team_id = ${t.id}`).length === 2, "claude copies saved");

  const devbox = await new Node(t, "devbox").link(0);
  await until(async () => {
    if (!devbox.holds.has("claude:hub") || !devbox.holds.has(`claude:${OWNER}`)) return false;
    const rows = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account in ('hub', ${OWNER})`;
    return rows.length === 2 && rows.every((r) => r.data.sealedOn.some((x) => x.machineId === "devbox"));
  }, "initial claude spread recorded");
  await toMachines({ service: one.service, team: t.id });

  for (const [account, value] of [
    ["hub", "sk-ant-hub-1"],
    [OWNER, "sk-ant-oat-1"],
  ] as const) {
    const print = fingerprintOf(value);
    await db.admin`update claude_accounts set data = jsonb_set(data, '{sealedOn}', ${[{ machineId: "seed", fingerprint: print }]}::jsonb)
      where team_id = ${t.id} and account = ${account}`;
    // heldAll does 1 select on hubApi (select data from claude_accounts) and 1 on subscriptions (select account, data ...);
    // skip=1 hits record()'s select data from claude_accounts.
    const gate = pauseAfterSelect(one, t.id, "select data from claude_accounts", 1);
    try {
      const first = toMachines({ service: one.service, team: t.id });
      await gate.paused;
      const other = db.admin`update claude_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[{ machineId: "extra", fingerprint: print }]}::jsonb)
        where team_id = ${t.id} and account = ${account}`;
      await waitForOverlap(other, "claude_accounts");
      gate.release();
      await Promise.all([first, other]);
    } finally {
      gate.restore();
    }
    const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${account}`;
    expect(row!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "extra", "seed"]);
  }
});

test("chatgpt_renew: concurrent sealedOn update during bringBack keeps older node", async () => {
  const { t } = await setupTeam("overlap-chatgpt-renew");
  await keep(one.service, t.id, "openai", OWNER, new TextEncoder().encode(signinFile("rt-1", NOW + 10 * DAY)), "ChatGPT Plus");
  const devbox = await new Node(t, "devbox").link(0);
  await new Node(t, "old", OLD_CAPS).link(0);
  await until(async () => {
    if (!devbox.holds.has(`openai:${OWNER}`)) return false;
    const [r] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
      select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    return Boolean(r?.data.sealedOn.some((x) => x.machineId === "devbox"));
  }, "initial spread to devbox recorded");
  await spreadSecrets({ service: one.service, team: t.id });
  // devbox now has a newer renewal rt-2 that renewSignins will bring back.
  devbox.holds.set(`openai:${OWNER}`, signinFile("rt-2", NOW + 20 * DAY));

  // renewOne reads subscription once (skip=1 pauses inside bringBack's select data from model_accounts).
  const gate = pauseAfterSelect(one, t.id, "select data from model_accounts", 1);
  try {
    const first = renewSignins({ service: one.service, team: t.id });
    await gate.paused;
    const old = { machineId: "old", fingerprint: fingerprintOf("acct-1") };
    const other = db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[old]}::jsonb)
      where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    gate.release();
    await Promise.all([first, other]);
  } finally {
    gate.restore();
  }

  const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(row!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "hosted", "old"]);
});

test("kept_signins: keep serializes with concurrent model_accounts updates", async () => {
  const { t } = await setupTeam("overlap-kept-keep");
  const rt1File = new TextEncoder().encode(signinFile("rt-1", NOW + 10 * DAY));
  const rt1 = fingerprintOf("rt-1");
  await keep(one.service, t.id, "openai", OWNER, rt1File, "ChatGPT Plus");

  const kGate = pauseAfterSelect(one, t.id, "select data from model_accounts");
  try {
    const first = keep(one.service, t.id, "openai", OWNER, rt1File, "ChatGPT Plus");
    await kGate.paused;
    const other = db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[{ machineId: "devbox", fingerprint: rt1 }]}::jsonb)
      where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    kGate.release();
    await Promise.all([first, other]);
  } finally {
    kGate.restore();
  }
  const [kRow] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(kRow!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "hosted"]);
});

test("kept_signins: renewedOnFleetd serializes with concurrent model_accounts updates", async () => {
  const { t } = await setupTeam("overlap-kept-renewed");
  const rt1File = new TextEncoder().encode(signinFile("rt-1", NOW + 10 * DAY));
  const rt2File = new TextEncoder().encode(signinFile("rt-2", NOW + 20 * DAY));
  await keep(one.service, t.id, "openai", OWNER, rt1File, "ChatGPT Plus");
  await new Node(t, "old", OLD_CAPS).link(0);
  await spreadSecrets({ service: one.service, team: t.id });

  const rGate = pauseAfterSelect(one, t.id, "select data from model_accounts");
  try {
    const first = one.service.db.transaction(t.id, async (tx) => {
      await tx`select 1 from hosted_model_signins where provider = 'openai' and person_id = ${OWNER} for update`;
      await renewedOnFleetd(tx, OWNER, rt2File);
    });
    await rGate.paused;
    const old = { machineId: "old", fingerprint: fingerprintOf("acct-1") };
    const other = db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[old]}::jsonb)
      where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    rGate.release();
    await Promise.all([first, other]);
  } finally {
    rGate.restore();
  }
  const [rRow] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(rRow!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["hosted", "old"]);
});

test("kept_signins: keepGrokRenewal serializes with concurrent model_accounts updates", async () => {
  const { t } = await setupTeam("overlap-kept-grok");
  const g1 = new TextEncoder().encode(grokFile("gr-1", "ga-1", NOW + 10 * DAY));
  const g2 = new TextEncoder().encode(grokFile("gr-2", "ga-2", NOW + 20 * DAY));
  const from = await keep(one.service, t.id, "xai", OWNER, g1, "Grok");
  await db.admin`update hosted_model_signins set renewing = ${from} where team_id = ${t.id} and provider = 'xai' and person_id = ${OWNER}`;
  const gGate = pauseAfterSelect(one, t.id, "select data from model_accounts");
  try {
    const first = keepGrokRenewal(one.service, t.id, OWNER, from, g2);
    await gGate.paused;
    const other = db.admin`update model_accounts set data = data || '{"plan":"SuperGrok"}'::jsonb
      where team_id = ${t.id} and provider = 'xai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    gGate.release();
    await Promise.all([first, other]);
  } finally {
    gGate.restore();
  }
  const [gRow] = await db.admin<{ data: { plan?: string } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'xai' and account = ${OWNER}`;
  expect(gRow!.data.plan).toBe("SuperGrok");
});

test("model_tools: model_signin post-network write serializes with concurrent model_accounts updates", async () => {
  const { t, owner } = await setupTeam("overlap-model-tools");
  const devbox = await new Node(t, "devbox").link(0);
  await spreadSecrets({ service: one.service, team: t.id });
  const rt1 = fingerprintOf("rt-1");
  await db.admin`insert into model_accounts (team_id, provider, account, data)
    values (${t.id}, 'openai', ${OWNER}, ${{ connectedAt: new Date(NOW).toISOString(), plan: "ChatGPT Plus", sealedOn: [{ machineId: "seed", fingerprint: rt1 }] }}::jsonb)`;
  devbox.onCall = (c) => {
    if (c.op === "model_signin" && !c.code) return { kind: "model_signin", loginUrl: "https://example.test/login" };
    if (c.op === "model_signin" && c.code) return { kind: "model_signin", signedIn: "ChatGPT Plus", fingerprint: rt1 };
    return undefined;
  };

  await owner.call("model_signin", { provider: "openai", machineId: "devbox" });
  const mGate = pauseAfterSelect(one, t.id, "select data from model_accounts", 1);
  try {
    const first = owner.call("model_signin", { provider: "openai", code: "http://127.0.0.1:1455/cb?code=ok" });
    await mGate.paused;
    const other = db.admin`update model_accounts set data = jsonb_set(data, '{sealedOn}', (data -> 'sealedOn') || ${[{ machineId: "linux", fingerprint: rt1 }]}::jsonb)
      where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
    await waitForOverlap(other, "model_accounts");
    mGate.release();
    await Promise.all([first, other]);
  } finally {
    mGate.restore();
  }
  const [mRow] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(mRow!.data.sealedOn.map((x) => x.machineId).sort()).toEqual(["devbox", "linux", "seed"]);
});

test("claude_tools: claude_subscription_set re-reads under lock after network relay", async () => {
  const { t, owner } = await setupTeam("overlap-claude-tools");
  const devbox = await new Node(t, "devbox").link(0);
  await owner.call("claude_subscription_set", { sealed: [devbox.seal("sk-ant-oat-1")] });
  await toMachines({ service: one.service, team: t.id });
  const relayPaused = Promise.withResolvers<void>();
  const relayRelease = Promise.withResolvers<void>();
  devbox.onCall = async (c) => {
    if (c.op === "claude_account_secret" && c.set?.sealed) {
      relayPaused.resolve();
      await relayRelease.promise;
    }
    return undefined;
  };
  clock.at = NOW + 60_000;
  const freshConnectedAt = new Date(NOW + 30_000).toISOString();
  const second = owner.call("claude_subscription_set", { sealed: [devbox.seal("sk-ant-oat-1")] });
  await relayPaused.promise;
  await db.admin`update claude_accounts set data = jsonb_set(data, '{connectedAt}', to_jsonb(${freshConnectedAt}::text))
    where team_id = ${t.id} and account = ${OWNER}`;
  relayRelease.resolve();
  await second;
  devbox.onCall = undefined;

  const [cRow] = await db.admin<{ data: { connectedAt: string } }[]>`
    select data from claude_accounts where team_id = ${t.id} and account = ${OWNER}`;
  expect(cRow!.data.connectedAt).toBe(freshConnectedAt);
});

test("chatgpt_renew: bringBack without a hosted row serializes with keep without deadlocking and keeps the new sign-in", async () => {
  const { t } = await setupTeam("overlap-bringback-keep-no-hosted");
  const devbox = await new Node(t, "devbox").link(0);
  await spreadSecrets({ service: one.service, team: t.id });
  const rtOld = signinFile("rt-old", NOW + 10 * DAY);
  const rtOldPrint = fingerprintOf("rt-old");
  const rtNewBytes = new TextEncoder().encode(signinFile("rt-new", NOW + 12 * DAY));
  const rtNewPrint = fingerprintOf("rt-new");
  devbox.holds.set(`openai:${OWNER}`, rtOld);
  // No hosted_model_signins row exists yet; model_accounts only has devbox's older copy.
  await db.admin`insert into model_accounts (team_id, provider, account, data)
    values (${t.id}, 'openai', ${OWNER}, ${{ connectedAt: new Date(NOW).toISOString(), plan: "ChatGPT Plus", sealedOn: [{ machineId: "devbox", fingerprint: rtOldPrint }] }}::jsonb)`;

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
    origWarn(...args);
  };
  // renewOne reads model_accounts once (skip=1 pauses inside bringBack after subscription(..., true)).
  const gate = pauseAfterSelect(one, t.id, "select data from model_accounts", 1);
  try {
    const renew = renewSignins({ service: one.service, team: t.id });
    await gate.paused;
    const keeping = keep(two.service, t.id, "openai", OWNER, rtNewBytes, "ChatGPT Pro");
    await waitForOverlap(keeping, "model_accounts", "counters");
    gate.release();
    await Promise.all([renew, keeping]);
  } finally {
    gate.restore();
    console.warn = origWarn;
  }

  expect(warnings.filter((w) => w.toLowerCase().includes("deadlock"))).toEqual([]);
  const [keptRow] = await db.admin<{ fingerprint: string; plan: string }[]>`
    select fingerprint, plan from hosted_model_signins where team_id = ${t.id} and provider = 'openai' and person_id = ${OWNER}`;
  expect(keptRow).toEqual({ fingerprint: fingerprint(rtNewBytes), plan: "ChatGPT Pro" });
  const [acctRow] = await db.admin<{ data: { plan?: string; sealedOn: { machineId: string; fingerprint: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(acctRow!.data.plan).toBe("ChatGPT Pro");
  expect(acctRow!.data.sealedOn.find((x) => x.machineId === RUNNER_ID)?.fingerprint).toBe(rtNewPrint);
});

test("people: removePerson serializes with connectSubscription without deadlocking", async () => {
  const { t } = await setupTeam("overlap-remove-claude");
  const MEMBER_CLAUDE = "p_membclau";
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${MEMBER_CLAUDE}, 'Bea', 'member', 1)`;
  const memberClaude = await mcpClient([two.httpPort], "overlap-remove-claude", await key(db, t.id, MEMBER_CLAUDE, { role: "operate", human: true, person: MEMBER_CLAUDE }));
  const seed = await new Node(t, "seed").link(0);
  await memberClaude.call("claude_subscription_set", { sealed: [seed.seal("sk-ant-oat-1")] });
  await Promise.all([toMachines({ service: one.service, team: t.id }), toMachines({ service: two.service, team: t.id })]);

  // Pause removePerson after claude_accounts.forgetPerson deletes the row, before announce().
  const claudeGate = pauseAfterSelect(one, t.id, "delete from claude_accounts");
  try {
    const removing = one.service.db.transaction(t.id, (tx) => removePerson(tx, MEMBER_CLAUDE, { personId: OWNER, name: "Ada" }, NOW + 1000));
    await claudeGate.paused;
    const connecting = memberClaude.call("claude_subscription_set", { sealed: [seed.seal("sk-ant-oat-2")] });
    await waitForOverlap(connecting, "claude_accounts", "counters");
    claudeGate.release();
    const [removed, connected] = await Promise.all([removing, connecting]);
    expect(removed?.person.personId).toBe(MEMBER_CLAUDE);
    expect((connected as { refused?: unknown }).refused).toBeUndefined();
  } finally {
    claudeGate.restore();
  }
});

test("people: removePerson serializes with keep (ChatGPT) without deadlocking", async () => {
  const { t } = await setupTeam("overlap-remove-openai");
  const MEMBER_OPENAI = "p_membopen";
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${MEMBER_OPENAI}, 'Cal', 'member', 2)`;
  await keep(one.service, t.id, "openai", MEMBER_OPENAI, new TextEncoder().encode(signinFile("rt-m1", NOW + 10 * DAY)), "ChatGPT Plus");

  // Pause removePerson after model_accounts.forgetPerson deletes model_accounts, before announce().
  const modelGate = pauseAfterSelect(one, t.id, "delete from model_accounts");
  try {
    const removing = one.service.db.transaction(t.id, (tx) => removePerson(tx, MEMBER_OPENAI, { personId: OWNER, name: "Ada" }, NOW + 2000));
    await modelGate.paused;
    const keeping = keep(two.service, t.id, "openai", MEMBER_OPENAI, new TextEncoder().encode(signinFile("rt-m2", NOW + 15 * DAY)), "ChatGPT Pro");
    await waitForOverlap(keeping, "hosted_model_signins", "model_accounts", "counters");
    modelGate.release();
    const [removed] = await Promise.all([removing, keeping]);
    expect(removed?.person.personId).toBe(MEMBER_OPENAI);
  } finally {
    modelGate.restore();
  }
});

test("people: removePerson serializes with GitHub disconnect without deadlocking", async () => {
  const { t } = await setupTeam("overlap-remove-github");
  const MEMBER_GH = "p_membgith";
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${MEMBER_GH}, 'Bea', 'member', 1)`;
  await db.admin`insert into github_accounts (team_id, person_id, data, sealed_access, access_expires_ms)
    values (${t.id}, ${MEMBER_GH}, ${{ login: "bea", userId: 1, connectedAt: new Date(NOW).toISOString() }}::jsonb, ${Buffer.from("x")}, ${NOW + DAY})`;
  const gate = pauseAfterSelect(one, t.id, "delete from github_accounts");
  try {
    const a = disconnect({} as never, one.service, t.id, { personId: MEMBER_GH, name: "Bea" });
    await gate.paused;
    const b = two.service.db.transaction(t.id, (tx) => removePerson(tx, MEMBER_GH, { personId: OWNER, name: "Ada" }, NOW + 1000));
    await waitForOverlap(b, "github_accounts");
    gate.release();
    const out = await Promise.allSettled([a, b]);
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
  } finally {
    gate.restore();
  }
});

test("people: removePerson with Google connection serializes with revokePersonalComputer without deadlocking", async () => {
  const { t } = await setupTeam("overlap-remove-personal-google");
  const MEMBER_PG = "p_membpgoo";
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${MEMBER_PG}, 'Cal', 'member', 1)`;
  const { computer } = await one.service.db.transaction(t.id, async (tx) => {
    await putMcpServer(tx, {
      scope: GOOGLE_SCOPE,
      name: "google",
      enabled: true,
      roles: { lead: true, writers: true, reviewers: true },
      transport: { type: "http", url: "https://workspace.google.com/" },
      provider: GOOGLE_PROVIDER,
      connectedBy: MEMBER_PG,
      oauth: { status: "connected", issuer: "https://accounts.google.com", signedInAt: new Date(NOW).toISOString(), account: "cal@example.com" },
      updatedAt: new Date(NOW).toISOString(),
    });
    return await createPersonalComputer(tx, clock, {
      personId: MEMBER_PG,
      name: "Cal Laptop",
      platform: "macos",
      pubKey: Buffer.alloc(32, 7).toString("base64"),
    });
  });

  // Pause revokePersonalComputer while it holds the personal_computers FOR UPDATE lock, before emitPersonalComputerChanged appends.
  const gate = pauseAfterSelect(one, t.id, "from personal_computers where computer_id");
  try {
    const a = one.service.db.transaction(t.id, (tx) => revokePersonalComputer(tx, clock, computer.computerId));
    await gate.paused;
    const b = two.service.db.transaction(t.id, (tx) => removePerson(tx, MEMBER_PG, { personId: OWNER, name: "Ada" }, NOW + 1000));
    await waitForOverlap(b, "personal_computers");
    gate.release();
    const out = await Promise.allSettled([a, b]);
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
  } finally {
    gate.restore();
  }
});

test("canonical lock order: concurrent keep, spreadSecrets, renewSignins (with and without hosted row), keepPlan, account_stop, and removePerson never deadlock", async () => {
  const { t } = await setupTeam("overlap-lock-order");
  const devbox = await new Node(t, "devbox").link(0);
  const linux = await new Node(t, "linux").link(1);
  await new Node(t, "old", OLD_CAPS).link(0);
  await Promise.all([spreadSecrets({ service: one.service, team: t.id }), spreadSecrets({ service: two.service, team: t.id })]);

  // First round: start without a hosted_model_signins row so bringBack (was === undefined) races with keep.
  const rt0 = signinFile("rt-0", NOW + 10 * DAY);
  const rt1 = new TextEncoder().encode(signinFile("rt-1", NOW + 11 * DAY));
  devbox.holds.set(`openai:${OWNER}`, rt0);
  await db.admin`insert into model_accounts (team_id, provider, account, data)
    values (${t.id}, 'openai', ${OWNER}, ${{ connectedAt: new Date(NOW).toISOString(), plan: "ChatGPT Plus", sealedOn: [{ machineId: "devbox", fingerprint: fingerprintOf("rt-0") }] }}::jsonb)`;
  await Promise.all([
    renewSignins({ service: one.service, team: t.id }),
    keep(two.service, t.id, "openai", OWNER, rt1, "ChatGPT Pro"),
    spreadSecrets({ service: two.service, team: t.id }),
    keepPlan(one.service, t.id, "openai", OWNER, "ChatGPT Pro"),
    two.service.db.transaction(t.id, (tx) => tested(tx, `openai:${OWNER}`, { at: new Date(NOW).toISOString(), machineId: "devbox", ok: true })),
  ]);
  const [afterFirst] = await db.admin<{ fingerprint: string }[]>`
    select fingerprint from hosted_model_signins where team_id = ${t.id} and provider = 'openai' and person_id = ${OWNER}`;
  expect(afterFirst?.fingerprint).toBe(fingerprint(rt1));

  // Follow-up rounds with a hosted row plus concurrent person removal against Claude connectSubscription & ChatGPT keep.
  const tempPerson = "p_remstress";
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${tempPerson}, 'Dan', 'member', 3)`;
  const tempClient = await mcpClient([two.httpPort], "overlap-lock-order", await key(db, t.id, tempPerson, { role: "operate", human: true, person: tempPerson }));
  await tempClient.call("claude_subscription_set", { sealed: [devbox.seal("sk-ant-stress-0")] });
  await keep(one.service, t.id, "openai", tempPerson, new TextEncoder().encode(signinFile("rt-temp-0", NOW + 10 * DAY)), "ChatGPT Plus");

  for (let i = 0; i < 8; i++) {
    const rtNext = new TextEncoder().encode(signinFile(`rt-loop-${i}`, NOW + (12 + i) * DAY));
    devbox.holds.set(`openai:${OWNER}`, signinFile(`rt-loop-${i}`, NOW + (12 + i) * DAY));
    const round: Promise<unknown>[] = [
      keep(one.service, t.id, "openai", OWNER, rtNext, "ChatGPT Plus"),
      spreadSecrets({ service: two.service, team: t.id }),
      renewSignins({ service: one.service, team: t.id }),
      keepPlan(two.service, t.id, "openai", OWNER, i % 2 === 0 ? "ChatGPT Plus" : "ChatGPT Pro"),
      two.service.db.transaction(t.id, (tx) => tested(tx, `openai:${OWNER}`, { at: new Date(NOW + i * 1000).toISOString(), machineId: "devbox", ok: true })),
    ];
    if (i === 3) {
      round.push(
        one.service.db.transaction(t.id, (tx) => removePerson(tx, tempPerson, { personId: OWNER, name: "Ada" }, NOW + 5000)),
        tempClient.call("claude_subscription_set", { sealed: [devbox.seal("sk-ant-stress-1")] }).then(
          (res) => {
            expect(JSON.stringify(res)).not.toContain("deadlock");
          },
          (err: unknown) => {
            // If removePerson committed first, the revoked key receives a plain-text 401 unauthorized response.
            expect(String(err)).toContain("unauthorized");
          },
        ),
        keep(two.service, t.id, "openai", tempPerson, new TextEncoder().encode(signinFile("rt-temp-1", NOW + 15 * DAY)), "ChatGPT Pro"),
      );
    }
    await Promise.all(round);
  }

  const [row] = await db.admin<{ data: { sealedOn: { machineId: string }[] } }[]>`
    select data from model_accounts where team_id = ${t.id} and provider = 'openai' and account = ${OWNER}`;
  expect(row!.data.sealedOn.some((x) => x.machineId === RUNNER_ID)).toBe(true);
  expect(linux.machineId).toBe("linux");
});
