import { Client, type NextAuthHandler } from "ssh2";
import { openSealed, publicKeyOf } from "../../shared/sealed_box.ts";
import { type MacAddress, type UnlockReply, validAddress } from "../../shared/mac_unlock.ts";

const LOCKED = "This system is locked. To unlock it, use a local account name and password. Once successfully unlocked, you will be able to connect normally.";

export function connect(address: MacAddress, pairing: boolean, reply: (result: UnlockReply) => void, port = 22) {
  const ssh = new Client();
  let locked = false;
  let sent = false;
  let ended = false;
  let pending: { secret: Uint8Array; key: string; next: NextAuthHandler } | undefined;
  const lost = () => finish(sent ? "unknown" : "unreachable");
  let timer = setTimeout(lost, 8_000);

  function finish(state: "paired" | "unverified" | "expired" | "unreachable" | "accepted" | "unknown") {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    pending?.secret.fill(0);
    pending = undefined;
    ssh.destroy();
    reply({ state });
  }

  ssh.on("error", lost).on("close", lost);
  ssh.on("banner", (text) => { locked = text.replace(/\s+/g, " ").trim() === LOCKED; });
  ssh.on("ready", () => finish(sent ? "accepted" : "unverified"));
  try {
    ssh.connect({
      host: address.host, port, username: address.user, readyTimeout: 105_000,
      algorithms: { serverHostKey: ["ssh-ed25519"] },
      hostVerifier(key: Buffer) {
        const matches = key.toString("base64") === address.hostKey;
        if (!matches) finish("unverified");
        return matches;
      },
      authHandler(methods, partial, next) {
        if (ended) return;
        if (!methods) return next("none");
        if (pairing) return finish(locked ? "unverified" : "paired");
        if (!locked || partial || !methods.includes("password") || pending) return finish("unverified");
        clearTimeout(timer);
        timer = setTimeout(() => finish("expired"), 75_000);
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const key = Buffer.from(publicKeyOf(secret)).toString("base64");
        pending = { secret, key, next };
        reply({ state: sent ? "retry" : "locked", key });
        sent = false;
      },
    });
  } catch {
    lost();
  }

  return (key: string, sealed: string) => {
    if (!pending || pending.key !== key || sealed.length > 1500) return finish("expired");
    const challenge = pending;
    pending = undefined;
    let plain: Uint8Array | null = null;
    try {
      plain = openSealed(challenge.secret, Buffer.from(sealed, "base64"));
      if (!plain || plain.length === 0 || plain.length > 1024 || plain.includes(0)) return finish("expired");
      sent = true;
      clearTimeout(timer);
      timer = setTimeout(lost, 8_000);
      const password = Buffer.from(plain.buffer, plain.byteOffset, plain.length);
      challenge.next({ type: "password", username: address.user, password: password as unknown as string });
    } catch {
      lost();
    } finally {
      plain?.fill(0);
      challenge.secret.fill(0);
    }
  };
}

export function main(dial = connect): Promise<number> {
  return new Promise((resolve) => {
    let answer: ReturnType<typeof connect> | undefined;
    const timeout = setTimeout(() => resolve(1), 100_000);
    process.once("disconnect", () => resolve(1));
    process.on("message", (message: { address: MacAddress; pairing: boolean; key: string; sealed: string }) => {
      if (answer) return answer(message.key, message.sealed);
      if (!validAddress(message.address)) return resolve(1);
      answer = dial(message.address, message.pairing, (reply) => {
        process.send!(reply, () => {
          if (!("key" in reply)) {
            clearTimeout(timeout);
            resolve(0);
          }
        });
      });
    });
  });
}
