// A key limited to a list of machines (`fleetd workspace key create --machines …`) stays inside its list: it shares,
// renews and stops only its own machines' ports, and changes nothing that is the whole workspace's (Tailscale, where
// sign-ins come back to), whatever role it has on its machines.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ShareLinksListOutput, SharePortOutput, SignIns, TailnetState } from "../src/shared/contracts.ts";
import { people } from "../src/hub/people/store.ts";
import { refusal, testHub } from "./people-kit.ts";
import { addMachine, FakeLink } from "./screens_helpers.ts";

let t: ReturnType<typeof testHub>;
beforeEach(() => {
  t = testHub();
  t.hub.area("link", () => new FakeLink() as never);
  t.hub.area("tailnet.host", () => async () => ({ running: true, tailnet: "ada@example.com", device: "devbox.tail1234.ts.net", suffix: "tail1234.ts.net" }));
  addMachine(t.hub, "devbox");
  addMachine(t.hub, "lab-b");
  t.hub.db.conn.query("INSERT INTO share_link_settings (key, value) VALUES ('preview_url', 'https://preview.example.com')").run();
});
afterEach(() => t.hub.shutdown.abort());

const open = async () => (await t.call<ShareLinksListOutput>(t.device(), "share_links_list")).links.map((l) => `${l.machineId}:${l.port}`);

test("a person's key for one machine shares no port of another", async () => {
  const limited = t.device([{ role: "operate", machines: ["devbox"] }]);
  const refused = await refusal(t.call(limited, "share_port", { machineId: "lab-b", port: 5432 }));
  expect(refused.code).toBe("forbidden");
  expect(refused.message).toBe("This key has no operate grant on machine lab-b.");
  expect(await open()).toEqual([]);
  // Its own machine's it shares.
  const { link } = await t.call<SharePortOutput>(limited, "share_port", { machineId: "devbox", port: 5173 });
  expect(link.machineId).toBe("devbox");
  expect(await open()).toEqual(["devbox:5173"]);
});

test("a key for one machine neither renews nor stops another machine's link", async () => {
  const { link } = await t.call<SharePortOutput>(t.device(), "share_port", { machineId: "lab-b", port: 3000, minutes: 10 });
  for (const limited of [t.device([{ role: "operate", machines: ["devbox"] }]), t.agent([{ role: "admin", machines: ["devbox"] }])]) {
    expect((await refusal(t.call(limited, "share_link_renew", { name: link.name, minutes: 1440 }))).message).toBe("This key has no operate grant on machine lab-b.");
    expect((await refusal(t.call(limited, "share_link_revoke", { name: link.name }))).message).toBe("This key has no operate grant on machine lab-b.");
  }
  const still = (await t.call<ShareLinksListOutput>(t.device(), "share_links_list")).links;
  expect(still.map((l) => [l.name, l.expiresAt])).toEqual([[link.name, link.expiresAt]]);
  // A key for that machine does both.
  const theirs = t.device([{ role: "operate", machines: ["lab-b"] }]);
  await t.call(theirs, "share_link_renew", { name: link.name, minutes: 20 });
  await t.call(theirs, "share_link_revoke", { name: link.name });
  expect(await open()).toEqual([]);
});

test("admin on one machine doesn't change the workspace's Tailscale or sign-in settings", async () => {
  const everywhere = t.device();
  for (const limited of [t.device([{ role: "admin", machines: ["devbox"] }]), t.agent([{ role: "admin", machines: ["devbox"] }])]) {
    expect((await refusal(t.call(limited, "tailnet_connect"))).code).toBe("forbidden");
    expect((await t.call<TailnetState>(everywhere, "tailnet_get")).status).toBe("off");
    expect((await refusal(t.call(limited, "sign_ins_set", { returnPage: false }))).code).toBe("forbidden");
    expect((await t.call<SignIns>(everywhere, "sign_ins_get")).returnPage).toBe(true);
    expect((await refusal(t.call(limited, "https_address_add"))).message).toBe("Where sign-ins come back to is workspace-wide: it needs Admin on every machine.");
  }
  // Admin on every machine does, and one machine's admin doesn't undo it.
  expect((await t.call<TailnetState>(everywhere, "tailnet_connect")).status).toBe("connected");
  expect((await refusal(t.call(t.agent([{ role: "admin", machines: ["devbox"] }]), "tailnet_disconnect"))).message).toBe("Tailscale is workspace-wide: it needs Admin on every machine.");
  expect((await t.call<TailnetState>(everywhere, "tailnet_get")).status).toBe("connected");
  expect((await t.call<SignIns>(everywhere, "sign_ins_set", { returnPage: false })).returnPage).toBe(false);
  expect((await t.call<TailnetState>(everywhere, "tailnet_disconnect")).status).toBe("off");
});

test("an agent's key, admin on every machine, doesn't change where sign-ins come back to: an owner's or admin's device does", async () => {
  const agent = t.agent();
  const set = await refusal(t.call(agent, "sign_ins_set", { returnPage: false }));
  expect([set.code, set.message]).toEqual(["forbidden", "Only an owner's or admin's device changes where sign-ins come back to."]);
  expect((await refusal(t.call(agent, "https_address_add"))).message).toBe("Only an owner's or admin's device changes where sign-ins come back to.");
  expect((await t.call<SignIns>(agent, "sign_ins_get")).returnPage).toBe(true);
  // Nor does a member's device, whatever its key says.
  const member = people(t.hub).create("Bo", "member");
  expect((await refusal(t.call(t.device(undefined, member.personId), "sign_ins_set", { returnPage: false }))).code).toBe("forbidden");
  expect((await t.call<SignIns>(t.device(), "sign_ins_set", { returnPage: false })).returnPage).toBe(false);
});
