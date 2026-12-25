import { describe, expect, it } from "vitest";
import { IPC } from "./channels";
import { MAX_CALL_INPUT_BYTES, MAX_CALL_INPUT_DEPTH, MAX_CALL_INPUT_NODES, parseRequest } from "./ipc";
import { UP_LAST_PIECE_BYTES } from "./transfer";

describe("parseRequest", () => {
  it("takes the address bar's inputs to a page, and nothing more on them", () => {
    const input = (i: unknown) => parseRequest(IPC.hubInput, ["hub", "B00000000000000000000000000000001", i]).ok;
    expect(input({ kind: "navigate", url: "https://example.com/" })).toBe(true);
    for (const kind of ["back", "forward", "reload"]) expect(input({ kind })).toBe(true);
    expect(input({ kind: "navigate", url: "" })).toBe(false);
    expect(input({ kind: "navigate", url: `https://example.com/${"x".repeat(2048)}` })).toBe(false);
    expect(input({ kind: "back", url: "https://example.com/" })).toBe(false);
  });

  it("lets the Mac setup window open each place it names, Xcode's App Store page included, and no other", () => {
    for (const pane of ["accessibility", "screen_recording", "app_store"]) expect(parseRequest(IPC.macSetupPane, [pane]).ok, pane).toBe(true);
    expect(parseRequest(IPC.macSetupPane, ["https://example.com"]).ok).toBe(false);
  });

  it("refuses tool names that aren't MCP tool names", () => {
    for (const tool of ["", "Fleetd", "a b", "x".repeat(65), "../x"]) {
      expect(parseRequest(IPC.hubCall, ["hub", { tool, input: {} }]).ok).toBe(false);
    }
  });

  it("refuses inputs that aren't plain JSON", () => {
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: { when: new Date() } }]).ok).toBe(false);
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: Number.NaN }]).ok).toBe(false);
  });

  it("caps a call's input in size and depth", () => {
    const call = (input: unknown) => parseRequest(IPC.hubCall, ["hub", { tool: "x", input }]).ok;
    expect(call("y".repeat(MAX_CALL_INPUT_BYTES - 2))).toBe(true);
    expect(call("y".repeat(MAX_CALL_INPUT_BYTES))).toBe(false);
    // A file's largest last piece, as base64, is a call.
    expect(call({ name: "a.jpg", mime: "image/jpeg", uploadId: `U${"0".repeat(32)}`, dataB64: "A".repeat(Math.ceil(UP_LAST_PIECE_BYTES.desktop / 3) * 4) })).toBe(true);
    const nest = (depth: number): unknown => {
      let value: unknown = 1;
      for (let i = 0; i < depth; i++) value = { a: value };
      return value;
    };
    expect(call(nest(MAX_CALL_INPUT_DEPTH))).toBe(true);
    expect(call(nest(MAX_CALL_INPUT_DEPTH + 1))).toBe(false);
    // Far past any recursion limit: refused, not a stack overflow.
    expect(call(nest(200_000))).toBe(false);
  });

  it("refuses shared and cyclic references at once, so a few hundred bytes can't expand exponentially", () => {
    const call = (input: unknown) => parseRequest(IPC.hubCall, ["hub", { tool: "x", input }]).ok;
    // The reviewer's input: x = [x, x], 60 times over.
    let x: unknown = [];
    for (let i = 0; i < 60; i++) x = [x, x];
    // A deeply shared DAG of objects.
    let dag: Record<string, unknown> = { leaf: "y".repeat(100) };
    for (let i = 0; i < 60; i++) dag = { a: dag, b: dag, c: [dag] };
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const started = performance.now();
    for (const input of [x, dag, cyclic, { left: dag, right: dag }]) expect(call(input)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
    // Equal but distinct objects are fine.
    expect(call({ left: { a: 1 }, right: { a: 1 } })).toBe(true);
  });

  it("caps the number of values, a single huge array included", () => {
    const call = (input: unknown) => parseRequest(IPC.hubCall, ["hub", { tool: "x", input }]).ok;
    expect(call(new Array<number>(MAX_CALL_INPUT_NODES - 1).fill(0))).toBe(true);
    expect(call(new Array<number>(MAX_CALL_INPUT_NODES).fill(0))).toBe(false);
    expect(call(new Array<number>(5_000_000).fill(0))).toBe(false);
  });

  it("refuses unknown fields, extra arguments and out-of-range timeouts", () => {
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: {}, id: "c1" }]).ok).toBe(false);
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: {} }, "extra"]).ok).toBe(false);
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: {}, timeoutMs: 0 }]).ok).toBe(false);
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: {}, timeoutMs: 1.5 }]).ok).toBe(false);
    // The longest wait the app asks for, Google's first sign-in on a machine (which may install agy), passes; past it doesn't.
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "machine_antigravity_login", input: { machineId: "lab" }, timeoutMs: 610_000 }]).ok).toBe(true);
    expect(parseRequest(IPC.hubCall, ["hub", { tool: "x", input: {}, timeoutMs: 610_001 }]).ok).toBe(false);
  });

  it("reads a drop only at an absolute path, and the folder picker takes nothing", () => {
    expect(parseRequest(IPC.projectsReadDrop, ["/home/dev/src/storefront"]).ok).toBe(true);
    expect(parseRequest(IPC.projectsReadDrop, ["C:\\src\\storefront"]).ok).toBe(true);
    for (const path of ["", "relative/path", "~/src", 42]) expect(parseRequest(IPC.projectsReadDrop, [path]).ok).toBe(false);
    expect(parseRequest(IPC.projectsPickFolder, []).ok).toBe(true);
    expect(parseRequest(IPC.projectsPickFolder, ["/etc"]).ok).toBe(false);
  });
});
