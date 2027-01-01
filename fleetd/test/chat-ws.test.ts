// The /app `chat` subscription and its `chat_delta` frames.
import { afterAll, expect, test } from "bun:test";
import { start } from "../src/hub/chat/loops.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { FakeApp } from "../fakes/app.ts";
import { hubHome, insertKey } from "./helpers.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
start(hub);
const server = serve(hub, tools, 0);
const url = `ws://127.0.0.1:${server.port}/app`;
afterAll(async () => {
  hub.shutdown.abort();
  await stop(server);
  hub.db.close();
  home.done();
});

const project = { machineId: "lab-a", projectId: "p1" };

test("a key without read on the machine is refused", async () => {
  const key = insertKey(hub.db, [{ role: "read", machines: ["lab-b"] }], "narrow");
  const app = new FakeApp(url);
  await app.send({ t: "auth", key });
  await app.tag("ready");
  await app.send({ t: "chat", project });
  expect(await app.tag("error")).toMatchObject({ code: "forbidden", message: "This key has no read grant on machine lab-a." });
  app.close();
});
