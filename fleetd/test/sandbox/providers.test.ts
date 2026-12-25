// The hosted sandbox client (boat.dev) against a stand-in server (stand_ins.ts): the one interface's behaviour
// (idempotent create and destroy, the leak sweep's list, lifetime, a detached start whose secrets stay out of the
// command, the port stream, reading a file, building a template), its own auth header and settings, and refusals in
// plain words. A provider added later runs the same tests (the loop below).
import { afterEach, describe, expect, test } from "bun:test";
import { boatStandIn, KEY, type StandIn } from "./stand_ins.ts";
import { provider, ProviderError, type Provider, type ProviderId } from "../../src/sandbox/providers/index.ts";
import { INBOUND_AGAIN_MS } from "../../src/sandbox/providers/boat.ts";
import { envFile } from "../../src/sandbox/providers/shell.ts";

const running: StandIn[] = [];
afterEach(() => {
  for (const s of running.splice(0)) s.stop();
});

function make(id: ProviderId, key = KEY): { s: StandIn; p: Provider } {
  const s = boatStandIn();
  running.push(s);
  const api = `${s.url}/api/v1`;
  const p = provider(id, { key }, { urls: { api, sandbox: (box, port) => `${s.url}/box/${box}/${port}` }, pollMs: 5 });
  return { s, p };
}

const create = (p: Provider, key = "sess-1", labels: Record<string, string> = { session: "s1" }) =>
  p.create({ template: "fleetd-abc", key, labels, lifetimeMs: 2 * 3600_000 });

for (const id of ["boat"] as const) {
  describe(id, () => {
    test("a build awaits beforeSave once on the checked box before saving it", async () => {
      const { s: server, p: client } = make(id);
      server.files.set("/inventory", new Uint8Array([42]));
      const inspected: string[] = [];
      await client.build("FROM ubuntu:24.04", {
        name: "checked",
        check: "test -f /inventory",
        beforeSave: async (box) => {
          inspected.push(box);
          expect(server.boxes.get(box).commands.at(-1).command).toContain("test -f /inventory");
          expect(server.calls.at(-1)?.path).toMatch(/\/commands\/\d+$/);
          expect(await client.read(box, "/inventory", 10)).toEqual(new Uint8Array([42]));
          expect(server.saved?.size).toBe(0);
        },
      });
      const save = server.calls.find(call => call.method === "POST" && call.path.endsWith("/saved-snapshots"));
      expect(inspected).toEqual([save?.body.sandboxId]);
      expect(server.boxes.size).toBe(0);
    });

    test("a rejected beforeSave fails the build and removes the box without saving", async () => {
      const { s: server, p: client } = make(id);
      await expect(client.build("FROM ubuntu:24.04", {
        name: "rejected",
        beforeSave: async () => { throw new Error("inventory unavailable"); },
      })).rejects.toThrow("inventory unavailable");
      expect(server.saved?.size).toBe(0);
      expect(server.boxes.size).toBe(0);
    });

    function holdFirstSave() {
      const { s: server, p: second } = make(id);
      const saving = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = provider(id, { key: KEY }, {
        urls: { api: `${server.url}/api/v1` }, pollMs: 5,
        fetch: (async (url, init) => {
          const response = await fetch(url, init);
          if (init?.method === "POST" && String(url).endsWith("/saved-snapshots")) {
            saving.resolve();
            await release.promise;
          }
          return response;
        }) as typeof fetch,
      });
      return { server, first, second, saving, release };
    }

    test("a concurrent build with beforeSave cannot publish another box's save as its own", async () => {
      const { server, first, second, saving, release } = holdFirstSave();
      const measured: string[] = [];
      const published: string[] = [];
      const build = async (client: Provider) => {
        let inventory = "";
        await client.build("FROM ubuntu:24.04", {
          name: "devbox",
          beforeSave: async (box) => { measured.push(box); inventory = box; },
        });
        published.push(inventory);
      };
      const winner = build(first);
      await saving.promise;
      try {
        await expect(build(second)).rejects.toMatchObject({ code: "save_in_progress" });
      } finally {
        release.resolve();
        await winner;
      }
      expect(new Set(measured).size).toBe(2);
      expect(published).toEqual([measured[0]!]);
      expect(server.saved?.get("devbox")?.asked).toBe(2);
      expect(server.boxes.size).toBe(0);
    });

    test("a build with beforeSave rejects a ready snapshot replaced before settlement", async () => {
      const { server, first, second, saving, release } = holdFirstSave();
      const measured: string[] = [];
      const build = (client: Provider) => client.build("FROM ubuntu:24.04", {
        name: "devbox",
        beforeSave: async (box) => { measured.push(box); },
      });
      const original = build(first);
      await saving.promise;
      try {
        await second.settled!("devbox");
        expect(await build(second)).toBe("devbox");
      } finally {
        release.resolve();
        await expect(original).rejects.toThrow("inspected box");
      }
      expect(new Set(measured).size).toBe(2);
      expect(server.saved?.get("devbox")?.sourceSandboxId).toBe(measured[1]);
      expect(server.boxes.size).toBe(0);
    });

    test("without beforeSave a build waits for an existing save of the same name", async () => {
      const { s: server, p: client } = make(id);
      const existing = { asked: 0, at: new Date().toISOString() };
      server.saved!.set("devbox", existing);
      expect(await client.build("FROM ubuntu:24.04", { name: "devbox" })).toBe("devbox");
      expect(existing.asked).toBe(2);
      expect(server.boxes.size).toBe(0);
    });

    test("without beforeSave a build still saves and removes the box", async () => {
      const { s: server, p: client } = make(id);
      expect(await client.build("FROM ubuntu:24.04", { name: "plain" })).toBe("plain");
      expect(server.saved?.has("plain")).toBe(true);
      expect(server.boxes.size).toBe(0);
    });

    test("delete acknowledgment and confirmed absence are distinct, and refusal confirms neither", async () => {
      const { s: server, p: client } = make(id);
      const box = await create(client);
      const confirmations: string[] = [];
      const options = { confirmed: (state: string) => confirmations.push(state) };
      await client.destroy(box.id, options);
      await client.destroy(box.id, options);
      server.fail({ path: /DELETE \/api\/v1\/sandboxes/, status: 403, body: { message: "refused" } });
      await expect(client.destroy(box.id, options)).rejects.toThrow();
      expect(confirmations).toEqual(["delete_acknowledged", "absent"]);
    });

    test("a cancelled port lookup never opens the guest socket even when the lookup answers", async () => {
      const release = new AbortController();
      let dials = 0;
      const client = provider(id, { key: KEY }, {
        fetch: (async (_url, init) => {
          expect(init?.method).toBe("POST");
          release.abort();
          return Response.json({ url: "https://guest.invalid" });
        }) as typeof fetch,
        WebSocket: class {
          constructor() {
            dials++;
            throw new Error("unexpected guest connection");
          }
        } as unknown as typeof WebSocket,
      });
      await expect(client.connect("box", 7787, "fixture", { signal: release.signal })).rejects.toThrow();
      expect(release.signal.aborted).toBe(true);
      expect(dials).toBe(0);
    });

    test("the leak sweep's list is fleetd's own boxes only, every page", async () => {
      const { s, p } = make(id);
      const ids = [];
      for (const k of ["k-1", "k-2", "k-3"]) ids.push((await create(p, k)).id);
      // Someone else's box in the same account.
      s.boxes.set("other", { id: "other", sandboxID: "other", name: "other", labels: { team: "x" }, metadata: { team: "x" }, state: "running" });
      const listed = await p.list();
      expect(listed.map((b) => b.id).sort()).toEqual(ids.sort());
      expect(listed.every((b) => b.labels.fleetd === "1")).toBe(true);
    });

    test("every call carries the key in the provider's header, and a wrong key is refused in plain words", async () => {
      const { s, p } = make(id);
      await create(p);
      const api = s.calls.filter((c) => !c.path.startsWith("/box/") && !c.path.startsWith("/toolbox/"));
      for (const c of api) expect(c.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      const wrong = make(id, "wrong-key-987654321").p;
      const e = await wrong.list().catch((e) => e);
      expect(e).toBeInstanceOf(ProviderError);
      expect(e.reason).toBe("invalid_key");
      expect(e.message).not.toContain("wrong-key-987654321");
    });

    test("a detached start: the environment reaches the command, never the command's text", async () => {
      const { s, p } = make(id);
      const b = await create(p);
      await p.start(b.id, { argv: ["fleetd", "sandbox-guest", "--listen", "ws"], env: { FLEETD_BOX_SECRET: "s3cret value'x", GH_TOKEN: "ghs_abc" }, cwd: "/home/user/repo" });
      const box = s.boxes.get(b.id);
      const command = box.commands.at(-1).command;
      expect(command).not.toContain("ghs_abc");
      expect(command).not.toContain("s3cret");
      expect(command).toContain("sandbox-guest");
      expect(box.commands.at(-1).detached).toBe(true);
      // The environment went to a file the command reads and removes.
      const at = /\/tmp\/\.fleetd-env-[0-9a-f-]+/.exec(command)![0];
      expect(command).toContain(`. '\\''${at}'\\'' && rm -f '\\''${at}'\\''`);
      expect(new TextDecoder().decode(s.files.get(at))).toBe(envFile({ FLEETD_BOX_SECRET: "s3cret value'x", GH_TOKEN: "ghs_abc" }));
    });

  });
}

describe("the supplier-only inbound setting", () => {
  /** boat's refusal as its API words one: the code at the top and in `error`. */
  const refusal = (status: number, code: string, more: Record<string, unknown> = {}) => ({ status, body: { ok: false, type: "sandbox.error", status, code, message: `refused: ${code}`, error: { code, message: `refused: ${code}`, status }, ...more } });
  const creates = (s: StandIn) => s.calls.filter((c) => c.method === "POST" && c.path.endsWith("/sandboxes")).map((c) => c.body.network?.inbound ?? "open");
  const logged = async (run: () => Promise<void>): Promise<string[]> => {
    const lines: string[] = [];
    const kept = { warn: console.warn, info: console.info };
    console.warn = console.info = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await run();
    } finally {
      Object.assign(console, kept);
    }
    return lines.filter((l) => l.includes("supplier-only inbound setting"));
  };

  test("a box is made with it", async () => {
    const { s, p } = make("boat");
    const box = await create(p);
    expect(creates(s)).toEqual(["boat-only"]);
    expect(s.boxes.get(box.id).req.network).toEqual({ inbound: "boat-only" });
  });

  for (const [status, code, more] of [
    [403, "plan_required", { perk: "networkControls", requiredPlanDollars: 500 }],
    [403, "api_key_action_forbidden", {}],
    [403, "network_policy_managed", {}],
    [409, "network_policy_unsupported", {}],
  ] as const) {
    test(`a ${code} refusal of it still makes the box, open, and is said once`, async () => {
      const { s, p } = make("boat");
      s.refuseNetwork = refusal(status, code, more);
      const lines = await logged(async () => {
        const first = await create(p, "sess-1");
        expect(s.boxes.get(first.id).req.network).toBeUndefined();
        // The next ones aren't asked with it again for now, and say nothing more.
        await create(p, "sess-2");
        await create(p, "sess-3");
      });
      expect(creates(s)).toEqual(["boat-only", "open", "open", "open"]);
      expect(s.boxes.size).toBe(3);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(code);
      expect(lines[0]).not.toContain(KEY);
    });
  }

  test("a plan's refusal worded as boat's docs give it (`error` the code, `message` in prose) still makes the box, open", async () => {
    const { s, p } = make("boat");
    // docs.boat.dev/limits.md, "Plan features", read 2026-12-25: no `code`, and the message doesn't name the code.
    const message = "Your plan does not include network controls. It comes with the $500/month plan and higher: run `boat billing plan 500` or open Billing in the dashboard.";
    s.refuseNetwork = { status: 403, body: { error: "plan_required", perk: "networkControls", message, requiredPlanDollars: 500, billingUrl: "https://example.test/billing" } };
    const lines = await logged(async () => {
      const box = await create(p, "sess-1");
      expect(s.boxes.get(box.id).req.network).toBeUndefined();
    });
    expect(creates(s)).toEqual(["boat-only", "open"]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("plan_required");
    // A size's refusal in the same wording is the create's own, with its code read.
    const { s: other, p: sized } = make("boat");
    other.refuseNetwork = { status: 403, body: { error: "machine_class_plan_required", message: "This size needs a higher plan." } };
    const e = await create(sized, "sess-2").catch((e) => e);
    expect([e.status, e.code]).toEqual([403, "machine_class_plan_required"]);
    expect(creates(other)).toEqual(["boat-only"]);
  });

  test("any other refusal of a create is thrown as it is, and the next box is asked with the setting again", async () => {
    for (const [status, code, reason] of [
      [403, "machine_class_plan_required", "billing"],
      [402, "billing_required", "billing"],
      [429, "limit_reached", "limit"],
      [500, "internal_error", "failed"],
    ] as const) {
      const { s, p } = make("boat");
      s.refuseNetwork = refusal(status, code);
      const lines = await logged(async () => {
        const e = await create(p, "sess-1").catch((e) => e);
        expect(e).toBeInstanceOf(ProviderError);
        expect([e.status, e.code, e.reason]).toEqual([status, code, reason]);
      });
      // No second, open create was made in its place, and nothing was remembered.
      expect(creates(s)).toEqual(["boat-only"]);
      expect(s.boxes.size).toBe(0);
      expect(lines).toEqual([]);
      delete s.refuseNetwork;
      await create(p, "sess-2");
      expect(creates(s)).toEqual(["boat-only", "boat-only"]);
    }
  });

  test("a refusal of the setting whose open create is refused too is that create's own: thrown, and not remembered", async () => {
    const { s, p } = make("boat");
    s.refuseNetwork = refusal(403, "plan_required");
    s.fail({ path: /POST \/api\/v1\/sandboxes$/, ...refusal(403, "plan_required"), times: 2 });
    const lines = await logged(async () => {
      const e = await create(p, "sess-1").catch((e) => e);
      expect([e.status, e.code]).toEqual([403, "plan_required"]);
    });
    expect(creates(s)).toEqual(["boat-only", "open"]);
    expect(lines).toEqual([]);
    delete s.refuseNetwork;
    await create(p, "sess-2");
    expect(creates(s)).toEqual(["boat-only", "open", "boat-only"]);
  });

  test("after a refusal it is asked for again in time, with no restart, and taken once the account may set it", async () => {
    const s = boatStandIn();
    running.push(s);
    let at = 1_000_000;
    const p = provider("boat", { key: KEY }, { urls: { api: `${s.url}/api/v1` }, pollMs: 5, now: () => at });
    s.refuseNetwork = refusal(403, "api_key_action_forbidden");
    const lines = await logged(async () => {
      await create(p, "sess-1");
      at += INBOUND_AGAIN_MS - 1;
      await create(p, "sess-2");
      expect(creates(s)).toEqual(["boat-only", "open", "open"]);
      // Still refused when asked again: an open box, and nothing new to say.
      at += 1;
      await create(p, "sess-3");
      expect(creates(s)).toEqual(["boat-only", "open", "open", "boat-only", "open"]);
      // The key got the permission meanwhile: the next time it is asked, it is taken, and stays.
      delete s.refuseNetwork;
      await create(p, "sess-4");
      at += INBOUND_AGAIN_MS;
      const closed = await create(p, "sess-5");
      expect(s.boxes.get(closed.id).req.network).toEqual({ inbound: "boat-only" });
      await create(p, "sess-6");
    });
    expect(creates(s).slice(5)).toEqual(["open", "boat-only", "boat-only"]);
    expect(lines.map((l) => (l.includes(" WARN ") ? "refused" : "taken again"))).toEqual(["refused", "taken again"]);
  });
});

describe("refusals in plain words", () => {

  test("a key a provider echoes back is masked", async () => {
    const { s, p } = make("boat");
    s.fail({ path: /GET \/api\/v1\/sandboxes/, status: 401, body: { ok: false, code: "unauthorized", message: `key ${KEY} is revoked` } });
    const e = await p.list().catch((e) => e);
    expect(e.reason).toBe("invalid_key");
    expect(e.message).not.toContain(KEY);
  });
});
