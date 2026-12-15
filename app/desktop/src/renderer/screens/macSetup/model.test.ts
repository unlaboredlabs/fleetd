// Set up this Mac for agents' steps (model.ts): the code, a replace to confirm, the join, the grants, the Test.
import { describe, expect, it } from "vitest";
import type { MacFound } from "../../../shared/macSetup";
import { initial, reduce, type Event, type State } from "./model";
import { machineChecks, paneFor, remoteFix } from "./checks";

const FOUND: MacFound = { hubUrl: "http://devbox:4790", hubName: "devbox", machineId: "mac", existing: false, here: { kind: "none" } };
const run = (events: Event[], from: State = initial): State => events.reduce(reduce, from);
const typed = (code: string): Event => ({ type: "code", value: code });

it("isolates this Mac’s checks, leaves restart to the notice, and never executes a check’s command", () => {
  const rows = machineChecks(["mac/mac_login", "mac/mac_developer", "another/mac_tools", "mac/online"].map((id) => ({
    id, scope: "machine", machineId: id.slice(0, id.indexOf("/")), status: "fail", message: "Fix", fix: { kind: "manual", label: "Try", command: "untrusted input" },
  })), "mac");
  expect(rows.map((row) => row.id)).toEqual(["developer"]);
  const pane = rows[0] && paneFor(rows[0]);
  expect(pane).toBe("developer");
  expect(pane && remoteFix(pane)).toMatchObject({ command: 'sudo /usr/sbin/DevToolsSecurity -enable && sudo /usr/sbin/dseditgroup -o edit -a "$(id -un)" -t user _developer' });
  expect(paneFor({ id: "ios_runtime", state: "warn", message: "Waiting for Xcode" })).toBeUndefined();
  expect(paneFor({ id: "cocoapods", state: "warn", message: "Missing", command: "https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh" })).toBe("homebrew");
  expect(paneFor({ id: "cocoapods", state: "warn", message: "Missing", command: "/opt/homebrew/bin/brew install cocoapods" })).toBe("cocoapods");
  expect(remoteFix("xcode", "sudo xcode-select -s '/Applications/Xcode 26.app/Contents/Developer'")).toEqual({ command: "sudo xcode-select -s '/Applications/Xcode 26.app/Contents/Developer'" });
  expect(remoteFix("xcode", "sudo xcode-select -s '/Applications/Xcode.app/Contents/Developer'; other")).toEqual({ command: "open -a Xcode" });
  expect(remoteFix("xcode", "sudo xcodebuild -license accept")).toEqual({ command: "sudo xcodebuild -license && sudo xcodebuild -runFirstLaunch" });
});

describe("replacing a node", () => {
  it("asks first when this Mac's node or the hub's machine of that name is replaced; Cancel goes back to the code", () => {
    const mine = { ...FOUND, here: { kind: "node" as const, machineId: "studio", hub: "http://other:4790" } };
    const asked = run([typed("123456"), { type: "submit" }, { type: "redeemed", outcome: { ok: true, found: mine } }]);
    expect(asked).toMatchObject({ step: "confirm", replaces: "studio" });
    expect(reduce(asked, { type: "confirm" })).toEqual({ step: "join", found: mine });
    expect(reduce(asked, { type: "startOver" })).toEqual(initial);
    const theirs = run([typed("123456"), { type: "submit" }, { type: "redeemed", outcome: { ok: true, found: { ...FOUND, existing: true } } }]);
    expect(theirs).toMatchObject({ step: "confirm", replaces: "mac" });
  });
});

describe("joining", () => {
  const joining = run([typed("123456"), { type: "submit" }, { type: "redeemed", outcome: { ok: true, found: FOUND } }]);

  it("tries the same code again only when it failed before the token was spent", () => {
    const early = reduce(joining, { type: "join", join: { state: "failed", steps: [], failure: { message: "Couldn't download fleetd" }, retry: true }, at: 0 });
    expect(reduce(early, { type: "retry" })).toEqual({ step: "join", found: FOUND });
    const late = reduce(joining, { type: "join", join: { state: "failed", steps: [], failure: { message: "No GUI login." } }, at: 0 });
    expect(reduce(late, { type: "retry" })).toBe(late);
    expect(reduce(late, { type: "startOver", failure: { message: "No GUI login." } })).toMatchObject({ step: "code", failure: { message: "No GUI login." } });
  });
});
