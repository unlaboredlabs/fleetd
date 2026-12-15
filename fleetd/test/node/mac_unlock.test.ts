import { expect, test } from "bun:test";
import { Server, utils } from "ssh2";
import { connect } from "../../src/node/mac_unlock/ssh.ts";
import { MacUnlock, onLan, worker } from "../../src/node/mac_unlock/index.ts";
import { seal } from "../../src/shared/sealed_box.ts";
import type { UnlockReply } from "../../src/shared/mac_unlock.ts";

const banner = "This system is locked. To unlock it, use a local\naccount name and password. Once successfully\nunlocked, you will be able to connect normally.\n";
const host = "127.0.0.1";
function identity() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const pair = utils.generateKeyPairSync("ed25519");
    if (Buffer.from(pair.public.split(" ")[1]!, "base64").length === 51) return pair;
  }
  throw new Error("ssh2 truncated the leading zeroes of every test key");
}

async function server(message = banner) {
  const keys = identity();
  const target = { host, user: "user", hostKey: keys.public.split(" ")[1]! };
  const attempts: string[] = [];
  const ssh = new Server({ hostKeys: [keys.private], banner: message }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      attempts.push(ctx.method);
      if (ctx.method === "password" && ctx.password === "sample-✓" && ctx.username === target.user) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("session", (accept, reject) => { attempts.push("session"); reject(); });
  });
  await new Promise<void>((ready) => ssh.listen(0, host, ready));
  const port = (ssh.address() as { port: number }).port;
  const exchanges = async (pairing: boolean, address = target) => {
    let result = Promise.withResolvers<UnlockReply>();
    const answer = connect(address, pairing, (reply) => result.resolve(reply), port);
    const initial = await result.promise;
    const send = async (key: string, value: string) => {
      result = Promise.withResolvers<UnlockReply>();
      answer(key, Buffer.from(seal(Buffer.from(key, "base64"), Buffer.from(value))).toString("base64"));
      return result.promise;
    };
    return { initial, send };
  };
  return { exchanges, attempts, target, port, [Symbol.dispose]: () => ssh.close() };
}

test("only the verified locked connection gets one password per explicit submit, no key or session", async () => {
  using mac = await server();
  const { initial, send } = await mac.exchanges(false);
  expect(initial.state).toBe("locked");
  if (initial.state !== "locked") throw new Error("expected challenge");
  expect(mac.attempts).toEqual(["none"]);
  const retry = await send(initial.key, "wrong");
  expect(retry.state).toBe("retry");
  if (retry.state !== "retry") throw new Error("expected new challenge");
  expect(retry.key).not.toBe(initial.key);
  expect(await send(retry.key, "sample-✓")).toEqual({ state: "accepted" });
  expect(mac.attempts).toEqual(["none", "password", "password"]);
});

test("pairing does not authenticate, ordinary SSH gives no challenge, a changed host key fails closed", async () => {
  using mac = await server("Welcome");
  expect((await mac.exchanges(true)).initial.state).toBe("paired");
  expect((await mac.exchanges(false)).initial.state).toBe("unverified");
  expect((await mac.exchanges(false, { ...mac.target, hostKey: identity().public.split(" ")[1]! })).initial.state).toBe("unverified");
  expect(mac.attempts).toEqual(["none", "none"]);
});

test("the isolated worker consumes a box once, only on the originating workspace and pairing", async () => {
  using mac = await server();
  const source = `import { main, connect } from ${JSON.stringify(import.meta.resolve("../../src/node/mac_unlock/ssh.ts"))};
    process.exit(await main((address, pair, reply) => connect({...address, host:'127.0.0.1'}, pair, reply, ${mac.port})));`;
  const child = worker([process.execPath, "-e", source]);
  const peer = new MacUnlock(() => child, () => true);
  const address = { ...mac.target, host: "192.168.10.2" };
  const challenge = await peer.run("here", { act: "begin", address, binding: "pair" }, false);
  expect(challenge.state).toBe("locked");
  if (challenge.state !== "locked") throw new Error("expected challenge");
  const key = challenge.key;
  const sealed = Buffer.from(seal(Buffer.from(key, "base64"), Buffer.from("sample-✓"))).toString("base64");
  const answer = { act: "answer", key, sealed, binding: "pair" } as const;
  expect(await peer.run("other", answer, false)).toEqual({ state: "expired" });
  expect(await peer.run("here", { ...answer, binding: "changed" }, false)).toEqual({ state: "expired" });
  expect(mac.attempts).toEqual(["none"]);
  const accepted = peer.run("here", answer, false);
  expect(await peer.run("here", answer, false)).toEqual({ state: "expired" });
  expect(await accepted).toEqual({ state: "accepted" });
  expect(await child.closed).toBe(0);
  expect(mac.attempts).toEqual(["none", "password"]);
});

test("no LAN route: no worker, no SSH and no challenge", async () => {
  let started = false;
  const peer = new MacUnlock(() => { started = true; throw new Error(); }, (host) => onLan(host, {}));
  const address = { host: "192.168.20.2", user: "user", hostKey: identity().public.split(" ")[1]! };
  expect(await peer.run("here", { act: "begin", address, binding: "pair" }, false)).toEqual({ state: "unreachable" });
  expect(started).toBe(false);
});

test("a box sealed for another peer never reaches authentication", async () => {
  using mac = await server();
  const result = Promise.withResolvers<UnlockReply>();
  const answer = connect(mac.target, false, (reply) => {
    if (reply.state === "locked") {
      const sealed = seal(crypto.getRandomValues(new Uint8Array(32)), Buffer.from("synthetic"));
      answer(reply.key, Buffer.from(sealed).toString("base64"));
    } else result.resolve(reply);
  }, mac.port);
  expect(await result.promise).toEqual({ state: "expired" });
  expect(mac.attempts).toEqual(["none"]);
});
