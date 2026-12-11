// A hosted session's shared port is never served on the node's own machine (`preview_serve`, ../../src/node/share/
// serve.ts): its server ran in the session's box, so once that box is gone a person's Restart says the preview stopped
// instead of running the agent's command here, outside its sandbox; and the hub's runner, which runs nothing on its
// machine, never answers for its own loopback.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useRunner } from "../../src/node/place/index.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig } from "./session-kit.ts";

let service: SessionService | undefined;
let home: ReturnType<typeof tempHome> | undefined;
afterEach(async () => {
  useRunner(undefined);
  await service?.shutdown();
  home?.done();
  service = undefined;
  home = undefined;
});

/** A free port on loopback: nothing listens there. */
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function node() {
  home = tempHome();
  const config = sessionConfig(home.dir);
  service = await SessionService.start(config);
  return { config, ...hubCalls(() => service!) };
}

test("a Restart of a hosted session's preview whose box is gone says it stopped, and runs nothing on this machine", async () => {
  const { config, call } = await node();
  // The session ran in a hosted box, now gone: only its record is left in its host folder.
  const dir = join(config.home, "hosts", "th9");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "place.json"), JSON.stringify({ kind: "hosted", boxId: "box-1", session: "th9", provider: "boat" }));
  const marker = join(home!.dir, "ran-here");
  const reply = await call("preview_serve", { thread: "th9", port: freePort(), start: true, command: `touch ${marker}`, cwd: home!.dir });
  expect(reply.result).toEqual({
    ok: { kind: "preview_serve", answering: false, why: "The agent's hosted computer has stopped, and its server with it: ask the agent to share it again." },
  });
  await Bun.sleep(300);
  expect(existsSync(marker)).toBe(false);
});

test("on the hub's runner, a hosted session's Restart runs nothing on this machine, and a link without a session isn't checked here", async () => {
  const { call } = await node();
  useRunner(() => "boat");
  const marker = join(home!.dir, "ran-here");
  const port = freePort();
  const reply = await call("preview_serve", { thread: "th8", port, start: true, command: `touch ${marker}`, cwd: home!.dir });
  expect(reply.result).toMatchObject({ ok: { kind: "preview_serve", answering: false } });
  await Bun.sleep(300);
  expect(existsSync(marker)).toBe(false);
  // The runner's own loopback is not where any link's server is: it can't say.
  expect("ok" in (await call("preview_serve", { port })).result).toBe(false);
});
