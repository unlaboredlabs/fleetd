// A proposed bot's card outlives its answer: it never folds into a line, and the chats list stops saying it waits.
import { describe, expect, it } from "vitest";
import propose from "../../../../fixtures/inline/propose.json";
import type { ChatMessage } from "../../../shared/contracts";
import { lineOf } from "../shell/latest";
import { requestLabel } from "./systemLines";

const message = (requestId: string, state?: string): ChatMessage => {
  const item = propose.items.find((x) => x.requestId === requestId);
  if (item === undefined) throw new Error(`no item ${requestId}`);
  return { author: "lead", text: "", item: { ...item, state: state ?? item.state } } as unknown as ChatMessage;
};
const command = { author: "lead", text: "", item: { kind: "command_approval", requestId: "Q1", machineId: "devbox", state: "denied" } } as unknown as ChatMessage;

describe("a proposed bot's card in the chat", () => {
  it("stays a card once answered, where any other request folds into a line", () => {
    for (const id of ["Q61", "Q63", "Q66", "Q67", "Q70"]) expect(requestLabel(message(id))).toBeUndefined();
    expect(requestLabel(command)?.kind).toBe("request");
    // On a workspace of several, nor does one a person answered: its own line says who, and to what.
    expect(requestLabel({ ...command, item: { ...command.item, byPerson: { personId: "p_ada", name: "Ada" } } } as ChatMessage)).toBeUndefined();
  });

  it("asks in the chats list while it waits, and says how it went after", () => {
    expect(lineOf(message("Q61"))).toBe("Asks for your approval");
    expect(lineOf(message("Q61", "approved"))).toBe("Creating: Garden");
    expect(lineOf(message("Q61", "ran"))).toBe("Created: Garden");
    expect(lineOf(message("Q61", "failed"))).toBe("Not created: Garden");
    expect(lineOf(message("Q67"))).toBe("Declined: Scratch");
  });

  it("leaves the chats list's line to the message before once any other request is answered", () => {
    expect(lineOf({ ...command, item: { ...command.item, state: "open" } } as ChatMessage)).toBe("Asks for your approval");
    expect(lineOf(command)).toBeNull();
  });
});
