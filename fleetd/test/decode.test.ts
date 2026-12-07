import { expect, test } from "bun:test";
import { DecodeError, decodeInput } from "../src/hub/api/decode.ts";
import { TOOLS } from "../src/hub/api/tool_roles.ts";

const detail = (tool: string, input: unknown) => {
  try {
    decodeInput(tool, input);
  } catch (error) {
    if (error instanceof DecodeError) return error.message;
    throw error;
  }
  return "decoded";
};

test("every tool's input schema compiles and decodes or refuses {} in serde's words", () => {
  for (const name of Object.keys(TOOLS)) {
    const out = detail(name, {});
    expect(out === "decoded" || /^(missing field|invalid type|expected|unknown variant|data did not match)/.test(out)).toBe(true);
  }
});

test("defaults fill in, bounds and patterns refuse, unnamed fields drop", () => {
  expect(decodeInput("events_wait", {})).toEqual({ timeoutSec: 50 });
  expect(decodeInput("events_wait", { cursor: 4, extra: true, machineId: null })).toEqual({ cursor: 4, timeoutSec: 50 });
  expect(detail("events_wait", { timeoutSec: 51 })).toBe("expected an integer between 0 and 50");
  expect(detail("events_wait", { timeoutSec: 1.5 })).toBe("invalid type: floating point `1.5`, expected i64");
  expect(detail("events_wait", { machineId: "Dev Box" })).toBe('expected a string matching ^[a-z0-9-]{1,32}$, got "Dev Box"');
  expect(detail("events_wait", { types: ["machine.online", 3] })).toBe("invalid type: integer `3`, expected a string");
  expect(detail("events_list", {})).toBe("missing field `projectRef`");
  expect(detail("events_list", { projectRef: { machineId: "devbox" } })).toBe("missing field `projectId`");
  expect(detail("events_list", { projectRef: "devbox" })).toBe('invalid type: string "devbox", expected struct ProjectRef');
  expect(decodeInput("events_list", { projectRef: { machineId: "devbox", projectId: "p1" } })).toEqual({
    projectRef: { machineId: "devbox", projectId: "p1" },
    limit: 50,
  });
  const ref = { machineId: "devbox", projectId: "p1" };
  expect(detail("sidebar_order_set", { order: [ref, ref] })).toBe("expected unique items");
});

