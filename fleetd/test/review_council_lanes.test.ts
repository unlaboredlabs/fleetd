import { expect, test } from "bun:test";
import { slots } from "../src/hub/slots/index.ts";
import { tasksKit } from "./tasks-kit.ts";

test("tasks placement: off-Claude accounts (google:*, openai:*) are never hostable on hosted sandboxes", async () => {
  const k = tasksKit();
  const seen: { holder: string; hostable: boolean | undefined }[] = [];
  const board = slots(k.hub);
  const origAcquire = board.acquire.bind(board);
  board.acquire = (req) => {
    seen.push({ holder: req.holder, hostable: req.hostable });
    return origAcquire(req);
  };
  let account: string | undefined = "google:hub";
  k.ports.claudeAccountKey = (() => account) as unknown as typeof k.ports.claudeAccountKey;

  await k.spawn("Review on Google");
  account = "openai:hub";
  await k.spawn("Review on OpenAI");
  account = "acct-claude-1";
  await k.spawn("Review on Claude");

  expect(seen).toEqual([
    { holder: "T1", hostable: false },
    { holder: "T2", hostable: false },
    { holder: "T3", hostable: true },
  ]);
  k.hub.shutdown.abort();
});
