// GitCafe's and Origin's return after an admin installs the workspace's app there (hub/mcp_oauth/callback.ts): the hub
// shows the installation's id to paste in fleetd and does nothing with it.
import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { oauthCallback } from "../src/hub/mcp_oauth/callback.ts";
import { returnPageFor, returnResponse, returnState } from "../src/shared/oauth_return.ts";
import { memoryHubDb } from "./helpers.ts";

const HUB = "http://devbox:4790";
const back = async (query: string) => {
  const hub = new Hub({ home: process.env.TMPDIR ?? ".", listen: { host: "127.0.0.1", port: 0 }, url: HUB }, memoryHubDb(), { now: () => 0 });
  const res = (await oauthCallback(new Request(`${HUB}/oauth/callback${query}`), { hub } as never))!;
  return { status: res.status, text: await res.text() };
};

test("an install that comes back through the return page shows its id, with a state or without one", async () => {
  const state = returnState("n0nceN0nceN0nceN0nce", HUB);
  const sent = returnResponse(`${returnPageFor(HUB)}?installation_id=inst_cafe1&org=acme&state=${state}`);
  expect(sent.status).toBe(302);
  for (const query of [new URL(sent.headers.get("location")!).search, "?installation_id=inst_cafe1"]) {
    const { status, text } = await back(query);
    expect(status).toBe(200);
    expect(text).toContain("paste it in fleetd, where you started: inst_cafe1</p>");
  }
});

test("an id that couldn't be one is not shown", async () => {
  const { status, text } = await back(`?installation_id=${encodeURIComponent("<b>call this number</b>")}`);
  expect(status).toBe(400);
  expect(text).not.toContain("call this number");
});
