import { expect, it } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { MAIL_PROMPT, mailDraft, mailInput, mailOf, mailProblems, mailState, mailUpdate, runMailWord, senders, senderWord, whichWord } from "./mailModel";

const BOT = { machineId: "devbox", projectId: "storefront" };
const row = (over: Partial<Automation>) => ({ automationId: "au_1", name: "New mail", prompt: MAIL_PROMPT, mail: { account: "google" }, ...over }) as Automation;

it("starts on the bot's first account and the primary inbox", () => {
  expect(mailInput(mailDraft(undefined, [{ name: "google" }, { name: "google-2" }]), BOT, "r1")).toEqual({ projectRef: BOT, name: "New mail", prompt: MAIL_PROMPT, mail: { account: "google" }, clientRequestId: "r1" });
});

it("reads senders as they are pasted, and keeps only the filter that is picked", () => {
  expect(senders("anna@example.com, example.org;\n bob@example.com ")).toEqual(["anna@example.com", "example.org", "bob@example.com"]);
  const d = { ...mailDraft(undefined, [{ name: "google" }]), from: "anna@example.com", search: " label:invoices " };
  expect(mailOf({ ...d, which: "from" })).toEqual({ account: "google", from: ["anna@example.com"] });
  expect(mailOf({ ...d, which: "search" })).toEqual({ account: "google", search: "label:invoices" });
  expect(mailOf(d)).toEqual({ account: "google" });
  expect(mailProblems({ ...d, which: "search", search: " ", prompt: "" })).toEqual({ which: "Give a search, such as label:invoices.", prompt: "Say what the bot should do with it." });
});

it("sends only what changed, so another wording doesn't start the watch over", () => {
  const a = row({ mail: { account: "google", from: ["anna@example.com"] } });
  const d = mailDraft(a, [{ name: "google" }]);
  expect(mailUpdate(a, d)).toBeNull();
  expect(mailUpdate(a, { ...d, prompt: "Only tell me about invoices." })).toEqual({ automationId: "au_1", prompt: "Only tell me about invoices." });
  expect(mailUpdate(a, { ...d, which: "primary" })).toEqual({ automationId: "au_1", mail: { account: "google" } });
});

it("says which mail, the newest one and why it stopped", () => {
  expect([{}, { from: ["a@example.com"] }, { from: ["a@example.com", "b@example.com"] }, { from: ["a@example.com", "b@example.com", "example.org"] }, { search: "label:invoices" }].map(whichWord)).toEqual([
    "Primary inbox",
    "From a@example.com",
    "From a@example.com and b@example.com",
    "From a@example.com and 2 more",
    "Search: label:invoices",
  ]);
  expect([senderWord('"Kowalska, Anna" <anna@example.com>'), senderWord("<anna@example.com>"), senderWord("anna@example.com")]).toEqual(["Kowalska, Anna", "anna@example.com", "anna@example.com"]);
  expect([mailState(row({})), mailState(row({ paused: true })), mailState(row({ paused: true, note: "Google was disconnected." }))]).toEqual(["No new mail yet", "Off", "Google was disconnected."]);
  expect(runMailWord({ messageId: "1", threadId: "1", from: "Shop <s@example.com>", subject: "Sale" })).toBe("Shop · Sale · Nothing for you");
});
