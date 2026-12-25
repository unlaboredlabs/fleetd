import { expect, it } from "vitest";
import { inviteLine, inviteTitle, inviteWorkspace, readPairLink, type InviteLook } from "./pairing";

const invite: InviteLook = { state: "open", person: "Max", role: "member", own: false, invitedBy: "Ada", workspace: "Lantern Workshop" };

it("says who invited them, to what and as what", () => {
  expect(inviteTitle(invite)).toBe("Ada invited you to Lantern Workshop as a member");
  expect(inviteTitle({ ...invite, role: "admin" })).toBe("Ada invited you to Lantern Workshop as an admin");
  expect(inviteTitle({ ...invite, workspace: undefined })).toBe("Ada invited you to their workspace as a member");
  expect(inviteTitle({ ...invite, invitedBy: undefined })).toBe("You're invited to Lantern Workshop as a member");
});

it("says why an invite no longer works, and whom to ask", () => {
  expect([inviteTitle({ ...invite, state: "used" }), inviteLine({ ...invite, state: "used" })]).toEqual(["This invite was already used", "Ask Ada for a new one."]);
  expect(inviteTitle({ ...invite, state: "expired" })).toBe("This invite has expired");
  expect(inviteTitle({ ...invite, state: "revoked" })).toBe("This invite was taken back");
});

it("reads a whole invite link, and nothing that isn't one", () => {
  expect(readPairLink(" fleetd://pair?hub=http%3A%2F%2F100.64.0.1%3A4790&code=ABCD-2345 ")).toEqual({ hub: "http://100.64.0.1:4790", code: "ABCD-2345" });
  expect(readPairLink("fleetd://pair?hub=http%3A%2F%2F100.64.0.1%3A4790")).toBeNull();
  expect(readPairLink("http://100.64.0.1:4790")).toBeNull();
});

it("never tells someone else the workspace by an address or the app's stand-in for a name", () => {
  expect(["Lantern Workshop", "Workspace", "127.0.0.1", "localhost", " "].map(inviteWorkspace)).toEqual(["Lantern Workshop", undefined, undefined, undefined, undefined]);
});
