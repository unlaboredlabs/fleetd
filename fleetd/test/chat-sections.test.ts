import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { register as apiTools } from "../src/hub/api/tools.ts";
import { eventFor } from "../src/hub/app_ws/visible.ts";
import { register as sectionTools } from "../src/hub/chat_sections/tools.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AgentKeyInfo, ChatSection, HubEvent, ProjectRef, ProjectSummary } from "../src/shared/contracts.ts";

const ref = (projectId: string, machineId = "devbox"): ProjectRef => ({ machineId, projectId });

function setup() {
  const hub = new Hub({ home: "/nonexistent", listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), { now: () => Date.now() });
  const tools = new Registry();
  apiTools(tools);
  sectionTools(tools);
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_adaadaad', 'Ada', 'owner', 1), ('p_bobobobo', 'Bo', 'member', 2)");
  const projects = (machineId: string, ids: string[]) =>
    store(hub).projectsUpsertMany(
      machineId,
      ids.map(
        (projectId) =>
          ({
            machineId,
            projectId,
            title: projectId,
            workspaceRoot: `/srv/${projectId}`,
            lastActivityAt: "2026-11-09T10:00:00.000Z",
            threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
          }) as unknown as ProjectSummary,
      ),
    );
  projects("devbox", ["shop", "site", "docs", "notes"]);
  projects("laptop", ["shop"]);
  const key = (person: string | undefined, grants: AgentKeyInfo["grants"] = [{ role: "admin", machines: "*" }]): AgentKeyInfo => ({
    keyId: `k_${person ?? "agent"}`,
    name: person ?? "agent",
    prefix: "fld_aaaaaa",
    grants,
    createdAt: "2026-11-08T00:00:00.000Z",
    ...(person ? { kind: "human" as const, person: { personId: person, name: person } } : {}),
  });
  const get = async (caller: AgentKeyInfo) => ok(await tools.call(hub, caller, "chat_sections_get", {})).sections as ChatSection[];
  const set = (caller: AgentKeyInfo, sections: unknown) => tools.call(hub, caller, "chat_sections_set", { sections });
  return { hub, tools, key, get, set, ada: key("p_adaadaad"), bo: key("p_bobobobo") };
}

const ok = (r: { output: unknown } | { error: unknown }) => {
  if (!("output" in r)) throw new Error(JSON.stringify(r.error));
  return r.output as Record<string, unknown>;
};

const refusal = (r: { output: unknown } | { error: unknown }) => {
  if (!("error" in r)) throw new Error(`not refused: ${JSON.stringify(r.output)}`);
  const error = r.error as { kind: string; error?: { code: string; message: string }; message?: string };
  return error.kind === "tool" ? `${error.error!.code}: ${error.error!.message}` : `${error.kind}: ${error.message}`;
};

test("only a person keeps sections: an agent's key reads none and is refused a set", async () => {
  const { hub, tools, key, get, set, ada } = setup();
  const sections = [{ id: "s1", name: "Work", chats: [ref("shop")] }];
  ok(await set(ada, sections));
  const agent = key(undefined);
  expect(await get(agent)).toEqual([]);
  expect(refusal(await set(agent, sections))).toBe("forbidden: Only a person keeps chat sections, from one of their own devices.");
  // A removed person's device is nobody's.
  hub.db.conn.run("UPDATE people SET removed_ms = 5 WHERE person_id = 'p_adaadaad'");
  expect(await get(ada)).toEqual([]);
  expect(refusal(await tools.call(hub, ada, "chat_sections_set", { sections }))).toStartWith("forbidden: Only a person keeps chat sections");
});

test("a set announces chat.sections to that person's devices only", async () => {
  const { hub, tools, key, set, ada, bo } = setup();
  ok(await set(ada, [{ id: "s1", name: "Work", chats: [ref("shop")] }]));
  const adaSees = ok(await tools.call(hub, ada, "events_wait", { cursor: 0, timeoutSec: 0 }));
  expect(adaSees.events).toMatchObject([{ type: "chat.sections", data: { personId: "p_adaadaad" } }]);
  const event = (adaSees.events as HubEvent[])[0]!;

  // Neither another person's device nor an agent's key gets it, by events_wait, events_list or the app's stream.
  for (const other of [bo, key(undefined)]) {
    const sees = ok(await tools.call(hub, other, "events_wait", { cursor: 0, timeoutSec: 0 }));
    expect(sees.events).toEqual([]);
    expect(sees.cursor).toBe(1);
    expect(eventFor(hub, other, event)).toBeUndefined();
  }
  expect(eventFor(hub, ada, event)).toEqual(event);
  // A second device of Ada's is hers too.
  expect(eventFor(hub, { ...ada, keyId: "k_phone" }, event)).toEqual(event);

  // A refused set announces nothing.
  refusal(await set(ada, [{ id: "s1", name: "", chats: [ref("shop")] }]));
  expect(ok(await tools.call(hub, ada, "events_wait", { cursor: 1, timeoutSec: 0 })).events).toEqual([]);
});

test("a chat on a machine the key can't read is left out, not refused", async () => {
  const { hub, key, get, set, ada, bo } = setup();
  const sections = [
    { id: "s1", name: "Work", chats: [ref("shop"), ref("notes")] },
    { id: "s2", name: "Laptop", chats: [ref("shop", "laptop")] },
  ];
  // Every project is everyone's on the hub (D491): a former Only me project of Ada's is in Bo's sections too.
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, only_me, owner_person) VALUES ('devbox', 'notes', 1, 'p_adaadaad')");
  ok(await set(bo, sections));
  expect(await get(bo)).toEqual(sections);
  expect(ok(await set(ada, sections)).sections).toEqual(sections);

  // A device that reads only devbox keeps nothing of another machine's chats.
  const narrow = key("p_bobobobo", [{ role: "operate", machines: ["devbox"] }]);
  expect(ok(await set(narrow, sections)).sections).toEqual([sections[0]!]);
});

test("Hidden, where the apps keep a person's hidden bots, may share its name with a section of theirs", async () => {
  const { get, set, ada } = setup();
  const sections = [
    { id: "s1", name: "Hidden", chats: [ref("shop")] },
    { id: "~hidden", name: "Hidden", chats: [ref("site")] },
  ];
  ok(await set(ada, sections));
  expect(await get(ada)).toEqual(sections);
  // Two of the person's own of one name are still refused.
  expect(refusal(await set(ada, [...sections, { id: "s2", name: "Hidden", chats: [ref("docs")] }]))).toStartWith("invalid: Two sections are named “Hidden”.");
});
