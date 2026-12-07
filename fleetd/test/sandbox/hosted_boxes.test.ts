// A hosted box's whole life against the provider's stand-in server (stand_ins.ts with a Runner): the node's Boxes
// (src/node/sandbox/remote/boxes.ts) builds the template, creates the box with labels and no secret, starts the
// bootstrap with the box's own secret, hands it this fleetd, and opens the guest's link through the provider's port;
// then commands, files in and out, and the box's delete, and the reaper of boxes no session holds. The bootstrap and
// the guest run here as the provider would run them in the box.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { boatStandIn, KEY, localRunner, type StandIn, type Step } from "./stand_ins.ts";
import { provider, type ProviderId } from "../../src/sandbox/providers/index.ts";
import { Boxes, MACHINE_LABEL, SESSION_LABEL } from "../../src/node/sandbox/remote/boxes.ts";
import { BOX_DIR, type Source } from "../../src/node/sandbox/remote/bootstrap.ts";
import { FLEETD_PATH } from "../../src/sandbox/providers/recipe.ts";
import { type Box } from "../../src/node/sandbox/box.ts";
import { LeadRelay } from "../../src/node/lead/index.ts";
import { Masker } from "../../src/node/mask.ts";

const MAIN = join(import.meta.dir, "../../src/main.ts");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hosted-"));
const running: StandIn[] = [];
const opened: Box[] = [];
afterEach(() => {
  for (const b of opened.splice(0)) b.close();
  for (const s of running.splice(0)) s.stop();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** "fleetd" as the box gets it: a script that runs this checkout's fleetd under this Bun. */
const FLEETD = new TextEncoder().encode(`#!/bin/sh\nexec ${process.execPath} ${MAIN} "$@"\n`);
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

let made = 0;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A stand-in for `id` whose boxes run here, each with a port and a box dir of its own. `o.step`: how a template
 * build's commands end; `o.before`: what the account holds before the keys come (`name`: this recipe's template). */
async function world(id: ProviderId, o: { step?: Step; before?: (s: StandIn, name: string) => void; source?: () => Source; baked?: string; released?: (url: string) => Promise<boolean>; now?: () => number } = {}) {
  const dir = join(root, `w${++made}`);
  mkdirSync(dir, { recursive: true });
  const local = localRunner(join(dir, "boxes"), BOX_DIR);
  cleanups.push(local.cleanup);
  // Where the box's template holds fleetd, here.
  if (o.baked) {
    const rewrite = local.runner.rewrite;
    local.runner.rewrite = (box, text) => rewrite(box, text).replaceAll(FLEETD_PATH, o.baked!);
  }
  const s = boatStandIn(local.runner, o.step);
  running.push(s);
  local.track(s);
  const api = `${s.url}/api/v1`;
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const boxes = new Boxes(home, "devbox", { open: (b) => b }, {
    provider: (p, auth) => provider(p, auth, { urls: { api, sandbox: (box, port) => `${s.url}/box/${box}/${port}` }, pollMs: 5 }),
    source: o.source ?? (() => ({ sha256: sha(FLEETD), bytes: async () => FLEETD })),
    ...(o.released ? { released: o.released } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  o.before?.(s, boxes.templateName());
  boxes.setKeys({ [id]: Buffer.from(JSON.stringify({ provider: id, key: KEY })).toString("base64") });
  boxes.wire({ lead: { relay: new LeadRelay(), identify: () => ({ kind: "none" }) as never, maskFor: () => new Masker([]) } });
  return { s, boxes, home };
}

/** Resolves once `ok()` holds, failing after `ms`. */
async function until(ok: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("it never happened");
}
/** A saved snapshot as another machine (or an older release) left it in the account. */
const seed = (s: StandIn, name: string, at: string, status: "ready" | "saving" | "failed" = "ready") => s.saved!.set(name, { asked: status === "ready" ? 2 : 0, at, ...(status === "failed" ? { failed: true } : {}) });

test("a template a box of this node is being created from is never pruned", async () => {
  const { s, boxes } = await world("boat");
  const name = await boxes.template("boat");
  // The account loses this recipe's template, so the next machine builds and prunes; two old ones are there.
  await boxes.client("boat").forget!(name);
  seed(s, "fleetd-0123456789ab", "2026-11-12T09:00:00Z");
  seed(s, "fleetd-0123456789cd", "2026-11-12T09:00:00Z");
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const again = new Boxes(join(root, `again-${++made}`), "devbox", { open: (b) => b }, {
    provider: (p, auth) => {
      const c = provider(p, auth, { urls: { api: `${s.url}/api/v1`, sandbox: (box, port) => `${s.url}/box/${box}/${port}` }, pollMs: 5 });
      return { ...c, create: async (o) => (await gate, c.create(o)) };
    },
    source: () => ({ sha256: sha(FLEETD), bytes: async () => FLEETD }),
  });
  again.setKeys({ boat: Buffer.from(JSON.stringify({ provider: "boat", key: KEY })).toString("base64") });
  again.wire({ lead: { relay: new LeadRelay(), identify: () => ({ kind: "none" }) as never, maskFor: () => new Masker([]) } });
  const making = again.create("boat", "sess-old", [], [], undefined, { template: "fleetd-0123456789ab" });
  await until(() => !s.saved!.has("fleetd-0123456789cd"));
  expect(s.saved!.has("fleetd-0123456789ab")).toBe(true);
  open();
  const record = await making;
  expect(s.boxes.get(record.boxId).req.from).toBe("fleetd-0123456789ab");
  await again.destroy(record);
}, 60_000);

test("a box whose guest doesn't take the secret is never reached; the bootstrap refuses fleetd with a wrong checksum", async () => {
  const { boxes } = await world("boat");
  const bad = new Boxes(join(root, "bad"), "devbox", { open: (b) => b }, {
    provider: (p, auth) => boxes.client(p),
    source: () => ({ sha256: "0".repeat(64), bytes: async () => FLEETD }),
  });
  bad.setKeys({ boat: Buffer.from(JSON.stringify({ provider: "boat", key: KEY })).toString("base64") });
  await expect(bad.create("boat", "sess-2", [], [])).rejects.toThrow("SHA-256");
}, 60_000);

test("the reaper deletes this machine's boxes no session holds, and no one else's", async () => {
  const { s, boxes } = await world("boat");
  // The template built ahead at the keys, its build box gone.
  await boxes.template("boat");
  const client = boxes.client("boat");
  await client.create({ template: "t", key: "k-mine", labels: { [MACHINE_LABEL]: "devbox", [SESSION_LABEL]: "gone" }, lifetimeMs: 60_000 });
  const kept = await client.create({ template: "t", key: "k-kept", labels: { [MACHINE_LABEL]: "devbox", [SESSION_LABEL]: "live" }, lifetimeMs: 60_000 });
  const other = await client.create({ template: "t", key: "k-other", labels: { [MACHINE_LABEL]: "laptop", [SESSION_LABEL]: "x" }, lifetimeMs: 60_000 });
  expect(await boxes.reap(() => new Set([kept.id]))).toBe(1);
  expect([...s.boxes.keys()].sort()).toEqual([kept.id, other.id].sort());
});
