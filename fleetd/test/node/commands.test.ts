// What the hub has a node run: cmd checks confined to its roots, sealed secrets written to their sinks, approved
// commands that read them back (scrubbed from their output) and keep their result for a gated_resume, node actions,
// and lead calls relayed over the link with the calling process's session named by the kernel.
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GatedRuns } from "../../src/node/gated/index.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { LeadRelay, answerLine, attribute, serveLeadSocket } from "../../src/node/lead/index.ts";
import { Masker } from "../../src/node/mask.ts";
import { checkSecretSink, deliverSecret, runGated, type SecretsContext } from "../../src/node/secrets/index.ts";
import { applyProjectEnv, projectVars } from "../../src/node/secrets/env.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { sealForRun } from "../../src/shared/gated_secret.ts";
import { tempHome } from "../helpers.ts";

// Each command is a process of its own, given up to its timeoutSec: a loaded machine (CI, or a busy devbox) takes
// longer than bun's 5 s default.
setDefaultTimeout(30_000);

test("checking a secret sink confines its nearest existing directory without creating anything", () => {
  const home = tempHome();
  try {
    const root = join(home.dir, "allowed");
    mkdirSync(root);
    symlinkSync(home.dir, join(root, "outside"));
    const ctx = { machineId: "devbox", roots: [root] };
    for (const kind of ["env", "file"]) {
      expect(checkSecretSink(`${kind}:devbox:${root}/nested/token`, ctx)).toBeUndefined();
      expect(existsSync(join(root, "nested"))).toBe(false);
      expect(checkSecretSink(`${kind}:devbox:${root}-other/nested/token`, ctx)).toContain(`(${root})`);
      expect(checkSecretSink(`${kind}:devbox:${root}/outside/nested/token`, ctx)).toContain(`(${root})`);
    }
  } finally {
    home.done();
  }
});

test("checking a secret sink refuses dangling directories and unwritable parents", () => {
  const home = tempHome();
  try {
    const ctx = { machineId: "devbox", roots: [home.dir] };
    const check = (path: string) => checkSecretSink(`file:devbox:${home.dir}/${path}`, ctx);
    symlinkSync(join(home.dir, "missing"), join(home.dir, "dangling"));
    expect(check("dangling/cache/token")).toContain("dangling");
    if (process.getuid?.() !== 0) {
      chmodSync(home.dir, 0o555);
      expect(check("token")).toContain("cannot write");
      expect(check("missing/token")).toContain("cannot write");
    }
  } finally {
    chmodSync(home.dir, 0o700);
    home.done();
  }
});

test("a sealed secret lands in its env sink (0600) and an approved command reads it back, scrubbed", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const sealed = Buffer.from(box.seal(new TextEncoder().encode("s3cr3t-value"))).toString("base64");
    const env = join(home.dir, "app.env");
    writeFileSync(env, "export STRIPE_KEY=old\nOTHER=1\nSTRIPE_KEY=dup\n");
    const result = await deliverSecret({ id: "d1", sink: `env:devbox:${env}`, sealed, secretKey: "stripe.key" }, ctx);
    expect(result.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(readFileSync(env, "utf8")).toBe("export STRIPE_KEY=s3cr3t-value\nOTHER=1\n");
    expect(statSync(env).mode & 0o777).toBe(0o600);
    expect((await deliverSecret({ id: "d2", sink: `env:other:${env}`, sealed, secretKey: "stripe.key" }, ctx)).error).toBe("the sink is on other, not on devbox");
    expect((await deliverSecret({ id: "d3", sink: "env:devbox:/etc/x", sealed, secretKey: "stripe.key" }, ctx)).error).toContain("outside cmdRoots");
    expect((await deliverSecret({ id: "d4", sink: `file:devbox:${home.dir}/k`, sealed: "AAAA", secretKey: "k" }, ctx)).error).toContain("was not sealed to devbox");

    const gated = new GatedRuns(home.dir, "devbox");
    const run = { id: "g1", argv: ["sh", "-c", "echo key=$K"], cwd: home.dir, timeoutSec: 10, secretEnv: [{ name: "K", secretKey: "stripe.key" }], requestId: "Q1" };
    const done = await gated.run(run, "hub-1", ctx);
    expect(done).toMatchObject({ exitCode: 0, outputTail: "key=[secret]\n" });
    const cache = readFileSync(join(home.dir, "gated", "Q1.json"), "utf8");
    expect(cache).not.toContain("s3cr3t-value");
    expect(cache).not.toContain("secretEnv");
    // The hub lost the result: it asks again, and gets it under its new frame id; another hub gets none.
    expect(await gated.resume({ id: "g2", requestId: "Q1", timeoutSec: 10 }, "hub-1")).toMatchObject({ id: "g2", exitCode: 0 });
    expect((await gated.resume({ id: "g3", requestId: "Q1", timeoutSec: 10 }, "hub-2")).unknown).toContain("no record");
    const never = await gated.run({ ...run, id: "g4", requestId: "Q2", secretEnv: [{ name: "K", secretKey: "nope" }] }, "hub-1", ctx);
    expect(never.error).toContain("was never delivered to devbox");
  } finally {
    home.done();
  }
});

test("the node prunes day-old command results on startup and before a new command", async () => {
  const home = tempHome();
  try {
    const dir = join(home.dir, "gated");
    mkdirSync(dir);
    const fresh = join(dir, "Q1.json");
    const stale = join(dir, "Q2.json");
    const hour = 3600_000;
    let now = Date.parse("2026-12-17T12:00:00Z");
    for (const [file, age] of [[fresh, 23], [stale, 25]] as const) {
      writeFileSync(file, JSON.stringify({ hubId: "hub", result: { id: "old", outputTail: "finished" } }), { mode: 0o600 });
      const written = new Date(now - age * hour);
      utimesSync(file, written, written);
    }
    const gated = new GatedRuns(home.dir, "devbox", undefined, { now: () => now });
    expect(existsSync(stale)).toBe(false);
    expect((await gated.resume({ id: "lookup", requestId: "Q1", timeoutSec: 10 }, "hub")).outputTail).toBe("finished");
    now += 2 * hour;
    await gated.run({ id: "new", requestId: "Q3", argv: ["true"], cwd: home.dir, timeoutSec: 10 }, "hub",
      { machineId: "devbox", home: home.dir, roots: [home.dir] });
    expect(existsSync(fresh)).toBe(false);
  } finally {
    home.done();
  }
});

test("a repeated command frame after a restart reads the old result and never executes again", async () => {
  const home = tempHome();
  try {
    const ctx = { machineId: "devbox", roots: [home.dir], home: home.dir };
    const run = { id: "run", requestId: "Q1", argv: ["sh", "-c", "echo ran >> log; cat log"], cwd: home.dir, timeoutSec: 10 };
    const first = await new GatedRuns(home.dir, "devbox").run(run, "hub", ctx);
    expect(first.outputTail).toBe("ran\n");
    const restarted = new GatedRuns(home.dir, "devbox");
    expect(await restarted.run(run, "hub", ctx)).toEqual(first);
    expect(readFileSync(join(home.dir, "log"), "utf8")).toBe("ran\n");
    writeFileSync(join(home.dir, "gated", "Q1.json"), JSON.stringify({ hubId: "hub", runId: "run", result: null }));
    expect((await restarted.run(run, "hub", ctx)).unknown).toContain("no result");
    expect(readFileSync(join(home.dir, "log"), "utf8")).toBe("ran\n");
    expect((await restarted.run({ ...run, id: "approved-again" }, "hub", ctx)).outputTail).toBe("ran\nran\n");
  } finally {
    home.done();
  }
});

test("a sink whose folders are missing gets them (0700) under the roots, never outside them", async () => {
  const home = tempHome();
  try {
    const root = join(home.dir, "root");
    const outside = join(home.dir, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, join(root, "link"));
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [root], home: home.dir, boxKey: box };
    const sealed = Buffer.from(box.seal(new TextEncoder().encode("s3cr3t-value"))).toString("base64");
    const env = join(root, ".config", "orvo", "production.env");
    const result = await deliverSecret({ id: "d1", sink: `env:devbox:${env}`, sealed, secretKey: "orvo.key" }, ctx);
    expect(result.error).toBeUndefined();
    expect(readFileSync(env, "utf8")).toBe("ORVO_KEY=s3cr3t-value\n");
    expect(statSync(join(root, ".config")).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, ".config", "orvo")).mode & 0o777).toBe(0o700);
    const ran = await runGated({ id: "g1", argv: ["sh", "-c", "echo key=$K"], cwd: root, timeoutSec: 10, secretEnv: [{ name: "K", secretKey: "orvo.key" }] }, ctx);
    expect(ran).toMatchObject({ exitCode: 0, outputTail: "key=[secret]\n" });
    // Outside the roots, through a symlink or not, nothing is created.
    const viaLink = await deliverSecret({ id: "d2", sink: `env:devbox:${join(root, "link", "new", "x.env")}`, sealed, secretKey: "orvo.key" }, ctx);
    expect(viaLink.error).toContain("outside cmdRoots");
    expect(existsSync(join(outside, "new"))).toBe(false);
    const beside = await deliverSecret({ id: "d3", sink: `file:devbox:${join(outside, "a", "b")}`, sealed, secretKey: "k" }, ctx);
    expect(beside.error).toContain("outside cmdRoots");
    expect(existsSync(join(outside, "a"))).toBe(false);
  } finally {
    home.done();
  }
});

test("an approved command of order W reads a secret delivered to order:<machine>:W; another order's is refused", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const seal = (v: string) => Buffer.from(box.seal(new TextEncoder().encode(v))).toString("base64");
    await deliverSecret({ id: "o1", sink: "order:devbox:W21", sealed: seal("dummy-order-value"), secretKey: "stripe.live_key", projectId: "p1" }, ctx);
    await deliverSecret({ id: "o2", sink: "order:devbox:W21", sealed: seal("dummy-named"), secretKey: "gh.token", envName: "GH_TOKEN", projectId: "p1" }, ctx);
    const gated = new GatedRuns(home.dir, "devbox");
    const run = {
      id: "g1",
      argv: ["sh", "-c", 'test "$K" = dummy-order-value && test "$T" = dummy-named && echo "set $K"'],
      cwd: home.dir,
      timeoutSec: 10,
      secretEnv: [{ name: "K", secretKey: "stripe.live_key" }, { name: "T", secretKey: "gh.token", envName: "GH_TOKEN" }],
      requestId: "Q1",
      projectId: "p1",
      orderId: "W21",
    };
    expect(await gated.run(run, "hub-1", ctx)).toMatchObject({ exitCode: 0, outputTail: "set [secret]\n" });

    const other = await gated.run({ ...run, id: "g2", requestId: "Q2", orderId: "W22" }, "hub-1", ctx);
    expect(other.exitCode).toBeNull();
    expect(other.error).toStartWith("secret stripe.live_key is order W21's variable STRIPE_LIVE_KEY on devbox, and only that order's approved commands read it");
    expect(other.error).not.toContain("dummy");
    const none = await gated.run({ ...run, id: "g3", requestId: "Q3", orderId: undefined }, "hub-1", ctx);
    expect(none.error).toContain("run this command again with workstreamId W21");
    // A Vault variable of the order comes as vault.env under its own name: the entry names it, else the error lists the
    // order's names (never a value).
    await deliverSecret({ id: "o3", sink: "order:devbox:W21", sealed: seal("dummy-vault"), secretKey: "vault.env", envName: "stripe_Key", projectId: "p1" }, ctx);
    const vaultRun = { ...run, argv: ["sh", "-c", 'test "$V" = dummy-vault && echo ok'], secretEnv: [{ name: "V", secretKey: "stripe.key" }] };
    const unnamed = await gated.run({ ...vaultRun, id: "g5", requestId: "Q5" }, "hub-1", ctx);
    expect(unnamed.error).toBe(
      "order W21's variables on devbox hold no STRIPE_KEY, only GH_TOKEN, STRIPE_LIVE_KEY, stripe_Key: if one of them is stripe.key, give its secretEnv entry envName set to that name and run the command again",
    );
    const named = { ...vaultRun, id: "g6", requestId: "Q6", secretEnv: [{ name: "V", secretKey: "stripe.key", envName: "stripe_Key" }] };
    expect(await gated.run(named, "hub-1", ctx)).toMatchObject({ exitCode: 0, outputTail: "ok\n" });
    // Another bot's order of the same id holds nothing of p1's.
    const otherBot = await gated.run({ ...run, id: "g4", requestId: "Q4", projectId: "p2" }, "hub-1", ctx);
    expect(otherBot.error).toStartWith("secret stripe.live_key was never delivered to devbox or to order W21's variables: ask the person for it once");
  } finally {
    home.done();
  }
});

test("an approved command reads its bot's vault variable by name; the order's own variable comes first", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const seal = (v: string) => Buffer.from(box.seal(new TextEncoder().encode(v))).toString("base64");
    applyProjectEnv(home.dir, "p1", [{ name: "DATABENTO_API_KEY", sealed: seal("dummy-vault-value"), kind: "secret" }], [], box);
    const frame = {
      id: "g1",
      argv: ["sh", "-c", 'test "$DATABENTO_API_KEY" = dummy-vault-value && echo "set $DATABENTO_API_KEY"'],
      cwd: home.dir,
      timeoutSec: 10,
      secretEnv: [{ name: "DATABENTO_API_KEY", secretKey: "databento.api_key" }],
      projectId: "p1",
    };
    // By the variable its key names, with or without an order, and by an envName given for another key.
    expect(await runGated(frame, ctx)).toMatchObject({ exitCode: 0, outputTail: "set [secret]\n" });
    expect(await runGated({ ...frame, id: "g2", orderId: "W31" }, ctx)).toMatchObject({ exitCode: 0, outputTail: "set [secret]\n" });
    const named = { ...frame, id: "g3", secretEnv: [{ name: "DATABENTO_API_KEY", secretKey: "vault.env", envName: "DATABENTO_API_KEY" }] };
    expect(await runGated(named, ctx)).toMatchObject({ exitCode: 0, outputTail: "set [secret]\n" });
    // The order's variable of the same name is ahead of the bot's.
    await deliverSecret({ id: "o1", sink: "order:devbox:W31", sealed: seal("dummy-order-value"), secretKey: "databento.api_key", projectId: "p1" }, ctx);
    const ordered = { ...frame, id: "g4", orderId: "W31", argv: ["sh", "-c", 'test "$DATABENTO_API_KEY" = dummy-order-value && echo ok'] };
    expect(await runGated(ordered, ctx)).toMatchObject({ exitCode: 0, outputTail: "ok\n" });
    // Another bot's command, or one naming no bot, still gets today's refusal, without the value.
    const otherBot = await runGated({ ...frame, id: "g5", projectId: "p2" }, ctx);
    expect(otherBot.error).toStartWith("secret databento.api_key was never delivered to devbox: ask the person for it once");
    const noBot = await runGated({ ...frame, id: "g6", projectId: undefined }, ctx);
    expect(noBot.error).toStartWith("secret databento.api_key was never delivered to devbox: ask the person for it once");
    expect(`${otherBot.error}${noBot.error}`).not.toContain("dummy");
  } finally {
    home.done();
  }
});

test("a refused command suggests only a matching Vault variable of its own bot", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const sealed = Buffer.from(box.seal(new TextEncoder().encode("dummy-vault-value"))).toString("base64");
    applyProjectEnv(home.dir, "p1", [{ name: "HF_TOKEN", sealed, kind: "secret" }], [], box);
    const frame = {
      id: "g1", projectId: "p1", argv: ["echo", "ran"], cwd: home.dir, timeoutSec: 10,
      secretEnv: [{ name: "HF_TOKEN", secretKey: "hf.key" }],
    };
    const wrong = await runGated(frame, ctx);
    expect(wrong).toMatchObject({ exitCode: null, outputTail: "" });
    expect(wrong.error).toContain('{"name":"HF_TOKEN","secretKey":"vault.env","envName":"HF_TOKEN"}');

    // A broken local sink takes precedence even with an explicit envName. Keep the command's alias in the hint.
    const path = join(home.dir, "app.env");
    expect((await deliverSecret({ id: "d1", sink: `env:devbox:${path}`, sealed, secretKey: "hf.old" }, ctx)).error).toBeUndefined();
    writeFileSync(path, "");
    const alias = await runGated({ ...frame, secretEnv: [{ name: "TOKEN", secretKey: "hf.old", envName: "HF_TOKEN" }] }, ctx);
    expect(alias.error).toContain('{"name":"TOKEN","secretKey":"vault.env","envName":"HF_TOKEN"}');

    const missing = await runGated({ ...frame, secretEnv: [{ name: "MISSING", secretKey: "hf.key" }] }, ctx);
    const other = await runGated({ ...frame, projectId: "p2" }, ctx);
    expect(missing.error).toContain("was never delivered");
    expect(other.error).toBe(missing.error);
    expect(other.error).not.toContain("HF_TOKEN");
    expect(other.error).not.toContain("vault.env");
    expect(JSON.stringify([wrong, alias, missing, other])).not.toContain("dummy-vault-value");
  } finally {
    home.done();
  }
});

test("a value the hub sends with one approved command is used for that run alone and kept nowhere", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const pub = new Uint8Array(Buffer.from(box.publicKey(), "base64"));
    const value = "dummy-sent-value";
    const argv = ["sh", "-c", 'echo "${#PROD_KEY} $PROD_KEY"'];
    const run = { requestId: "Q1", argv, cwd: home.dir, name: "PROD_KEY", envName: "PROD_KEY" };
    const entry = { name: "PROD_KEY", secretKey: "vault.env", envName: "PROD_KEY", sealed: sealForRun(pub, run, value) };
    const frame = { id: "g1", requestId: "Q1", projectId: "p1", argv, cwd: home.dir, timeoutSec: 10, secretEnv: [entry] };
    const gated = new GatedRuns(home.dir, "devbox");
    expect(await gated.run(frame, "hub-1", ctx)).toMatchObject({ exitCode: 0, outputTail: `${value.length} [secret]\n` });

    // Nothing of it stays on the computer: no file of the bot's or an order's, no record of the run.
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]));
    const kept = files(home.dir).map((f) => readFileSync(f, "latin1")).join("\n");
    expect(kept).not.toContain(value);
    expect(kept).not.toContain(entry.sealed);
    expect(projectVars(home.dir, "p1")).toEqual([]);

    // Sealed for one request, command, folder and entry: any other runs nothing, and says nothing of the value.
    const other = join(home.dir, "other");
    mkdirSync(other);
    const refused = [
      await runGated({ ...frame, id: "g2", requestId: "Q2" }, ctx),
      await runGated({ ...frame, id: "g3", requestId: undefined }, ctx),
      await runGated({ ...frame, id: "g4", argv: ["sh", "-c", 'echo "$PROD_KEY" | rev'] }, ctx),
      await runGated({ ...frame, id: "g5", cwd: other }, ctx),
      await runGated({ ...frame, id: "g6", secretEnv: [{ ...entry, name: "OTHER_NAME" }] }, ctx),
      await runGated({ ...frame, id: "g7", secretEnv: [{ ...entry, sealed: "AAAA" }] }, ctx),
      // Sealed to another computer's key.
      await runGated(frame, { ...ctx, boxKey: loadOrCreateBoxKey(other) }),
    ];
    for (const r of refused) {
      expect(r).toMatchObject({ exitCode: null, outputTail: "" });
      expect(r.error).toContain("is not for this command on devbox: ask for a new approval");
    }
    expect((await runGated(frame, { ...ctx, boxKey: undefined })).error).toBe("this node takes no secrets: it has no box key");
    expect(JSON.stringify(refused)).not.toContain(value);

    // The command's own order's variable of that name still comes first.
    const seal = (v: string) => Buffer.from(box.seal(Buffer.from(v))).toString("base64");
    await deliverSecret({ id: "o1", sink: "order:devbox:W31", sealed: seal("dummy-order-value"), secretKey: "vault.env", envName: "PROD_KEY", projectId: "p1" }, ctx);
    const ordered = { ...frame, id: "g8", orderId: "W31", argv: ["sh", "-c", 'test "$PROD_KEY" = dummy-order-value && echo order'] };
    expect(await runGated(ordered, ctx)).toMatchObject({ exitCode: 0, outputTail: "order\n" });
  } finally {
    home.done();
  }
});

test("a computer image's build gets the bot's own variables, never an order's", async () => {
  const home = tempHome();
  const service = await SessionService.start({
    home: home.dir,
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    claudeBin: "/bin/true",
    fleetd: ["/bin/true"],
  });
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const seal = (v: string) => Buffer.from(box.seal(Buffer.from(v))).toString("base64");
    applyProjectEnv(home.dir, "p1", [{ name: "EVERY_AGENT", sealed: seal("dummy-every-agent"), kind: "secret" }], [], box);
    // A variable kept for the orders that name it reaches the computer only as an order's variable.
    await deliverSecret({ id: "o1", sink: "order:devbox:W31", sealed: seal("dummy-named-only"), secretKey: "vault.env", envName: "NAMED_ONLY", projectId: "p1" }, ctx);
    const image = service.imageVars("p1");
    expect(image.env.EVERY_AGENT).toBe("dummy-every-agent");
    expect(image.env).not.toHaveProperty("NAMED_ONLY");
    expect(image.secrets).toEqual(["dummy-every-agent"]);
    expect(JSON.stringify(image)).not.toContain("dummy-named-only");
  } finally {
    await service.shutdown();
    home.done();
  }
});

test("Vault guidance accounts for order overrides and local sinks keyed vault.env", async () => {
  const home = tempHome();
  try {
    const box = loadOrCreateBoxKey(home.dir);
    const ctx: SecretsContext = { machineId: "devbox", roots: [home.dir], home: home.dir, boxKey: box };
    const seal = (v: string) => Buffer.from(box.seal(Buffer.from(v))).toString("base64");
    applyProjectEnv(home.dir, "p1", [{ name: "HF_TOKEN", sealed: seal("bot-fixture"), kind: "secret" }], [], box);
    const frame = {
      id: "g1", projectId: "p1", cwd: home.dir, timeoutSec: 10,
      argv: ["sh", "-c", 'test "$HF_TOKEN" = bot-fixture && echo bot'],
      secretEnv: [{ name: "HF_TOKEN", secretKey: "hf.key" }],
    };
    const source = { projectId: "p1", secretKey: "vault.env" };
    expect((await deliverSecret({ ...source, id: "d1", sink: "order:devbox:W31", envName: "HF_TOKEN", sealed: seal("order-fixture") }, ctx)).error).toBeUndefined();
    const order = await runGated({ ...frame, orderId: "W31" }, ctx);
    expect(order.error).toContain("order's variable takes precedence");
    expect(order.error).toContain("omit workstreamId");
    const entry = JSON.parse(order.error!.slice(order.error!.indexOf("{")));
    expect(await runGated({ ...frame, secretEnv: [entry] }, ctx)).toMatchObject({ exitCode: 0, outputTail: "bot\n" });

    const sink = `env:devbox:${home.dir}/app.env`;
    expect((await deliverSecret({ ...source, id: "d2", sink, envName: "OTHER_NAME", sealed: seal("sink-fixture") }, ctx)).error).toBeUndefined();
    const local = await runGated(frame, ctx);
    expect(local.error).toContain("local sink takes precedence for vault.env");
    expect(local.error).not.toContain("{");
    expect(JSON.stringify([order, local])).not.toMatch(/fixture|OTHER_NAME/);
  } finally {
    home.done();
  }
});

test("the session a call comes from is the process's, never the frame's claim", () => {
  const frame = { id: "c", cwd: "/w", call: { op: "task_list" } };
  expect(attribute(frame, { kind: "session", session: "t1" })).toMatchObject({ threadId: "t1" });
  expect(attribute({ ...frame, threadId: "lead" }, { kind: "session", session: "t1" })).toMatchObject({ error: { code: "forbidden" } });
  expect(attribute({ ...frame, threadId: "lead" }, { kind: "outside" })).toMatchObject({ error: { code: "forbidden" } });
  expect(attribute(frame, { kind: "detached", session: "t1" })).toMatchObject({ error: { code: "forbidden" } });
  expect(attribute(frame, undefined)).toMatchObject({ error: { code: "forbidden" } });
  expect(new Masker([["TOKEN", "abcd1234"]]).value({ text: "x abcd1234 y", [Buffer.from("abcd1234").toString("base64")]: 1 })).toEqual({
    text: "x ***TOKEN*** y",
    "***TOKEN***": 1,
  });
});

test("the lead socket names the caller by its pid (SO_PEERCRED), masks a session's call and relays it", async () => {
  const home = tempHome();
  try {
    mkdirSync(home.dir, { recursive: true });
    const relay = new LeadRelay();
    const sent: NodeFrame[] = [];
    relay.attach((f) => {
      sent.push(f);
      queueMicrotask(() => relay.resolve({ id: String(f.id), result: { ok: true } }));
    }, []);
    let caller = 0;
    const path = join(home.dir, "node.sock");
    const stop = await serveLeadSocket(path, {
      relay,
      identify: (pid) => ((caller = pid), { kind: "session", session: "t1" }),
      maskFor: () => new Masker([["SECRET", "hunter22"]]),
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const answer = await new Promise<string>((resolve) => {
      let buf = "";
      void Bun.connect({
        unix: path,
        socket: {
          open: (s) => void s.write(`${JSON.stringify({ t: "lead_call", id: "x1", cwd: "/w", call: { op: "ask_lead", question: "is hunter22 ok?" } })}\n`),
          data: (_s, d) => void (buf += new TextDecoder().decode(d)),
          close: () => resolve(buf),
        },
      });
    });
    expect(caller).toBe(process.pid);
    expect(JSON.parse(answer)).toEqual({ t: "lead_result", id: "x1", result: { ok: true } });
    expect(sent[0]).toMatchObject({ threadId: "t1", call: { question: "is ***SECRET*** ok?" } });
    expect(await answerLine("not json", 1, { relay, identify: () => ({ kind: "outside" }), maskFor: () => new Masker() })).toMatchObject({ error: { code: "invalid" } });
    stop();
  } finally {
    home.done();
  }
});
