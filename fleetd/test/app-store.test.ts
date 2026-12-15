import { expect, test } from "bun:test";
import { shown } from "../../.github/release/app-store.ts";

test("the review details print which are filled, never the contact, the demo sign-in or the notes", () => {
  const line = shown({ contactFirstName: "Ada", contactLastName: "Example", contactPhone: "+1 555 0100", contactEmail: "ada@example.com", demoAccountName: "demo@example.com", demoAccountPassword: "123456", demoAccountRequired: true, notes: "" });
  for (const value of ["Ada", "Example", "555", "ada@example.com", "demo@example.com", "123456"]) expect(line).not.toContain(value);
  expect(line).toContain("contactPhone: (set)");
  expect(line).toContain("notes: (empty)");
  expect(line).toContain("demoAccountRequired: true");
});
