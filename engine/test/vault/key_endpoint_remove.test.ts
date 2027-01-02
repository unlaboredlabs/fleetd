// A secret goes to machines one delivery at a time (src/vault/passes.ts `alone`): what was saved last is what every
// machine holds once the saves and deliveries are done, and what was removed stays removed, whatever was under way.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import {
  CAP_CLAUDE_ACCOUNTS,
  CAP_CLAUDE_RESEAL,
  CAP_GEMINI_KEY,
  CAP_ONEPASSWORD,
  CAP_OPENAI_KEY,
  CAP_SECRET_RESEAL,
  CAP_XAI_KEY,
} from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { toMachines } from "../../src/vault/claude_runner.ts";
import { alone } from "../../src/vault/passes.ts";
import { spreadSecrets } from "../../src/vault/secret_spread.ts";
import { key, mcpClient, refreshInstances, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const OWNER = "p_owneraaa";
const ADMIN = "p_adminbbb";
const CAPS = [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_RESEAL, CAP_GEMINI_KEY, CAP_ONEPASSWORD, CAP_OPENAI_KEY, CAP_SECRET_RESEAL, CAP_XAI_KEY];

const codeFor = (t: TestTeam, machineId: string) =>
  one.service.db.transaction(t.id, async (tx) => (await (createEnrollToken as (...a: unknown[]) => Promise<{ token: string }>)(tx, clock, machineId, false)).token);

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

type KeyCall = {
  op: string;
  account?: { kind: string; personId?: string };
  set?: { sealed?: string; endpoint?: string };
  /** A 1Password token's box comes bare. */
  sealed?: string;
  personId?: string;
  to?: string;
};

class Node {
  readonly holds = new Map<string, { value: string; endpoint?: string }>();
  afterReply?: (call: KeyCall) => Promise<void> | void;
  onDeliver?: (call: KeyCall, value: string) => Promise<void> | void;
  /** Once it sealed what it holds to another, before its answer leaves. */
  onReseal?: () => Promise<void> | void;
  /** Once it kept what it was sent, before its answer leaves. */
  afterKept?: (value: string, endpoint?: string) => Promise<unknown> | void;
  /** As a real one, it takes up what it is sent of a secret in the order it came, over a new link too. */
  private readonly turns = new Map<string, Promise<void>>();
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId: string,
  ) {}

  get boxKey(): string {
    return Buffer.from(publicKeyOf(this.secret)).toString("base64");
  }

  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities: CAPS, enrollToken: await codeFor(this.t, this.machineId) });
    nodes.push(this.node);
    const send = this.node.ws.send.bind(this.node.ws);
    this.node.ws.send = (data: string | ArrayBufferLike | ArrayBufferView) =>
      send(typeof data === "string" && data.startsWith('{"t":"hello"') ? JSON.stringify({ ...JSON.parse(data), boxPubKey: this.boxKey }) : (data as never));
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") void this.call(JSON.parse(e.data) as Frame & { id: string; call: KeyCall });
    });
    await until(async () => (await this.t.link(this.machineId))?.connection_id && (await this.t.machine(this.machineId))?.boxPubKey === this.boxKey, `${this.machineId} linked`);
    return this;
  }

  async unlink(): Promise<void> {
    this.node.close();
    await until(async () => !(await this.t.link(this.machineId))?.connection_id, `${this.machineId} unlinked`);
  }

  /** Keeps the next delivery of `value` under way until it is released: later ones wait behind it. */
  hold(value: string): { arrived: Promise<void>; release: () => void } {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.onDeliver = async (_call, sent) => {
      if (sent !== value) return;
      this.onDeliver = undefined;
      arrived.resolve();
      await release.promise;
    };
    return { arrived: arrived.promise, release: release.resolve };
  }

  seal(value: string) {
    return { machineId: this.machineId, sealed: Buffer.from(sealBox(publicKeyOf(this.secret), new Uint8Array(Buffer.from(value)))).toString("base64") };
  }

  private async call(f: { t: string; id: string; call: KeyCall }): Promise<void> {
    if (f.t !== "session_call") return;
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const err = (message: string) => this.node.send({ t: "session_reply", id: f.id, result: { err: { message } } } as never);
    const c = f.call.op === "onepassword_token" && f.call.sealed !== undefined ? { ...f.call, set: { sealed: f.call.sealed } } : f.call;
    const resealMap: Record<string, string> = {
      openai_key_reseal: "openai",
      xai_key_reseal: "xai",
      gemini_key_reseal: "gemini",
      onepassword_token_reseal: `op ${c.personId}`,
      claude_account_reseal: c.account?.kind === "hub" ? "hub" : String(c.account?.personId),
    };
    const resealKey = resealMap[c.op];
    if (resealKey !== undefined) {
      const held = this.holds.get(resealKey);
      if (!held || !c.to) return ok({ kind: "secret_resealed" });
      const sealed = Buffer.from(sealBox(new Uint8Array(Buffer.from(c.to, "base64")), new Uint8Array(Buffer.from(held.value)))).toString("base64");
      await this.onReseal?.();
      return ok({ kind: c.op === "claude_account_reseal" ? "claude_account_resealed" : "secret_resealed", sealed });
    }
    const map: Record<string, [string, string]> = {
      openai_key: ["openai", "openai_key_saved"],
      xai_key: ["xai", "xai_key_saved"],
      gemini_key: ["gemini", "gemini_key_saved"],
      onepassword_token: [`op ${c.personId}`, "onepassword_token_saved"],
      claude_account_secret: [c.account?.kind === "hub" ? "hub" : String(c.account?.personId), "claude_account_saved"],
    };
    const entry = map[c.op];
    if (!entry) return err(`unexpected ${c.op}`);
    const [k, kind] = entry;
    const before = this.turns.get(k);
    const turn = Promise.withResolvers<void>();
    this.turns.set(k, turn.promise);
    await before;
    let value: string | undefined;
    try {
      if (!c.set) {
        this.holds.delete(k);
        return ok({ kind });
      }
      value = this.holds.get(k)?.value;
      if (c.set.sealed !== undefined) {
        const opened = openSealed(this.secret, new Uint8Array(Buffer.from(c.set.sealed, "base64")));
        if (!opened) return err("bad box");
        value = Buffer.from(opened).toString("utf8");
      }
      if (value === undefined) return ok({ kind });
      if (c.set.sealed !== undefined) await this.onDeliver?.(c, value);
      this.holds.set(k, { value, ...(c.set.endpoint !== undefined ? { endpoint: c.set.endpoint } : {}) });
    } finally {
      turn.resolve();
    }
    await this.afterKept?.(value, c.set.endpoint);
    const hook = this.afterReply;
    if (hook && c.set.sealed === undefined) await hook(c);
    ok({ kind, fingerprint: fingerprintOf(value) });
  }
}

async function setupTeam(name: string) {
  await refreshInstances(db);
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values
    (${t.id}, ${OWNER}, 'Ada', 'owner', 0),
    (${t.id}, ${ADMIN}, 'Ben', 'admin', 1)`;
  const owner = await mcpClient([one.httpPort], name, await key(db, t.id, OWNER, { role: "admin", human: true, person: OWNER }));
  const admin = await mcpClient([two.httpPort], name, await key(db, t.id, ADMIN, { role: "admin", human: true, person: ADMIN }));
  const devbox = await new Node(t, "devbox").link(0);
  return { t, owner, admin, devbox };
}

/** Waits for every delivery under way, on both instances, and for the pass one that came too late asks for. */
async function delivered(t: TestTeam): Promise<void> {
  for (let round = 0; round < 2; round++) {
    await Promise.all([one, two].flatMap(({ service }) => [toMachines, spreadSecrets].map((pass) => pass({ service, team: t.id }))));
  }
}

/** Gives `work` the time to get through, where nothing makes it wait. */
const through = (work: Promise<unknown>) => Promise.race([work, Bun.sleep(100)]);

for (const spec of [
  { name: "OpenAI", account: "openai", setTool: "openai_key_set", removeTool: "openai_key_remove", initial: "sk-openai-1", replacement: "sk-openai-2" },
  { name: "xAI", account: "xai", setTool: "xai_key_set", removeTool: "xai_key_remove", initial: "xai-key-1", replacement: "xai-key-2" },
  { name: "Gemini", account: "gemini", setTool: "gemini_key_set", removeTool: "gemini_key_remove", initial: "AIza-key-1", replacement: "AIza-key-2" },
  { name: "Claude hub API", account: "hub", setTool: "claude_hub_api_set", removeTool: "claude_hub_api_remove", initial: "sk-ant-hub-1", replacement: "sk-ant-hub-2" },
] as const) {
  test(`${spec.name}: endpoint-only save does not resurrect a key removed before the write commits`, async () => {
    const { t, owner, admin, devbox } = await setupTeam(`endpoint-remove-${spec.account}`);
    await owner.call(spec.setTool, { sealed: [devbox.seal(spec.initial)] });
    expect(devbox.holds.get(spec.account)?.value).toBe(spec.initial);

    // Admin 1 saves only the endpoint; devbox updates its key, then before Admin 1's write tx runs,
    // Admin 2 removes the key: after the save, not in the middle of it.
    const applied = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    devbox.afterReply = async () => {
      applied.resolve();
      await proceed.promise;
    };
    const saving = owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: "https://proxy.example/v1" });
    await applied.promise;
    const removing = admin.call<{ refused?: unknown }>(spec.removeTool);
    await through(removing);
    devbox.afterReply = undefined;
    proceed.resolve();

    expect((await saving).refused).toBeUndefined();
    expect((await removing).refused).toBeUndefined();
    await delivered(t);
    const rows = await db.admin`select account, data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
    expect(rows).toEqual([]);
    expect(devbox.holds.has(spec.account)).toBe(false);
  });

  test(`${spec.name}: endpoint-only save does not overwrite a replacement key saved concurrently`, async () => {
    const { t, owner, admin, devbox } = await setupTeam(`endpoint-replace-${spec.account}`);
    await owner.call(spec.setTool, { sealed: [devbox.seal(spec.initial)] });

    const applied = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    devbox.afterReply = async () => {
      applied.resolve();
      await proceed.promise;
    };
    const saving = owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: "https://stale.example/v1" });
    await applied.promise;
    const replacing = admin.call<{ refused?: unknown }>(spec.setTool, { sealed: [devbox.seal(spec.replacement)], endpoint: "https://fresh.example/v1" });
    await through(replacing);
    devbox.afterReply = undefined;
    proceed.resolve();

    expect((await saving).refused).toBeUndefined();
    expect((await replacing).refused).toBeUndefined();
    await delivered(t);
    const [row] = await db.admin<{ data: { endpoint?: string; sealedOn: { machineId: string; fingerprint: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
    expect(row!.data.endpoint).toBe("https://fresh.example/v1");
    expect(row!.data.sealedOn).toEqual([{ machineId: "devbox", fingerprint: fingerprintOf(spec.replacement) }]);
    expect(devbox.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: "https://fresh.example/v1" });
  });

  test(`${spec.name}: a replacement during a two-machine endpoint-only save is what both machines hold`, async () => {
    const { t, owner, admin, devbox } = await setupTeam(`endpoint-two-machine-${spec.account}`);
    const second = await new Node(t, "second").link(0);
    const oldEndpoint = "https://stale.example/v1";
    const nextEndpoint = "https://fresh.example/v1";
    await owner.call(spec.setTool, { sealed: [devbox.seal(spec.initial), second.seal(spec.initial)] });
    await delivered(t);

    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    devbox.afterReply = async () => {
      arrived.resolve();
      await release.promise;
    };
    const saving = owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: oldEndpoint });
    await arrived.promise;
    const replacing = admin.call<{ refused?: unknown }>(spec.setTool, { sealed: [devbox.seal(spec.replacement), second.seal(spec.replacement)], endpoint: nextEndpoint });
    await through(replacing);
    devbox.afterReply = undefined;
    release.resolve();

    expect((await saving).refused).toBeUndefined();
    expect((await replacing).refused).toBeUndefined();
    await delivered(t);
    const [row] = await db.admin<{ data: { endpoint?: string; sealedOn: { machineId: string; fingerprint: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
    expect(row!.data.endpoint).toBe(nextEndpoint);
    expect(new Set(row!.data.sealedOn.map((s) => s.fingerprint))).toEqual(new Set([fingerprintOf(spec.replacement)]));
    expect(devbox.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
    expect(second.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
  });

  test(`${spec.name}: newly linked machine does not keep a stale endpoint when an endpoint save commits mid-delivery`, async () => {
    const { t, owner, devbox } = await setupTeam(`endpoint-spread-${spec.account}`);
    const oldEndpoint = "https://old.example/v1";
    const nextEndpoint = "https://next.example/v1";
    await owner.call(spec.setTool, { sealed: [devbox.seal(spec.initial)], endpoint: oldEndpoint });
    await delivered(t);

    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const second = new Node(t, "second");
    second.onDeliver = async (call) => {
      if (call.set?.endpoint === oldEndpoint) {
        arrived.resolve();
        await release.promise;
      }
    };
    await second.link(0);
    await arrived.promise;

    const saving = owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: nextEndpoint });
    await through(saving);
    second.onDeliver = undefined;
    release.resolve();
    expect((await saving).refused).toBeUndefined();
    await delivered(t);

    const [row] = await db.admin<{ data: { endpoint?: string; sealedOn: { machineId: string; fingerprint: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
    expect(row!.data.endpoint).toBe(nextEndpoint);
    expect(row!.data.sealedOn.map((s) => s.machineId).sort()).toEqual(["devbox", "second"]);
    expect(devbox.holds.get(spec.account)?.endpoint).toBe(nextEndpoint);
    expect(second.holds.get(spec.account)?.endpoint).toBe(nextEndpoint);
  });

  test(`${spec.name}: key replacement mid-delivery does not wedge later endpoint-only saves`, async () => {
    const { t, owner, admin, devbox } = await setupTeam(`endpoint-replace-spread-${spec.account}`);
    const endpoint = "https://same.example/v1";
    const nextEndpoint = "https://next.example/v1";
    await owner.call(spec.setTool, { sealed: [devbox.seal(spec.initial)], endpoint });
    await delivered(t);

    // `second` links and receives the initial key; before its reply lands, another admin replaces
    // the key (keeping the same endpoint) sealed to both machines.
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const second = new Node(t, "second");
    second.onDeliver = async (call, value) => {
      if (call.set?.sealed !== undefined && value === spec.initial) {
        arrived.resolve();
        await release.promise;
      }
    };
    await second.link(0);
    await arrived.promise;

    const replacing = admin.call<{ refused?: unknown }>(spec.setTool, {
      sealed: [devbox.seal(spec.replacement), second.seal(spec.replacement)],
      endpoint,
    });
    await through(replacing);
    second.onDeliver = undefined;
    release.resolve();
    expect((await replacing).refused).toBeUndefined();
    await delivered(t);

    expect(second.holds.get(spec.account)?.value).toBe(spec.replacement);
    const saved = await owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: nextEndpoint });
    expect(saved.refused).toBeUndefined();
    expect(devbox.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
    expect(second.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
  });
}

const ENDPOINTS = ["https://one.example/v1", "https://two.example/v1", "https://three.example/v1"] as const;
const SECRETS = [
  { name: "OpenAI", account: "openai", tool: "openai_key", pass: spreadSecrets, address: true },
  { name: "xAI", account: "xai", tool: "xai_key", pass: spreadSecrets, address: true },
  { name: "Gemini", account: "gemini", tool: "gemini_key", pass: spreadSecrets, address: true },
  { name: "Claude hub API", account: "hub", tool: "claude_hub_api", pass: toMachines, address: true },
  { name: "Claude subscription", account: OWNER, tool: "claude_subscription", pass: toMachines, address: false },
  { name: "1Password token", account: `op ${OWNER}`, tool: "onepassword", pass: spreadSecrets, address: false },
] as const;

for (const spec of SECRETS) {
  const value = (n: number) => (spec.tool === "onepassword" ? `ops_value_${n}` : `sk-value-${n}`);
  /** What a machine holds once it has the `n`th save. */
  const holds = (n: number) => ({ value: value(n), ...(spec.address ? { endpoint: ENDPOINTS[n - 1]! } : {}) });
  const start = async (name: string) => {
    const { t, owner, devbox } = await setupTeam(`${name}-${spec.tool.replaceAll("_", "-")}`);
    const second = await new Node(t, "second").link(0);
    const call = async (tool: string, input?: Record<string, unknown>) => expect((await owner.call<{ refused?: unknown }>(tool, input)).refused).toBeUndefined();
    const save = (n: number, on: Node[]) => call(`${spec.tool}_set`, { sealed: on.map((m) => m.seal(value(n))), ...(spec.address ? { endpoint: ENDPOINTS[n - 1] } : {}) });
    const address = (n: number) => call(`${spec.tool}_set`, { endpoint: ENDPOINTS[n - 1] });
    const remove = () => call(`${spec.tool}_remove`);
    /** A pass that brings `second` what the row says, as when it links. */
    const older = (at = two) => spec.pass({ service: at.service, team: t.id }, "second");
    return { t, owner, devbox, second, save, address, remove, older, held: (m: Node) => m.holds.get(spec.account) };
  };

  for (const [at, lands] of [["the same", "after"], ["another", "after"], ["another", "during"]] as const) {
    test(`${spec.name}: an old one a pass on ${at} instance sends while a new one is being saved doesn't stay, landed ${lands} the save`, async () => {
      const { t, devbox, second, save, older, held } = await start(`mid-${at.split(" ")[0]}-${lands}`);
      await save(1, [devbox, second]);
      await delivered(t);
      // `second`, soon the only one with the new one, has it, the row not yet.
      let pass: Promise<void> | undefined;
      let late: ReturnType<Node["hold"]> | undefined;
      second.afterKept = async (sent) => {
        if (sent !== value(2)) return;
        second.afterKept = undefined;
        if (lands === "after") late = second.hold(value(1));
        pass = older(at === "another" ? two : one);
        await through(late?.arrived ?? pass);
      };
      await save(2, [second]);
      expect(pass).toBeDefined();
      late?.release();
      await pass;
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
    });
  }

  test(`${spec.name}: an old one under way when a new one is saved doesn't stay, its machine linked again meanwhile`, async () => {
    const { t, devbox, second, save, older, held } = await start("under-way");
    await save(1, [devbox, second]);
    await delivered(t);
    const late = second.hold(value(1));
    const pass = older();
    await late.arrived;
    await second.unlink();
    await second.link(0);
    const saving = save(2, [second, devbox]);
    await through(saving);
    late.release();
    await saving;
    await pass;
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
  });

  test(`${spec.name}: an old one under way when it was removed doesn't stay, nor after a new one is saved`, async () => {
    const { t, devbox, second, save, remove, older, held } = await start("remove-save");
    await save(1, [devbox, second]);
    await delivered(t);
    const late = second.hold(value(1));
    const pass = older();
    await late.arrived;
    const removing = remove();
    await through(removing);
    late.release();
    await removing;
    await pass;
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([undefined, undefined]);
    await save(2, [devbox, second]);
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
  });

  test(`${spec.name}: a machine that links on a fresh home during a save holds what was saved`, async () => {
    const { t, devbox, second, save, held } = await start("fresh-home");
    await save(1, [devbox, second]);
    await delivered(t);
    // `devbox` has the second save, the row not yet, when it starts on a fresh home. Only its link asks for a pass.
    second.afterKept = async (sent) => {
      if (sent !== value(2)) return;
      second.afterKept = undefined;
      await devbox.unlink();
      devbox.holds.clear();
      await devbox.link(0);
      await Bun.sleep(100);
    };
    await save(2, [devbox, second]);
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
  });

  test(`${spec.name}: of two saves at once, every machine holds the one in the row`, async () => {
    const { t, devbox, second, save, held } = await start("two-saves");
    await save(1, [devbox, second]);
    await delivered(t);
    // The second save starts while the first has reached `devbox` alone.
    let other: Promise<void> | undefined;
    devbox.afterKept = async (sent) => {
      if (sent !== value(2)) return;
      devbox.afterKept = undefined;
      await through((other = save(3, [devbox, second])));
    };
    await save(2, [devbox, second]);
    expect(other).toBeDefined();
    await other;
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(3), holds(3)]);
  });

  for (const next of ["another save", "its removal", ...(spec.address ? ["a new address"] : [])]) {
    test(`${spec.name}: the first save isn't sent again over ${next}`, async () => {
      const { t, devbox, second, save, address, remove, held } = await start(`first-${next.split(" ").at(-1)}`);
      const then = () => (next === "another save" ? save(2, [devbox, second]) : next === "its removal" ? remove() : address(2));
      let sent = 0;
      let during: Promise<void> | undefined;
      devbox.afterKept = async (v) => {
        if (v === value(1) && ++sent === 2) await through((during = then()));
      };
      await save(1, [devbox, second]);
      await (during ?? then());
      await delivered(t);
      const now = next === "another save" ? holds(2) : next === "its removal" ? undefined : { value: value(1), endpoint: ENDPOINTS[1] };
      expect([held(devbox), held(second)]).toEqual([now, now]);
    });
  }

  if (spec.pass === spreadSecrets) {
    test(`${spec.name}: an old one still being sealed isn't sent over the only new one`, async () => {
      const { t, devbox, second, save, older, held } = await start("sole-seal");
      await save(1, [devbox, second]);
      await delivered(t);
      const asked = Promise.withResolvers<void>();
      const sealed = Promise.withResolvers<void>();
      devbox.onReseal = async () => {
        asked.resolve();
        await sealed.promise;
      };
      const pass = older();
      await asked.promise;
      const saving = save(2, [second]);
      await through(saving);
      devbox.onReseal = undefined;
      sealed.resolve();
      await saving;
      await pass;
      await delivered(t);
      expect(held(second)).toEqual(holds(2));
    });

    test(`${spec.name}: one sealed during a save isn't sent once the value before it is saved again`, async () => {
      const { t, devbox, second, save, older, held } = await start("save-revert");
      await save(1, [devbox, second]);
      await delivered(t);
      // `devbox` has the second save, the row not yet, as a pass for `second` begins. The first value is saved again
      // before the pass sends what it had sealed.
      let pass: Promise<void> | undefined;
      const sealed = Promise.withResolvers<void>();
      devbox.onReseal = () => sealed.promise;
      devbox.afterKept = async () => {
        devbox.afterKept = undefined;
        await through((pass = older()));
      };
      await save(2, [devbox, second]);
      expect(pass).toBeDefined();
      const again = save(1, [devbox, second]);
      await through(again);
      devbox.onReseal = undefined;
      sealed.resolve();
      await again;
      await pass;
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([holds(1), holds(1)]);
    });

    test(`${spec.name}: one sealed from a save not in the row yet doesn't stay`, async () => {
      const { t, devbox, second, save, older, held } = await start("unread");
      await save(1, [devbox, second]);
      await delivered(t);
      // `devbox` has the second save, the row not yet: a pass has it seal that, with the first one's address.
      let pass: Promise<void> | undefined;
      devbox.afterKept = async () => {
        devbox.afterKept = undefined;
        await through((pass = older()));
      };
      await save(2, [devbox]);
      expect(pass).toBeDefined();
      await pass;
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
    });
  }

  if (spec.account === OWNER) {
    test(`${spec.name}: the service's older copy isn't sent over the only new one`, async () => {
      const { t, owner, second, save, older, held } = await start("sole-copy");
      await owner.call("claude_hub_api_set", { sealed: [second.seal("sk-hub")] });
      await save(1, [second]);
      await delivered(t);
      // The pass read the first save, and sends the workspace's key before it.
      const sent = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      second.afterKept = async (kept) => {
        if (kept !== "sk-hub") return;
        second.afterKept = undefined;
        sent.resolve();
        await answer.promise;
      };
      const pass = older();
      await sent.promise;
      const reseal = Promise.withResolvers<void>();
      second.onReseal = () => reseal.promise;
      await save(2, [second]);
      answer.resolve();
      await pass;
      reseal.resolve();
      await delivered(t);
      expect(held(second)).toEqual(holds(2));
    });
  }

  if (spec.address) {
    test(`${spec.name}: the only machine left holding it doesn't stay on the old address`, async () => {
      const { t, devbox, second, save, address, older, held } = await start("sole-address");
      await save(1, [devbox, second]);
      await delivered(t);
      // A pass sends the old address behind the new one, and the other machine goes away.
      const late = second.hold(value(1));
      let pass: Promise<void> | undefined;
      second.afterKept = async (_value, endpoint) => {
        if (endpoint !== ENDPOINTS[1]) return;
        second.afterKept = undefined;
        pass = older();
        await through(late.arrived);
        await devbox.unlink();
      };
      await address(2);
      expect(pass).toBeDefined();
      late.release();
      await pass;
      await delivered(t);
      const now = { value: value(1), endpoint: ENDPOINTS[1] };
      expect(held(second)).toEqual(now);
      await devbox.link(0);
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([now, now]);
    });

    test(`${spec.name}: an address saved over an older delivery isn't sent again over a newer key and address`, async () => {
      const { t, devbox, second, save, address, older, held } = await start("readdress");
      await save(1, [devbox, second]);
      await delivered(t);
      const kept = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      let pass: Promise<void> | undefined;
      second.afterKept = async (_value, endpoint) => {
        if (endpoint === ENDPOINTS[0]) {
          kept.resolve();
          await answer.promise;
        } else if (endpoint === ENDPOINTS[2]) {
          // The older delivery is answered while the row still says the second address.
          answer.resolve();
          await through(pass!);
        }
      };
      pass = older();
      await kept.promise;
      await devbox.unlink();
      const saving = address(2);
      await through(saving);
      // It waits for the older delivery, which then is answered first.
      if (held(second)?.endpoint !== ENDPOINTS[1]) answer.resolve();
      await saving;
      await save(3, [second]);
      await pass;
      await delivered(t);
      expect(held(second)).toEqual(holds(3));
      await devbox.link(0);
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([holds(3), holds(3)]);
    });

    test(`${spec.name}: an address isn't saved alone over another key than the row's`, async () => {
      const { t, owner, devbox, save, held } = await start("stray");
      await save(1, [devbox]);
      await delivered(t);
      // What a save that ended between the machine and the row leaves.
      devbox.holds.set(spec.account, holds(2));
      const saved = await owner.call<{ refused?: { message: string } }>(`${spec.tool}_set`, { endpoint: ENDPOINTS[2] });
      expect(saved.refused?.message).toContain("than the one saved");
      await save(3, [devbox]);
      expect(held(devbox)).toEqual(holds(3));
    });
  }
}

test("only one at a time sends a secret: a save doesn't wait for ever, and one that died holds nothing up", async () => {
  const { t } = await setupTeam("one-at-a-time");
  const at = { service: one.service, team: t.id };
  const began = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const first = alone(at, "openai", async () => {
    began.resolve();
    await end.promise;
  });
  await began.promise;
  let ran = false;
  const late = await alone({ service: two.service, team: t.id }, "openai", async () => void (ran = true), 200).catch((e: Error) => e);
  expect(String(late)).toContain("It is being sent to a computer right now, so nothing was changed.");
  expect(ran).toBe(false);
  // Another secret has its own turn.
  expect(await alone(at, "xai", async () => "sent", 200)).toBe("sent");
  end.resolve();
  await first;
  expect(await alone(at, "openai", async () => "sent", 200)).toBe("sent");
  // An instance that is gone, and one whose turn ran out.
  for (const [holder, left] of [[`${crypto.randomUUID()}:x`, "1 hour"], [`${two.service.instance.id}:x`, "-1 second"]] as const) {
    await db.admin`insert into leases (team_id, name, holder, expires_at) values (${t.id}, 'vault.send:openai', ${holder}, now() + ${left}::interval)`;
    expect(await alone(at, "openai", async () => "sent", 200)).toBe("sent");
  }
});
