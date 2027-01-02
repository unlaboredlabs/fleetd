// Saving only a key's endpoint must not resurrect a key that another admin removed (or overwrite a
// replacement key) between the node relay and the database write. And no delivery of what a secret was before a save
// stays on a machine once the save and every delivery are done.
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
import { spreadSecrets } from "../../src/vault/secret_spread.ts";
import { key, mcpClient, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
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
  afterKept?: (value: string, endpoint?: string) => Promise<void> | void;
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

  /** Keeps the next delivery of `value` under way until it is released: others pass it. */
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
    if (!c.set) {
      this.holds.delete(k);
      return ok({ kind });
    }
    let value = this.holds.get(k)?.value;
    if (c.set.sealed !== undefined) {
      const opened = openSealed(this.secret, new Uint8Array(Buffer.from(c.set.sealed, "base64")));
      if (!opened) return err("bad box");
      value = Buffer.from(opened).toString("utf8");
    }
    if (value === undefined) return ok({ kind });
    const deliverHook = this.onDeliver;
    if (deliverHook && c.set.sealed !== undefined) await deliverHook(c, value);
    this.holds.set(k, { value, ...(c.set.endpoint !== undefined ? { endpoint: c.set.endpoint } : {}) });
    await this.afterKept?.(value, c.set.endpoint);
    const hook = this.afterReply;
    if (hook && c.set.sealed === undefined) await hook(c);
    ok({ kind, fingerprint: fingerprintOf(value) });
  }
}

async function setupTeam(name: string) {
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
    // Admin 2 removes the key (row deleted + devbox forgets it).
    const applied = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    devbox.afterReply = async () => {
      applied.resolve();
      await proceed.promise;
    };
    const saving = owner.call<{ refused?: { code: string; message: string } }>(spec.setTool, { endpoint: "https://proxy.example/v1" });
    await applied.promise;
    await admin.call(spec.removeTool);
    expect(devbox.holds.has(spec.account)).toBe(false);
    devbox.afterReply = undefined;
    proceed.resolve();

    const result = await saving;
    expect(result.refused?.code).toBe("invalid");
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
    const saving = owner.call<{ refused?: { code: string; message: string } }>(spec.setTool, { endpoint: "https://stale.example/v1" });
    await applied.promise;
    await admin.call(spec.setTool, { sealed: [devbox.seal(spec.replacement)], endpoint: "https://fresh.example/v1" });
    devbox.afterReply = undefined;
    proceed.resolve();

    const result = await saving;
    expect(result.refused?.code).toBe("invalid");
    const [row] = await db.admin<{ data: { endpoint?: string; sealedOn: { machineId: string; fingerprint: string }[] } }[]>`
      select data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
    expect(row!.data.endpoint).toBe("https://fresh.example/v1");
    expect(row!.data.sealedOn).toEqual([{ machineId: "devbox", fingerprint: fingerprintOf(spec.replacement) }]);
  });

  test(`${spec.name}: two-machine endpoint-only save during replacement is refused and reconciles clobbered machine`, async () => {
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
    const saving = owner.call<{ refused?: { code: string; message: string } }>(spec.setTool, { endpoint: oldEndpoint });
    await arrived.promise;
    await admin.call(spec.setTool, { sealed: [devbox.seal(spec.replacement), second.seal(spec.replacement)], endpoint: nextEndpoint });
    devbox.afterReply = undefined;
    release.resolve();

    const result = await saving;
    expect(result.refused?.code).toBe("invalid");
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

    const saved = await owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: nextEndpoint });
    expect(saved.refused).toBeUndefined();
    second.onDeliver = undefined;
    release.resolve();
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

    const replaced = await admin.call<{ refused?: unknown }>(spec.setTool, {
      sealed: [devbox.seal(spec.replacement), second.seal(spec.replacement)],
      endpoint,
    });
    expect(replaced.refused).toBeUndefined();
    second.onDeliver = undefined;
    release.resolve();
    // The other admin's save started a pass on the other instance: it may be bringing `second` the key with the address
    // of now, which would land after the save below.
    await delivered(t);

    expect(second.holds.get(spec.account)?.value).toBe(spec.replacement);
    const saved = await owner.call<{ refused?: unknown }>(spec.setTool, { endpoint: nextEndpoint });
    expect(saved.refused).toBeUndefined();
    expect(devbox.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
    expect(second.holds.get(spec.account)).toEqual({ value: spec.replacement, endpoint: nextEndpoint });
  });

  for (const replaced of [false, true]) {
    test(`${spec.name}: a delivery recorded while ${replaced ? "a new key and address are" : "a new address is"} being saved doesn't stay`, async () => {
      const { t, owner, devbox } = await setupTeam(`endpoint-mid-save-${replaced}-${spec.account}`);
      const second = await new Node(t, "second").link(0);
      const sealed = (value: string) => [devbox.seal(value), second.seal(value)];
      const nextEndpoint = "https://next.example/v1";
      await owner.call(spec.setTool, { sealed: sealed(spec.initial), endpoint: "https://old.example/v1" });
      await delivered(t);

      // `second` has the new address, the row not yet: a pass for its link on the other instance brings what the row says.
      second.afterKept = async (_value, endpoint) => {
        if (endpoint !== nextEndpoint) return;
        second.afterKept = undefined;
        await (spec.account === "hub" ? toMachines : spreadSecrets)({ service: two.service, team: t.id }, "second");
        expect(second.holds.get(spec.account)?.endpoint).toBe("https://old.example/v1");
      };
      const saved = await owner.call<{ refused?: unknown }>(spec.setTool, { ...(replaced ? { sealed: sealed(spec.replacement) } : {}), endpoint: nextEndpoint });
      expect(saved.refused).toBeUndefined();
      expect(second.afterKept).toBeUndefined();
      await delivered(t);

      const holds = { value: replaced ? spec.replacement : spec.initial, endpoint: nextEndpoint };
      expect(devbox.holds.get(spec.account)).toEqual(holds);
      expect(second.holds.get(spec.account)).toEqual(holds);
      const [row] = await db.admin<{ data: { sealedOn: unknown } }[]>`select data from claude_accounts where team_id = ${t.id} and account = ${spec.account}`;
      expect(row!.data.sealedOn).toEqual(["devbox", "second"].map((machineId) => ({ machineId, fingerprint: fingerprintOf(holds.value) })));
    });
  }
}

for (const spec of [
  { name: "Claude subscription", account: OWNER, setTool: "claude_subscription_set", pass: toMachines, initial: "sk-ant-oat-1", replacement: "sk-ant-oat-2" },
  { name: "1Password token", account: `op ${OWNER}`, setTool: "onepassword_set", pass: spreadSecrets, initial: "ops_token_1", replacement: "ops_token_2" },
] as const) {
  const start = async (name: string) => {
    const { t, owner, devbox } = await setupTeam(`${name}-${spec.setTool.replaceAll("_", "-")}`);
    const second = await new Node(t, "second").link(0);
    // Another computer, whose new value comes last: it has the old one to seal while `second` has the new one.
    const third = await new Node(t, "third").link(0);
    const save = (value: string) => owner.call<{ refused?: unknown }>(spec.setTool, { sealed: [second, devbox, third].map((m) => m.seal(value)) });
    expect((await save(spec.initial)).refused).toBeUndefined();
    await delivered(t);
    const everywhere = () => [devbox, second, third].map((m) => m.holds.get(spec.account)?.value);
    expect(everywhere()).toEqual([spec.initial, spec.initial, spec.initial]);
    return { t, second, save, everywhere };
  };

  test(`${spec.name}: an old one recorded while a new one is being saved doesn't stay`, async () => {
    const { t, second, save, everywhere } = await start("mid-save");
    second.afterKept = async (value) => {
      if (value !== spec.replacement) return;
      second.afterKept = undefined;
      await spec.pass({ service: two.service, team: t.id }, "second");
      expect(second.holds.get(spec.account)?.value).toBe(spec.initial);
    };
    expect((await save(spec.replacement)).refused).toBeUndefined();
    expect(second.afterKept).toBeUndefined();
    await delivered(t);
    expect(everywhere()).toEqual([spec.replacement, spec.replacement, spec.replacement]);
  });

  test(`${spec.name}: an old one that lands after a new one was saved doesn't stay`, async () => {
    const { t, second, save, everywhere } = await start("after-save");
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    second.onDeliver = async () => {
      second.onDeliver = undefined;
      arrived.resolve();
      await release.promise;
    };
    const older = spec.pass({ service: two.service, team: t.id }, "second");
    await arrived.promise;
    expect((await save(spec.replacement)).refused).toBeUndefined();
    release.resolve();
    await older;
    await delivered(t);
    expect(everywhere()).toEqual([spec.replacement, spec.replacement, spec.replacement]);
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
    const save = async (n: number, on: Node[]) => {
      const saved = await owner.call<{ refused?: unknown }>(`${spec.tool}_set`, { sealed: on.map((m) => m.seal(value(n))), ...(spec.address ? { endpoint: ENDPOINTS[n - 1] } : {}) });
      expect(saved.refused).toBeUndefined();
    };
    const older = () => spec.pass({ service: two.service, team: t.id }, "second");
    return { t, owner, devbox, second, save, older, held: (m: Node) => m.holds.get(spec.account) };
  };

  test(`${spec.name}: an old one under way when it was removed doesn't stay after a new one is saved`, async () => {
    const { t, owner, devbox, second, save, older, held } = await start("remove-save");
    await save(1, [devbox, second]);
    await delivered(t);
    const late = second.hold(value(1));
    const pass = older();
    await late.arrived;
    await owner.call(`${spec.tool}_remove`);
    second.afterKept = async (sent) => {
      if (sent !== value(2)) return;
      second.afterKept = undefined;
      late.release();
      await pass;
      expect(held(second)).toEqual(holds(1));
    };
    await save(2, [devbox, second]);
    expect(second.afterKept).toBeUndefined();
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
  });

  test(`${spec.name}: an old one recorded between two saves and a third doesn't stay`, async () => {
    const { t, devbox, second, save, older, held } = await start("third-save");
    await save(1, [devbox, second]);
    await delivered(t);
    const late = second.hold(value(1));
    const pass = older();
    await late.arrived;
    // The service's copy of a Claude account stays the first save's meanwhile.
    const reseal = Promise.withResolvers<void>();
    devbox.onReseal = second.onReseal = () => reseal.promise;
    await save(2, [devbox]);
    second.afterKept = async (sent) => {
      if (sent !== value(3)) return;
      second.afterKept = undefined;
      late.release();
      await pass;
      expect(held(second)).toEqual(holds(1));
    };
    await save(3, [devbox, second]);
    expect(second.afterKept).toBeUndefined();
    reseal.resolve();
    await delivered(t);
    expect([held(devbox), held(second)]).toEqual([holds(3), holds(3)]);
  });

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
      await save(2, [second]);
      devbox.onReseal = undefined;
      sealed.resolve();
      await pass;
      await delivered(t);
      expect(held(second)).toEqual(holds(2));
    });

    for (const during of [false, true]) {
      test(`${spec.name}: one sealed from a save not read yet doesn't stay when it lands ${during ? "during" : "after"} the next save`, async () => {
        const { t, devbox, second, save, older, held } = await start(`other-${during}`);
        await save(1, [devbox, second]);
        await delivered(t);
        // `devbox` has the second save, the row not yet: a pass has it seal that, with the first one's address.
        const late = second.hold(value(2));
        let pass: Promise<void> | undefined;
        devbox.afterKept = async () => {
          devbox.afterKept = undefined;
          pass = older();
          await late.arrived;
        };
        await save(2, [devbox, second]);
        const land = async () => {
          late.release();
          await pass;
        };
        if (during) {
          second.afterKept = async (sent) => {
            if (sent !== value(3)) return;
            second.afterKept = undefined;
            await land();
          };
        }
        await save(3, [devbox, second]);
        expect(second.afterKept).toBeUndefined();
        if (!during) await land();
        await delivered(t);
        expect([held(devbox), held(second)]).toEqual([holds(3), holds(3)]);
      });
    }
  }

  if (spec.account === OWNER) {
    test(`${spec.name}: the service's older copy isn't sent over the only new one`, async () => {
      const { t, owner, second, save, older, held } = await start("sole-copy");
      await owner.call("claude_hub_api_set", { sealed: [second.seal("sk-hub")] });
      await save(1, [second]);
      await delivered(t);
      // The pass read the first save, and sends the workspace's key before it.
      const late = second.hold("sk-hub");
      const pass = older();
      await late.arrived;
      const reseal = Promise.withResolvers<void>();
      second.onReseal = () => reseal.promise;
      await save(2, [second]);
      late.release();
      await pass;
      reseal.resolve();
      await delivered(t);
      expect(held(second)).toEqual(holds(2));
    });
    test(`${spec.name}: an old one that lands while the machine with the new one is away doesn't stay`, async () => {
      const { t, devbox, second, save, older, held } = await start("away");
      await save(1, [devbox, second]);
      await delivered(t);
      const late = second.hold(value(1));
      const pass = older();
      await late.arrived;
      const reseal = Promise.withResolvers<void>();
      devbox.onReseal = second.onReseal = () => reseal.promise;
      await save(2, [devbox, second]);
      await devbox.unlink();
      late.release();
      await pass;
      reseal.resolve();
      await delivered(t);
      devbox.onReseal = undefined;
      await devbox.link(0);
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([holds(2), holds(2)]);
    });
  }

  if (spec.address) {
    test(`${spec.name}: the only machine left holding it doesn't stay on the old address`, async () => {
      const { t, owner, devbox, second, save, older, held } = await start("sole-address");
      await save(1, [devbox, second]);
      await delivered(t);
      const late = second.hold(value(1));
      const pass = older();
      await late.arrived;
      await devbox.unlink();
      expect((await owner.call<{ refused?: unknown }>(`${spec.tool}_set`, { endpoint: ENDPOINTS[1] })).refused).toBeUndefined();
      late.release();
      await pass;
      await delivered(t);
      const now = { value: value(1), endpoint: ENDPOINTS[1] };
      expect(held(second)).toEqual(now);
      await devbox.link(0);
      await delivered(t);
      expect([held(devbox), held(second)]).toEqual([now, now]);
    });
  }
}
