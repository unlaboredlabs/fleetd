// The hosted sandbox client (boat.dev) against a stand-in server (stand_ins.ts): the one interface's behaviour
// (idempotent create and destroy, the leak sweep's list, lifetime, a detached start whose secrets stay out of the
// command, the port stream, reading a file, building a template), its own auth header and settings, and refusals in
// plain words. A provider added later runs the same tests (the loop below).
import { afterEach, describe, expect, test } from "bun:test";
import { boatStandIn, KEY, type StandIn } from "./stand_ins.ts";
import { ANDROID_BOX_SIZE, DEFAULT_SIZE, notOffered, provider, ProviderError, type Provider, type ProviderId } from "../../src/sandbox/providers/index.ts";
import { typeFor } from "../../src/sandbox/providers/boat.ts";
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

    test("a start cancelled while writing its environment never submits the command", async () => {
      const release = new AbortController();
      const methods: string[] = [];
      const client = provider(id, { key: KEY }, {
        fetch: (async (_url, init) => {
          methods.push(init!.method!);
          release.abort();
          return Response.json({});
        }) as typeof fetch,
      });
      await expect(client.start("box", { argv: ["fleetd"], env: { HOME: "/home/user" }, signal: release.signal })).rejects.toThrow();
      expect(methods).toEqual(["PUT"]);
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

    test("a create writes its files before the box starts and takes its ports' addresses, so a first dial asks for none", async () => {
      const { s, p } = make(id);
      const b = await p.create({ template: "fleetd-abc", key: "sess-files", labels: { session: "s1" }, lifetimeMs: 3600_000, files: [{ path: "/tmp/.fleetd-box/secret", content: "s".repeat(32) }], ports: [7787] });
      const req = s.boxes.get(b.id).req;
      expect(req.files).toEqual([{ path: "/tmp/.fleetd-box/secret", content: "s".repeat(32) }]);
      expect(req.hostedPorts).toEqual([{ port: 7787 }]);
      expect(new TextDecoder().decode(s.files.get("/tmp/.fleetd-box/secret"))).toBe("s".repeat(32));
      // Nothing listens behind the stand-in's address: the dial fails, but only after the address it took at create.
      await p.connect(b.id, 7787, "s".repeat(32)).then((l) => l.close(), () => {});
      expect(s.calls.filter((c) => c.path.endsWith("/host"))).toEqual([]);
      // A box made without asks the provider at its first dial, as before.
      const plain = await create(p, "sess-plain");
      expect(s.boxes.get(plain.id).req.files).toBeUndefined();
      expect(s.boxes.get(plain.id).req.hostedPorts).toBeUndefined();
      await p.connect(plain.id, 7787, "s".repeat(32)).then((l) => l.close(), () => {});
      expect(s.calls.filter((c) => c.path.endsWith("/host")).length).toBe(1);
    });

    test("template build uses at least 4 vCPU / 8 GB (default) so Android snapshot bake has RAM headroom", async () => {
      const { s } = make(id);
      const types: string[] = [];
      const wrappedFetch = ((input: string | Request | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && /\/sandboxes$/.test(url) && typeof init.body === "string") {
          types.push(JSON.parse(init.body).type);
        }
        return fetch(input, init);
      }) as typeof fetch;
      const api = `${s.url}/api/v1`;
      const p2 = provider(id, { key: KEY }, { fetch: wrappedFetch, urls: { api, sandbox: (box, port) => `${s.url}/box/${box}/${port}` }, pollMs: 5 });
      await p2.build("FROM ubuntu:24.04\nRUN true", { name: "tpl-default" });
      await p2.build("FROM ubuntu:24.04\nRUN true", { name: "tpl-small", size: { cpu: 2, memGb: 4 } });
      await p2.build("FROM ubuntu:24.04\nRUN true", { name: "tpl-large", size: { cpu: 8, memGb: 16 } });
      expect(types).toEqual(["default", "default", "large"]);
    });

  });
}

describe("refusals in plain words", () => {
  const cases: [ProviderId, number, unknown, string, RegExp][] = [
    ["boat", 402, { ok: false, code: "billing_required", message: "Add a card", error: { code: "billing_required", message: "Add a card", status: 402 } }, "billing", /billing is sorted out/],
    ["boat", 429, { ok: false, code: "limit_reached", message: "100 at once" }, "limit", /sandboxes at once/],
    ["boat", 429, { ok: false, code: "rate_limited", message: "12 per minute", window: "minute" }, "rate", /sandbox starts/],
    // An hour's or a day's starts don't free within a minute: the plan's limit, with its longer wait (W756 review).
    ["boat", 429, { ok: false, code: "rate_limited", message: "25 per hour", window: "hour" }, "limit", /sandbox starts an hour/],
    ["boat", 429, { ok: false, code: "rate_limited", message: "75 per day", error: { code: "rate_limited", details: { window: "day" } } }, "limit", /sandbox starts a day/],
    ["boat", 403, { ok: false, code: "trial_machine_class_not_allowed", message: "Needs a paid plan" }, "billing", /doesn't include that sandbox size/],
  ];
  for (const [id, status, body, reason, words] of cases) {
    test(`${id} ${status} ${JSON.stringify(body).slice(0, 60)}`, async () => {
      const { s, p } = make(id);
      s.fail({ path: /POST \/(api\/v1\/)?(v2\/)?sandbox(es)?$/, status, body });
      const e = await create(p).catch((e) => e);
      expect(e).toBeInstanceOf(ProviderError);
      expect(e.reason).toBe(reason);
      expect(e.message).toMatch(words);
      expect(e.status).toBe(status);
    });
  }

  test("a key a provider echoes back is masked", async () => {
    const { s, p } = make("boat");
    s.fail({ path: /GET \/api\/v1\/sandboxes/, status: 401, body: { ok: false, code: "unauthorized", message: `key ${KEY} is revoked` } });
    const e = await p.list().catch((e) => e);
    expect(e.reason).toBe("invalid_key");
    expect(e.message).not.toContain(KEY);
  });

  test("ANDROID_BOX_SIZE uses 4 vCPU / 8 GB while DEFAULT_SIZE stays 2 vCPU / 4 GB", () => {
    expect(DEFAULT_SIZE).toEqual({ cpu: 2, memGb: 4 });
    expect(typeFor(DEFAULT_SIZE)).toBe("small");
    expect(ANDROID_BOX_SIZE).toEqual({ cpu: 4, memGb: 8 });
    expect(notOffered("boat", ANDROID_BOX_SIZE)).toBeUndefined();
    expect(typeFor(ANDROID_BOX_SIZE)).toBe("default");
  });
});
