// The App Store submission's choices (.github/release/app-store.ts): which version to prepare, what the new version
// takes over from the live one, and which countries to switch.
import { expect, test } from "bun:test";
import { editable, itemsOf, live, missing, pending, REVIEW_FIELDS, shown, territoryChanges, versionOf, type Version } from "../../.github/release/app-store.ts";

const v = (versionString: string, state: string): Version => ({ id: versionString, versionString, state, releaseType: "MANUAL", createdDate: "" });

test("the version to prepare is the editable one, beside the live one", () => {
  const list = [v("0.9.300", "PREPARE_FOR_SUBMISSION"), v("0.1.0", "READY_FOR_SALE")];
  expect(editable(list)?.versionString).toBe("0.9.300");
  expect(live(list)?.versionString).toBe("0.1.0");
  expect(pending(list)).toBeUndefined();
  expect(editable([v("0.1.0", "READY_FOR_SALE")])).toBeUndefined();
  expect(editable([v("0.9.1", "REJECTED")])?.versionString).toBe("0.9.1");
  expect(pending([v("0.9.2", "WAITING_FOR_REVIEW"), v("0.1.0", "READY_FOR_SALE")])?.versionString).toBe("0.9.2");
});

test("a version reads its state and build", () => {
  const r = { id: "1", type: "appStoreVersions", attributes: { versionString: "0.9.3", appStoreState: "PREPARE_FOR_SUBMISSION" }, relationships: { build: { data: { id: "b", type: "builds" } } } };
  expect(versionOf(r)).toMatchObject({ versionString: "0.9.3", state: "PREPARE_FOR_SUBMISSION", build: "b" });
});

test("only empty fields are taken from the live version", () => {
  const was = { demoAccountName: "appreview@fleetd.dev", demoAccountPassword: "x", notes: "old", contactPhone: "" };
  expect(missing(REVIEW_FIELDS, { notes: "new", demoAccountName: "" }, was)).toEqual({ demoAccountName: "appreview@fleetd.dev", demoAccountPassword: "x" });
  expect(missing(REVIEW_FIELDS, undefined, undefined)).toEqual({});
});

test("every country is on but France and mainland China", () => {
  const list = [
    { id: "1", territory: "USA", available: true },
    { id: "2", territory: "FRA", available: true },
    { id: "3", territory: "CHN", available: false },
    { id: "4", territory: "DEU", available: false },
  ];
  expect(territoryChanges(list)).toEqual([
    { id: "2", territory: "FRA", available: false },
    { id: "4", territory: "DEU", available: true },
  ]);
});

test("a version added to a review submission not yet sent is reused, not made again", () => {
  const list = [v("0.9.300", "READY_FOR_REVIEW"), v("0.1.0", "READY_FOR_SALE")];
  expect(editable(list)?.versionString).toBe("0.9.300");
  expect(pending(list)).toBeUndefined();
});

test("the unsent submission's items holding the version are the ones taken out before it changes", () => {
  const item = (id: string, version: string) => ({ id, type: "reviewSubmissionItems", relationships: { appStoreVersion: { data: { id: version, type: "appStoreVersions" } } } });
  const items = [item("i1", "v2"), item("i2", "v1"), { id: "i3", type: "reviewSubmissionItems", relationships: { appStoreVersion: { data: null } } }];
  expect(itemsOf(items, "v2").map((i) => i.id)).toEqual(["i1"]);
  expect(itemsOf(items, "v9")).toEqual([]);
});

test("the review details print which are filled, never the contact, the demo sign-in or the notes", () => {
  const line = shown({ contactFirstName: "Ada", contactLastName: "Example", contactPhone: "+1 555 0100", contactEmail: "ada@example.com", demoAccountName: "demo@example.com", demoAccountPassword: "123456", demoAccountRequired: true, notes: "" });
  for (const value of ["Ada", "Example", "555", "ada@example.com", "demo@example.com", "123456"]) expect(line).not.toContain(value);
  expect(line).toContain("contactPhone: (set)");
  expect(line).toContain("notes: (empty)");
  expect(line).toContain("demoAccountRequired: true");
});
