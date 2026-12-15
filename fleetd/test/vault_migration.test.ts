import { expect, test } from "bun:test";
import { HubDb } from "../src/hub/store/db.ts";

const ID = (n: number) => `V${n.toString(16).padStart(32, "0")}`;

function item(db: HubDb, fields: Record<string, unknown>): void {
  const row = {
    item_id: ID(1),
    kind: "login",
    scope: "person",
    person_id: "p_abcdefgh",
    machine_id: null,
    project_id: null,
    workstream_id: null,
    env_name: null,
    label: "Example",
    meta: '{"source":{"kind":"typed"}}',
    sealed: new Uint8Array([1]),
    key_id: "k1",
    version: 1,
    created_ms: 1,
    created_by: "human:test",
    updated_ms: 1,
    updated_by: "human:test",
    deleted_ms: null,
    ...fields,
  };
  const names = Object.keys(row);
  db.conn
    .query(`INSERT INTO vault_items (${names.join(", ")}) VALUES (${names.map((n) => `$${n}`).join(", ")})`)
    .run(Object.fromEntries(names.map((n) => [n, row[n as keyof typeof row]])) as never);
}

test("each scope takes only its own ids, and a variable only its own name", () => {
  const db = HubDb.memory();
  const ok: Record<string, unknown>[] = [
    {},
    { item_id: ID(2), kind: "card", scope: "hub", person_id: "p_abcdefgh" },
    { item_id: ID(3), kind: "env", scope: "project", machine_id: "devbox", project_id: "p1", env_name: "API_URL" },
    {
      item_id: ID(4),
      kind: "env",
      scope: "order",
      machine_id: "devbox",
      project_id: "p1",
      workstream_id: "W7",
      env_name: "API_URL",
    },
  ];
  for (const fields of ok) item(db, fields);
  const refused: Record<string, unknown>[] = [
    { item_id: ID(10), kind: "secret" },
    { item_id: ID(11), person_id: null },
    { item_id: ID(12), machine_id: "devbox" },
    { item_id: ID(13), kind: "env", scope: "hub", env_name: "API_URL" },
    { item_id: ID(14), kind: "login", scope: "order", machine_id: "devbox", project_id: "p1", workstream_id: "W7" },
    { item_id: ID(15), kind: "env", scope: "order", machine_id: "devbox", project_id: "p1", env_name: "X" },
    { item_id: ID(16), kind: "env", scope: "project", machine_id: "devbox", project_id: "p1" },
    { item_id: ID(17), kind: "login", env_name: "X" },
    { item_id: ID(18), scope: "project", machine_id: "devbox", project_id: "p1", workstream_id: "W7" },
  ];
  for (const fields of refused) expect(() => item(db, fields), JSON.stringify(fields)).toThrow();
  db.close();
});
