import { describe, expect, it } from "vitest";
import { IPC } from "../shared/channels";
import { parseRequest } from "../shared/ipc";

describe("menu state", () => {

  it("takes only known menu command ids from the page", () => {
    expect(parseRequest(IPC.appMenuState, [["project.next", "go:time"]]).ok).toBe(true);
    expect(parseRequest(IPC.appMenuState, [["project.next", "rm -rf"]]).ok).toBe(false);
    expect(parseRequest(IPC.appMenuState, ["project.next"]).ok).toBe(false);
  });
});
