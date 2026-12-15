import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { tempHome } from "../helpers.ts";
import { BIN, cleanEnv, freePort, run } from "./kit.ts";

setDefaultTimeout(90_000);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

/** A throwaway user with a fleet of its own under FLEETD_HOME, and the address its hub listens on. */
function fleet() {
  const home = tempHome();
  cleanups.push(home.done);
  for (const sub of ["user", "xdg", "bin"]) mkdirSync(join(home.dir, sub));
  const path = (sub: string) => join(home.dir, sub);
  const env = (more: Record<string, string> = {}) =>
    cleanEnv({ HOME: path("user"), XDG_CONFIG_HOME: path("xdg"), FLEETD_HOME: path("fleet"), ...more });
  return { env, listen: `127.0.0.1:${freePort()}` };
}

/** `fleetd init --no-service`, then its hub, up and listening; killed when the test ends. */
async function hub(f: ReturnType<typeof fleet>) {
  const init = await run([BIN!, "init", "--no-service", "--listen", f.listen], f.env());
  expect(init.code, init.stderr).toBe(0);
  const child = Bun.spawn([BIN!, "hub", "start", "--listen", f.listen], { env: f.env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => child.kill("SIGKILL"));
  const [host, port] = f.listen.split(":");
  const deadline = Date.now() + 60_000;
  while (!(await listening(host!, Number(port)))) {
    expect(child.exitCode, "the hub exited").toBeNull();
    expect(Date.now() < deadline, "the hub never listened").toBe(true);
    await Bun.sleep(50);
  }
  return child;
}

const listening = (host: string, port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, host, () => (socket.end(), done(true)));
    socket.on("error", () => done(false));
  });

test.skipIf(!BIN || process.platform !== "linux")("the hub keeps SIGPIPE ignored", async () => {
  const f = fleet();
  const child = await hub(f);
  const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
  const mask = BigInt(`0x${status.match(/^SigIgn:\s*([0-9a-f]+)$/m)![1]}`);
  const SIGPIPE = 13n;
  expect(mask & (1n << (SIGPIPE - 1n)), status).not.toBe(0n);
});
