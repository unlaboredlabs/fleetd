// An order's token on GitCafe and Origin (hub/host_tokens): asked of a stand-in for whoever makes the tokens, limited
// to the bot's repos of that account on that host with contents write alone, sealed to the checkout's machine as the
// order's FLEETD_GIT_TOKEN, shared by orders of the same reach, renewed with half its life left, refused to a node too
// old before any is made, taken out of each machine again, and in no log line or error.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { executors } from "../src/hub/executor/index.ts";
import { APP_MARGIN_MS, kept as githubKept } from "../src/hub/github_app/sessions.ts";
import { cloneToken, cut, deliverAtLaunch, deliverOn, hostTokens, kept, renew, sealedFor, start } from "../src/hub/host_tokens/index.ts";
import { link as linkOf } from "../src/hub/link/index.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { OrderTokens } from "../src/hub/host_tokens/order_tokens.ts";
import { marginMs, mint, scrubbed, Shared, type TokenAsk, type TokenSource } from "../src/hub/host_tokens/rules.ts";
import { cloneToken as projectCloneToken } from "../src/hub/projects/discover.ts";
import { SYSTEM_ORDER_VARS } from "../src/hub/vault/migrate.ts";
import { HOSTS } from "../src/shared/git_host.ts";
import { GIT_TOKEN_ENV } from "../src/shared/git_login.ts";
import { CAP_GIT_HOSTS, CAP_REPO_ACCESS } from "../src/shared/node_link.ts";
import { openSealed, publicKeyOf } from "../src/shared/sealed_box.ts";
import { kit } from "./work-kit.ts";

const MIN = 60_000;

/** Everything the hub printed during a test: no token is ever in it. */
let printed: string[] = [];
const real = { warn: console.warn, info: console.info, log: console.log, error: console.error };
beforeEach(() => {
  printed = [];
  for (const k of ["warn", "info", "log", "error"] as const) console[k] = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
});
afterEach(() => {
  Object.assign(console, real);
  for (const hub of hubs.splice(0)) hub.shutdown.abort();
});
const hubs: { shutdown: AbortController }[] = [];

type Lab = ReturnType<typeof lab>;

/**
 * A hub with machines whose nodes keep what they are handed (each `secret_deliver` opened with the machine's box key)
 * and a stand-in for whoever makes the tokens: each mint is a new 15-minute token of the asked host.
 */
function lab(machines: string[] = ["devbox"]) {
  const k = kit();
  hubs.push(k.hub);
  const boxes = new Map(machines.map((m) => [m, crypto.getRandomValues(new Uint8Array(32))]));
  for (const [machineId, box] of boxes) {
    const machine = { machineId, name: machineId, status: "online", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") };
    k.hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(machineId, JSON.stringify(machine));
  }
  /** What each machine's order holds now, by `machine/order`. */
  const holds = new Map<string, string>();
  const frames: Record<string, unknown>[] = [];
  const drops: Record<string, unknown>[] = [];
  const online = new Set(machines);
  const old = new Set<string>();
  /** Machines whose fleetd is from before read tokens. */
  const older = new Set<string>();
  const up = (m: string) => online.has(m) && boxes.has(m);
  const without = (m: string, cap: string) => (old.has(m) && cap === CAP_GIT_HOSTS) || (older.has(m) && cap === CAP_REPO_ACCESS);
  k.hub.area("link", () => ({
    can: (m: string, cap: string) => up(m) && !without(m, cap),
    lacks: (m: string, cap: string) => up(m) && without(m, cap),
    linkId: (m: string) => (up(m) ? 1 : undefined),
    request: async (m: string, frame: { call?: Record<string, unknown> }) => {
      if (!up(m)) throw new Error(`${m} is offline`);
      if (frame.call?.op === "order_env_drop") {
        drops.push({ machine: m, ...frame.call });
        holds.delete(`${m}/${frame.call.orderId}`);
      }
      return { id: "1", output: {} };
    },
    commands: {
      linked: up,
      deliverSecret: async (m: string, frame: Record<string, unknown>) => {
        const token = new TextDecoder().decode(openSealed(boxes.get(m)!, new Uint8Array(Buffer.from(String(frame.sealed), "base64")))!);
        frames.push({ machine: m, ...frame });
        holds.set(`${m}/${String(frame.sink).split(":")[2]}`, token);
        return { id: "1", fingerprint: `sha256:${frames.length}` };
      },
    },
  }));
  const told: string[] = [];
  k.hub.area("lead_wakes", () => ({ trigger: (_r: unknown, t: { text?: string }) => void told.push(t.text ?? "") }));
  const asks: TokenAsk[] = [];
  const minted: string[] = [];
  const source: { fails?: string; connected: boolean } = { connected: true };
  hostTokens(k.hub).source = async (ask) => {
    asks.push(ask);
    if (source.fails !== undefined) throw new Error(source.fails);
    if (!source.connected) return undefined;
    const token = `${ask.host === "gitcafe" ? "gct" : "oit"}_minted${String(minted.length + 1).padStart(8, "0")}`;
    minted.push(token);
    return { token, expiresMs: k.clock.now() + HOSTS[ask.host].tokenMs };
  };
  let orders = 0;
  /** A bot on `machineId` with `repos` (repo keys, the first its own checkout) and an open order. */
  const order = (machineId: string, projectId: string, repos: string[]) => {
    const r = { machineId, projectId };
    const have = k.hub.db.conn.query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM repos WHERE machine_id = ? AND project_id = ?").get(machineId, projectId)!.n;
    if (have === 0) {
      for (const [i, key] of repos.entries()) {
        k.hub.db.conn
          .query("INSERT INTO repos (name, checkout_machine_id, checkout_project_id, repo_key, machine_id, project_id) VALUES (?, ?, ?, ?, ?, ?)")
          .run(`repo${i}`, machineId, i === 0 ? projectId : `${projectId}-${i}`, key, machineId, projectId);
      }
      // The bot's own work is bound to its first repo, as adding it from a checkout does.
      k.hub.db.conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, ?, 'main', 0)").run(machineId, projectId, repos[0]!);
    }
    const w = `W${++orders}`;
    const data = { workstreamId: w, projectRef: r, title: "t", state: "open" };
    k.hub.db.conn.query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, 'open', ?)").run(machineId, projectId, JSON.stringify(data));
    return { r, w };
  };
  const close = (w: string) => {
    const n = Number(w.slice(1));
    k.hub.db.conn.query("UPDATE workstreams SET state = 'done', data = json_set(data, '$.state', 'done') WHERE n = ?").run(n);
  };
  return { ...k, holds, frames, drops, online, old, older, told, asks, minted, source, order, close };
}

const said = async (p: Promise<unknown>): Promise<string> => p.then(() => "", (e: unknown) => (e as Error).message);

/** No token the stand-in made, nor any of its kind, is in what was printed or said. */
function nowhere(l: Lab, ...texts: string[]): void {
  const all = [...printed, ...l.told, ...texts].join("\n");
  for (const token of l.minted) expect(all).not.toContain(token);
  expect(all).not.toMatch(/(gct|oit)_[A-Za-z0-9]{4}/);
}

test("an order on GitCafe gets that host's token alone: the bot's repos of that account, contents write, sealed as FLEETD_GIT_TOKEN", async () => {
  const l = lab();
  const { r, w } = l.order("devbox", "p1", [
    "git.cafe/acme/shop",
    "git.cafe/Acme/api",
    "git.cafe/other/secret",
    "origin.cursor.com/acme/shop",
    "github.com/acme/shop",
  ]);
  expect(await deliverAtLaunch(l.hub, r, w, undefined, r)).toBeUndefined();
  expect(l.asks).toEqual([{ host: "gitcafe", repos: ["git.cafe/acme/shop", "git.cafe/Acme/api"], scopes: ["repo:contents:write"] }]);
  expect(l.frames).toHaveLength(1);
  const frame = l.frames[0]!;
  expect([frame.machine, frame.sink, frame.envName, frame.secretKey, frame.projectId]).toEqual(["devbox", "order:devbox:W1", GIT_TOKEN_ENV, "git.token", "p1"]);
  // Only the machine's box key opens it.
  expect(String(frame.sealed)).not.toContain(l.minted[0]!);
  expect(l.holds.get("devbox/W1")).toBe(l.minted[0]!);
  // Kept as the order's variable, so it goes when the order closes, and never adopted into the vault.
  const row = l.hub.db.conn.query<{ name: string; request_id: string }, []>("SELECT name, request_id FROM order_env").all();
  expect(row).toEqual([{ name: GIT_TOKEN_ENV, request_id: "git-host" }]);
  expect(SYSTEM_ORDER_VARS[GIT_TOKEN_ENV]).toBe("git-host");
  // host_order_tokens knows when it ends, never the token; GitHub's table knows nothing of it.
  const k = kept(l.hub);
  expect(k).toEqual([{ r, order: w, checkout: r, access: "write", host: "gitcafe", expiresMs: l.clock.now() + 15 * MIN, marginMs: 7.5 * MIN, blocked: false }]);
  expect(githubKept(l.hub)).toEqual([]);
  expect(JSON.stringify(l.hub.db.conn.query("SELECT * FROM host_order_tokens").all())).not.toContain(l.minted[0]!);
  nowhere(l);
});

test("an order on Origin gets Origin's, with its own scope; one on GitHub gets none of these", async () => {
  const l = lab();
  const a = l.order("devbox", "p1", ["origin.cursor.com/acme/shop", "git.cafe/acme/shop"]);
  await deliverOn(l.hub, a.r, a.w, undefined, undefined);
  expect(l.asks).toEqual([{ host: "origin", repos: ["origin.cursor.com/acme/shop"], scopes: ["r:contents:write"] }]);
  expect(l.holds.get("devbox/W1")).toStartWith("oit_");
  const b = l.order("devbox", "p2", ["github.com/acme/shop", "git.cafe/acme/shop"]);
  expect(await deliverAtLaunch(l.hub, b.r, b.w, undefined, b.r)).toBeUndefined();
  expect(l.asks).toHaveLength(1);
  expect(l.frames).toHaveLength(1);
});

test("an agent that only reads or reviews gets a token of its own with contents read, kept, renewed and cut by itself", async () => {
  const l = lab(["devbox", "worker"]);
  const a = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  expect(await deliverAtLaunch(l.hub, a.r, a.w, undefined, a.r, "read")).toBeUndefined();
  expect(l.asks).toEqual([{ host: "gitcafe", repos: ["git.cafe/acme/shop"], scopes: ["repo:contents:read"] }]);
  // Under a name of its own in the order's place: never where the order's writer keeps its token.
  expect([l.frames[0]!.sink, l.frames[0]!.envName]).toEqual(["order:devbox:W1", "FLEETD_READ_GIT_TOKEN"]);
  expect(await deliverAtLaunch(l.hub, a.r, a.w, undefined, a.r, "write")).toBeUndefined();
  expect(l.asks[1]).toEqual({ host: "gitcafe", repos: ["git.cafe/acme/shop"], scopes: ["repo:contents:write"] });
  expect([l.frames[1]!.sink, l.frames[1]!.envName]).toEqual(["order:devbox:W1", GIT_TOKEN_ENV]);
  expect(l.minted[1]).not.toBe(l.minted[0]);
  const b = l.order("devbox", "p2", ["origin.cursor.com/acme/shop"]);
  await deliverOn(l.hub, b.r, b.w, undefined, undefined, "read");
  expect(l.asks[2]).toEqual({ host: "origin", repos: ["origin.cursor.com/acme/shop"], scopes: ["r:contents:read"] });
  expect(kept(l.hub).map((k) => [k.order, k.access])).toEqual([["W1", "write"], ["W1", "read"], ["W2", "read"]]);
  expect(l.hub.db.conn.query<{ name: string; request_id: string }, []>("SELECT name, request_id FROM order_env ORDER BY workstream_id, name").all()).toEqual([
    { name: GIT_TOKEN_ENV, request_id: "git-host" },
    { name: "FLEETD_READ_GIT_TOKEN", request_id: "git-host" },
    { name: "FLEETD_READ_GIT_TOKEN", request_id: "git-host" },
  ]);
  expect(SYSTEM_ORDER_VARS.FLEETD_READ_GIT_TOKEN).toBe("git-host");
  // Each is renewed as what it is.
  l.clock.ms += 8 * MIN;
  await renew(l.hub);
  expect(l.asks.slice(3).map((x) => x.scopes[0]).sort()).toEqual(["r:contents:read", "repo:contents:read", "repo:contents:write"]);
  expect(l.frames.slice(3).map((f) => f.envName).sort()).toEqual([GIT_TOKEN_ENV, "FLEETD_READ_GIT_TOKEN", "FLEETD_READ_GIT_TOKEN"].sort());
  // Both end while the host is away: the order's lead hears it once.
  l.source.fails = "HTTP 502 from git.cafe";
  l.clock.ms += 16 * MIN;
  await renew(l.hub);
  await renew(l.hub);
  expect(l.told.filter((t) => t.startsWith("W1:"))).toHaveLength(1);
  l.source.fails = undefined;
  // A machine whose fleetd is from before read tokens is sent none: its sessions would all read it.
  l.older.add("worker");
  const c = l.order("worker", "p3", ["git.cafe/acme/shop"]);
  expect(await said(deliverOn(l.hub, c.r, c.w, undefined, undefined, "read"))).toBe("fleetd on worker is too old to work on GitCafe repos. Update fleetd on that machine");
  expect(l.frames.every((f) => f.machine === "devbox")).toBe(true);
  // A cut takes out both.
  l.source.connected = false;
  expect(await cut(l.hub)).toEqual([]);
  expect(l.drops.map((d) => [d.orderId, d.name]).sort()).toEqual([["W1", GIT_TOKEN_ENV], ["W1", "FLEETD_READ_GIT_TOKEN"], ["W2", "FLEETD_READ_GIT_TOKEN"]].sort());
  expect(kept(l.hub)).toEqual([]);
  nowhere(l);
});

test("an empty list of repos or scopes is refused before the host is asked, as it would mean everything", async () => {
  let asked = 0;
  const source: TokenSource = async () => {
    asked++;
    return { token: "oit_never0made", expiresMs: 10 };
  };
  const ask = (over: Partial<TokenAsk>) => said(mint(source, { host: "origin", repos: ["origin.cursor.com/acme/shop"], scopes: ["r:contents:write"], ...over }, 0));
  expect(await ask({ repos: [] })).toBe("a Origin token must name its repos: one with none named would reach every repo of the account");
  expect(await ask({ repos: ["origin.cursor.com/acme/shop", " "] })).toContain("must name its repos");
  expect(await ask({ scopes: [] })).toBe("a Origin token must name its scopes: one with none named would hold every permission of the account");
  expect(await ask({ scopes: [""] })).toContain("must name its scopes");
  // A repo of another host never rides along.
  expect(await ask({ repos: ["origin.cursor.com/acme/shop", "git.cafe/acme/shop"] })).toBe("git.cafe/acme/shop is not a repo on Origin: its token is for Origin alone");
  expect(await ask({ repos: ["acme/shop"] })).toContain("is not a repo on Origin");
  expect(await new Shared().get(source, { host: "gitcafe", repos: [], scopes: ["repo:contents:write"] }, () => 0, 0).then(() => "", (e: Error) => e.message)).toContain("must name its repos");
  expect(asked).toBe(0);
  // What comes back is checked too, in words that hold no token.
  const good: TokenAsk = { host: "gitcafe", repos: ["git.cafe/acme/shop"], scopes: ["repo:contents:write"] };
  expect(await said(mint(async () => ({ token: "oit_another0hosts1token", expiresMs: 10 }), good, 0))).toBe("GitCafe gave something that isn't one of its installation tokens");
  expect(await said(mint(async () => ({ token: "gct_an0ended1token", expiresMs: 10 }), good, 10))).toBe("GitCafe gave a token that has already ended");
  expect(await said(mint(async () => Promise.reject(new Error("HTTP 500 for gct_leaked0in1an2error and oit_another0leak")), good, 0))).toBe("HTTP 500 for gct_… and oit_…");
  expect(await mint(async () => undefined, good, 0)).toBeUndefined();
});

test("a node without git_hosts is refused before any token is made or sent: Update fleetd on that machine", async () => {
  const l = lab();
  l.old.add("devbox");
  const { r, w } = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  const refusal = "fleetd on devbox is too old to work on GitCafe repos. Update fleetd on that machine";
  expect(await said(deliverAtLaunch(l.hub, r, w, undefined, r))).toBe(refusal);
  expect(await said(deliverOn(l.hub, r, w, undefined, undefined))).toBe(refusal);
  expect(await said(sealedFor(l.hub, "devbox", r, "git.cafe/acme/shop"))).toBe(refusal);
  expect(await said(cloneToken(l.hub, "devbox", "https://git.cafe/acme/shop"))).toBe(refusal);
  // A person adding the repo there reads the same, rather than a clone that fails on a login.
  expect(await said(projectCloneToken(l.hub, "devbox", "https://git.cafe/acme/shop"))).toBe(refusal);
  expect(l.asks).toEqual([]);
  expect(l.frames).toEqual([]);
  expect(kept(l.hub)).toEqual([]);
  // Updated, it is handed one.
  l.old.delete("devbox");
  await deliverOn(l.hub, r, w, undefined, undefined);
  expect(l.holds.get("devbox/W1")).toBe(l.minted[0]!);
});

test("the margin is today's or half the token's life, whichever is less: GitHub's stays 30 minutes", () => {
  expect(APP_MARGIN_MS).toBe(30 * MIN);
  expect(marginMs("github", 30 * MIN)).toBe(30 * MIN);
  expect(marginMs("gitcafe", 30 * MIN)).toBe(7.5 * MIN);
  expect(marginMs("origin", 30 * MIN)).toBe(7.5 * MIN);
  expect(marginMs("origin", 2 * MIN)).toBe(2 * MIN);
  expect(marginMs("github", 2 * 60 * MIN)).toBe(30 * MIN);
});

test("orders of the same reach share one token, and each is renewed with half its life left, on every machine", async () => {
  const l = lab(["devbox", "worker"]);
  const repos = ["git.cafe/acme/shop", "git.cafe/acme/api"];
  const a = l.order("devbox", "p1", repos);
  const b = l.order("devbox", "p1", repos);
  // The same repos from another bot, on another machine: the same reach.
  const c = l.order("worker", "p2", [...repos].reverse());
  // Another reach: its own token.
  const d = l.order("devbox", "p3", ["git.cafe/acme/shop"]);
  await Promise.all([a, b, c].map((o) => deliverAtLaunch(l.hub, o.r, o.w, undefined, o.r)));
  expect(l.minted).toHaveLength(1);
  expect([l.holds.get("devbox/W1"), l.holds.get("devbox/W2"), l.holds.get("worker/W3")]).toEqual([l.minted[0]!, l.minted[0]!, l.minted[0]!]);
  await deliverAtLaunch(l.hub, d.r, d.w, undefined, d.r);
  expect(l.minted).toHaveLength(2);
  expect(l.holds.get("devbox/W4")).toBe(l.minted[1]!);
  // With more than half its life left nothing moves.
  l.clock.ms += 7 * MIN;
  await renew(l.hub);
  expect(l.minted).toHaveLength(2);
  expect(l.frames).toHaveLength(4);
  // An order launched now reads the one in hand.
  const e = l.order("devbox", "p1", repos);
  await deliverAtLaunch(l.hub, e.r, e.w, undefined, e.r);
  expect(l.minted).toHaveLength(2);
  // Past half: one new token per reach, at every running agent's next command.
  l.clock.ms += MIN;
  await renew(l.hub);
  expect(l.minted).toHaveLength(4);
  const renewed = [l.holds.get("devbox/W1"), l.holds.get("devbox/W2"), l.holds.get("worker/W3"), l.holds.get("devbox/W5")];
  expect(new Set(renewed).size).toBe(1);
  expect(l.minted.slice(2)).toContain(renewed[0]!);
  expect(l.minted.slice(2)).toContain(l.holds.get("devbox/W4")!);
  expect(kept(l.hub).every((k) => k.expiresMs === l.clock.now() + 15 * MIN && !k.blocked)).toBe(true);
  // A closed order's record goes; its variable goes with the order's others (projects/order_env.ts).
  l.close(a.w);
  await renew(l.hub);
  expect(kept(l.hub).map((k) => k.order)).toEqual(["W2", "W3", "W4", "W5"]);
  // An hour of one busy reach is far under GitCafe's 120 mints.
  const before = l.minted.length;
  for (let i = 0; i < 60; i++) {
    l.clock.ms += MIN;
    await renew(l.hub);
  }
  expect(l.minted.length - before).toBeLessThanOrEqual(2 * 9);
  nowhere(l);
});

test("a host that gives no token at launch doesn't stop the task; one that ended unrenewed stays, and the lead hears once", async () => {
  const l = lab();
  const { r, w } = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  l.source.fails = "HTTP 502 from git.cafe (gct_leaked0in1the2error)";
  const pending = await deliverAtLaunch(l.hub, r, w, undefined, r);
  expect(pending).toStartWith("GitCafe gave fleetd no token for this order when you started");
  expect(l.frames).toEqual([]);
  expect(kept(l.hub).map((k) => k.blocked)).toEqual([true]);
  // Outside a launch it says why, in words that hold no token.
  expect(await said(deliverOn(l.hub, r, w, undefined, undefined))).toBe("GitCafe gave the workspace no token for acme/shop: HTTP 502 from git.cafe (gct_…)");
  // The next check hands it.
  l.source.fails = undefined;
  await renew(l.hub);
  expect(l.holds.get("devbox/W1")).toBe(l.minted[0]!);
  expect(kept(l.hub).map((k) => k.blocked)).toEqual([false]);
  expect(l.told).toEqual([]);
  // It ends while the host is away: the agents keep the ended token (the host refuses it; no other login is tried).
  l.source.fails = "HTTP 502 from git.cafe";
  l.clock.ms += 8 * MIN;
  await renew(l.hub);
  expect(l.told).toEqual([]);
  l.clock.ms += 8 * MIN;
  await renew(l.hub);
  await renew(l.hub);
  expect(l.told).toHaveLength(1);
  expect(l.told[0]).toStartWith("W1: its agents' GitCafe token ended and the workspace couldn't renew it (GitCafe gave the workspace no token for acme/shop: HTTP 502 from git.cafe)");
  expect(l.holds.get("devbox/W1")).toBe(l.minted[0]!);
  expect(l.frames).toHaveLength(1);
  l.source.fails = undefined;
  await renew(l.hub);
  expect(l.holds.get("devbox/W1")).toBe(l.minted[1]!);
  expect(printed.join("\n")).toContain("the order's token not renewed");
  nowhere(l);
});

test("cutting access takes the token out of each machine again; an offline one's goes when it is back", async () => {
  const l = lab(["devbox", "worker"]);
  const a = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  const b = l.order("worker", "p2", ["git.cafe/acme/shop"]);
  const c = l.order("devbox", "p3", ["origin.cursor.com/acme/shop"]);
  for (const o of [a, b, c]) await deliverOn(l.hub, o.r, o.w, undefined, undefined);
  expect([...l.holds.keys()].sort()).toEqual(["devbox/W1", "devbox/W3", "worker/W2"]);
  // GitCafe is disconnected: its source answers no more, and what was handed is cut.
  l.source.connected = false;
  l.online.delete("worker");
  const left = await cut(l.hub, "gitcafe");
  expect(left.map((k) => `${k.checkout.machineId}/${k.order}`)).toEqual(["worker/W2"]);
  expect(l.drops).toEqual([{ machine: "devbox", op: "order_env_drop", projectId: "p1", orderId: "W1", name: GIT_TOKEN_ENV, fingerprint: "sha256:1" }]);
  // Origin's is untouched.
  expect([...l.holds.keys()].sort()).toEqual(["devbox/W3", "worker/W2"]);
  expect(kept(l.hub).map((k) => [k.order, k.host])).toEqual([["W2", "gitcafe"], ["W3", "origin"]]);
  expect(l.hub.db.conn.query<{ workstream_id: string }, []>("SELECT workstream_id FROM order_env ORDER BY workstream_id").all().map((x) => x.workstream_id)).toEqual(["W2", "W3"]);
  // The machine comes back: the check at its link takes it out, and hands nothing in its place.
  l.online.add("worker");
  const frames = l.frames.length;
  const prior: string[] = [];
  executors(l.hub).sinks.beforeSubscribe = async (m) => void prior.push(m);
  start(l.hub);
  await executors(l.hub).sinks.beforeSubscribe!("worker");
  expect(prior).toEqual(["worker"]);
  expect([...l.holds.keys()]).toEqual(["devbox/W3"]);
  expect(kept(l.hub).map((k) => k.order)).toEqual(["W3"]);
  expect(l.frames).toHaveLength(frames);
  // Everything: with no host named.
  expect(await cut(l.hub)).toEqual([]);
  expect(l.holds.size).toBe(0);
  expect(kept(l.hub)).toEqual([]);
  expect(l.hub.db.conn.query("SELECT 1 FROM order_env").all()).toEqual([]);
  nowhere(l);
});

test("with nothing connected no token is handed and nothing is refused: git goes on as the machine's own login", async () => {
  const l = lab();
  l.old.add("devbox");
  const { r, w } = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  // The repos' account isn't connected.
  l.old.delete("devbox");
  l.source.connected = false;
  expect(await deliverAtLaunch(l.hub, r, w, undefined, r)).toBeUndefined();
  expect(await sealedFor(l.hub, "devbox", r, "git.cafe/acme/shop")).toBeUndefined();
  expect(await cloneToken(l.hub, "devbox", "https://git.cafe/acme/shop")).toBeUndefined();
  // No host is connected at all: not even an old node is refused.
  l.old.add("devbox");
  hostTokens(l.hub).source = undefined;
  expect(await deliverAtLaunch(l.hub, r, w, undefined, r)).toBeUndefined();
  expect(await cloneToken(l.hub, "devbox", "https://git.cafe/acme/shop")).toBeUndefined();
  expect(l.frames).toEqual([]);
  expect(kept(l.hub)).toEqual([]);
});

test("a clone's token reaches its one repo, and the node's own git gets the bot's, each sealed to its machine", async () => {
  const l = lab(["devbox", "worker"]);
  const { r } = l.order("devbox", "p1", ["git.cafe/acme/shop", "git.cafe/acme/api"]);
  const sealed = await projectCloneToken(l.hub, "worker", "https://git.cafe/acme/shop");
  expect(l.asks).toEqual([{ host: "gitcafe", repos: ["git.cafe/acme/shop"], scopes: ["repo:contents:read"] }]);
  expect(sealed).toBeDefined();
  expect(sealed).not.toContain(l.minted[0]!);
  // Only at the host's own HTTPS address.
  for (const url of ["http://git.cafe/acme/shop", "https://git.cafe.example.com/acme/shop", "git@git.cafe:acme/shop.git"]) {
    expect(await cloneToken(l.hub, "worker", url)).toBeUndefined();
  }
  expect(await sealedFor(l.hub, "devbox", r, "git.cafe/acme/api")).toBeDefined();
  expect(l.asks[1]).toEqual({ host: "gitcafe", repos: ["git.cafe/acme/api", "git.cafe/acme/shop"], scopes: ["repo:contents:write"] });
  // Never for a repo that isn't the bot's, or one on GitHub.
  expect(await sealedFor(l.hub, "devbox", r, "git.cafe/acme/elsewhere")).toBeUndefined();
  expect(await sealedFor(l.hub, "devbox", r, "acme/shop")).toBeUndefined();
  expect(l.asks).toHaveLength(2);
  nowhere(l, sealed!);
});

test("the merge train's git on a machine gets the bot's token for the repo's host, sealed to it, and none for GitHub", async () => {
  const l = lab();
  const { r } = l.order("devbox", "p1", ["git.cafe/acme/shop"]);
  const runs: Record<string, unknown>[] = [];
  const calls: Record<string, unknown>[] = [];
  Object.assign(linkOf(l.hub).commands, { run: async (_m: string, input: Record<string, unknown>) => (runs.push(input), { exitCode: 0, outputTail: "" }) });
  executors(l.hub).call = (async (_m: string, _kind: string, call: Record<string, unknown>) => (calls.push(call), { kind: "commit_diff", diff: "d" })) as never;
  const host = new HubHost(l.hub);
  const login = { projectRef: r, repo: "git.cafe/acme/shop" };
  await host.nodeRun(r, "/w", ["git", "fetch"], 5, login);
  expect(await host.commitDiff(r, login, "a".repeat(40))).toBe("d");
  await host.nodeRun(r, "/w", ["git", "fetch"], 5, { projectRef: r, repo: "acme/shop" });
  await host.nodeRun(r, "/w", ["sh", "-c", "true"], 5);
  expect(l.asks[0]).toEqual({ host: "gitcafe", repos: ["git.cafe/acme/shop"], scopes: ["repo:contents:write"] });
  expect(typeof runs[0]!.token).toBe("string");
  expect(typeof calls[0]!.token).toBe("string");
  expect("token" in runs[1]! || "token" in runs[2]!).toBe(false);
  nowhere(l, JSON.stringify(runs), JSON.stringify(calls));
  // A host that gives no token now: nothing runs, and the PR waits with why.
  l.source.fails = "GitCafe is down";
  hostTokens(l.hub).shared.clear();
  expect(await said(host.nodeRun(r, "/w", ["git", "push"], 5, login))).toContain("GitCafe is down");
  expect(runs).toHaveLength(3);
});

test("the records every host's tokens share: apart by access and table, and a trouble is logged once until it changes", () => {
  const { hub } = lab();
  const warned = new Map<string, string>();
  const github = new OrderTokens<{ person?: string }>({
    tables: { write: "github_order_tokens", read: "github_order_read_tokens" },
    column: "person_id",
    toRow: (k) => k.person ?? null,
    fromRow: (person) => (person === null ? {} : { person }),
    name: "github",
    why: scrubbed,
    warned: () => warned,
  });
  const r = { machineId: "devbox", projectId: "p1" };
  const write = { r, order: "W1", checkout: r, access: "write" as const, repoId: "R1", person: "ada", expiresMs: 10, marginMs: 5, blocked: false };
  const { repoId: _, person: __, ...read } = { ...write, access: "read" as const, blocked: true };
  const elsewhere = { ...write, order: "W2", checkout: { machineId: "laptop", projectId: "p1" } };
  for (const k of [read, write, elsewhere]) github.keep(hub, k);
  expect(github.kept(hub)).toEqual([write, read, elsewhere]);
  expect(github.kept(hub, "devbox")).toEqual([write, read]);
  expect(github.kept(hub, "laptop", "W1")).toEqual([]);
  expect(kept(hub)).toEqual([]);
  github.keep(hub, { ...write, expiresMs: 20 });
  expect(github.keptAt(hub, write)).toEqual({ ...write, expiresMs: 20 });

  const lines = () => printed.splice(0);
  github.warnOnce(hub, write, "not renewed", "gct_minted00000001 refused");
  github.warnOnce(hub, write, "not renewed", "gct_minted00000001 refused");
  github.warnOnce(hub, read, "not renewed", "offline");
  expect(lines()).toEqual(["github: not renewed: gct_… refused (order W1)", "github: not renewed: offline (order W1)"]);
  github.warnOnce(hub, write, "not renewed", undefined);
  github.warnOnce(hub, write, "not renewed", "offline");
  expect(lines()).toEqual(["github: not renewed: offline (order W1)"]);
  // Forgetting one leaves the order's other token and what was logged of it.
  github.forget(hub, write);
  expect(github.kept(hub)).toEqual([read, elsewhere]);
  github.warnOnce(hub, read, "not renewed", "offline");
  expect(lines()).toEqual([]);
  github.warnOnce(hub, write, "not renewed", "offline");
  expect(lines()).toHaveLength(1);
});
