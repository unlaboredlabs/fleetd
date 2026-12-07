import { expect, test } from "bun:test";
import { aProject, BY_KEY, BY_PROJECT, BY_THREAD } from "../src/hub/project_lead/erase_tables.ts";

test("erasing a bot never takes a hub-wide key as a bot's, and each table is listed once", () => {
  expect(() => aProject({ machineId: "", projectId: "p" })).toThrow("nothing was erased");
  expect(() => aProject({ machineId: "m", projectId: "p" })).not.toThrow();
  const all = [...BY_PROJECT, ...BY_THREAD, ...BY_KEY];
  expect(new Set(all).size).toBe(all.length);
});
