// The chat's lines that aren't messages, among real bubbles (fixtures/system): a memory line with Undo, a request the
// lead withdrew, a run of texts with another bot, a memory line for every bot, setup changes, a skill saved and the
// night's memory tidy. Each shows folded, a centred label that opens to its content (screens/chat/SystemLine.tsx).
import { firstProject, writeChat, type Draft } from "../kit/chat.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

const you = (minutesAgo: number, text: string): Draft => ({ author: "human", text, minutesAgo });
const lead = (minutesAgo: number, text: string): Draft => ({ author: "lead", text, minutesAgo });
const line = (minutesAgo: number, text: string, extra: JsonObject): Draft => ({ author: "system", text, minutesAgo, extra });
const leadText = (minutesAgo: number, text: string, bot: string, handle: string, sent: boolean): Draft => ({
  author: "agent",
  text,
  minutesAgo,
  extra: { by: sent ? "Lead" : bot, lead: sent ? { handle, to: bot } : { handle } },
});

const DATA =
  "Test data: fixtures/ is gitignored (1.8 GB of recorded orders). On a fresh checkout run scripts/restore_fixtures.sh once: it pulls the snapshot from the private release `fixtures-2026-11-30` and verifies its checksum. Never re-record what is in the snapshot; after recording new orders, cut a new release tag and update the tag and sha256 in the script.";

const DRAFTS: Draft[] = [
  you(70, "the recorded orders live in a private release now. restore them with scripts/restore_fixtures.sh, never re-record what's in the snapshot."),
  line(69, `Remembered: ${DATA}`, { remembered: { scope: "project", text: DATA } }),
  {
    author: "lead",
    text: "",
    minutesAgo: 69,
    item: {
      kind: "secret_request",
      name: "payments.sandbox_key",
      text: "The payments sandbox key, to record new orders against the sandbox",
      sink: "env:devbox:/home/dev/src/storefront/.env",
      envName: "PAYMENTS_SANDBOX_KEY",
      state: "withdrawn",
    },
  },
  lead(68, "Got it, I've saved the rule: restore from the snapshot, never re-record, and cut a new release after any new recording. I don't need the sandbox key after all."),
  you(40, "can the Company bot check the VAT number on the invoices?"),
  lead(39, "Asking its lead now."),
  leadText(38, "Can you confirm the VAT number that should print on storefront invoices? The footer still shows the old one from before the registration.", "Company", "N4", true),
  leadText(33, "It's NL004495445B01 since the 14th. The old one stops being valid on Dec 31, so invoices after that must carry the new one.", "Company", "N5", false),
  leadText(32, "Thanks. Changing the footer and the PDF template today; I'll text you the PR.", "Company", "N6", true),
  leadText(12, "The PR is up: storefront#231. Invoices from today carry the new number.", "Company", "N7", true),
  leadText(11, "Looks right. I'll tell the accountant.", "Company", "N8", false),
  lead(10, "Company confirmed the new VAT number. The footer and the PDF invoices carry it from today, in #231."),
  you(6, "keep answers short in every bot, and add the api repo here"),
  line(5, "Remembered for every bot: Keep answers short: the outcome first, then only what the person needs to act.", {
    remembered: { scope: "user", text: "Keep answers short: the outcome first, then only what the person needs to act." },
  }),
  line(5, "Added the repo api", { setupChanged: { kind: "repo_added", names: ["api"] } }),
  line(5, "Saved a new skill, restore-fixtures: how to restore the recorded orders on a fresh checkout", {
    skillSaved: { name: "restore-fixtures", version: 1, created: true, why: "how to restore the recorded orders on a fresh checkout" },
  }),
  lead(4, "Done: short answers in every bot, and the api repo is part of this one."),
];

/** One of each kind alone between bubbles: a text to another bot and the lead's own reply a moment later, an answered request, a memory line. */
const SINGLES: Draft[] = [
  you(30, "is the invoice PDF template ours or Company's?"),
  lead(29, "I'll ask its lead."),
  leadText(28, "Is the invoice PDF template yours or ours? The footer needs the new VAT number.", "Company", "N9", true),
  lead(28, "Asked Company; I'll tell you what they say."),
  you(20, "the mail key is in the vault now"),
  {
    author: "lead",
    text: "",
    minutesAgo: 19,
    item: {
      kind: "secret_request",
      name: "mail.api_key",
      text: "The mail service's API key, to send the invoices",
      sink: "env:devbox:/home/dev/src/storefront/.env",
      envName: "MAIL_API_KEY",
      state: "stored",
    },
  },
  lead(18, "Saved. Sending the invoices now."),
  line(10, "Remembered: Invoices go out from billing@, never from a person's address.", { remembered: { scope: "project", text: "Invoices go out from billing@, never from a person's address." } }),
  lead(9, "All 42 invoices sent from billing@."),
];

export default defineGroup({
  fixtures: (base) => {
    const f = Fixture.from(base("typical"), "system-lines", "Storefront's chat with lines that aren't messages among the bubbles: memory, a withdrawn request, texts with Company, setup changes, a skill.");
    writeChat(f, firstProject(f), DRAFTS);
    f.answer("memory_undo", undefined, { ok: true });
    f.answer("project_setup_undo", undefined, { ok: true });
    const one = Fixture.from(base("typical"), "system-lines-single", "Storefront's chat with one line of each kind alone between bubbles: a text to Company, an answered request, a memory line.");
    writeChat(one, firstProject(one), SINGLES);
    one.answer("memory_undo", undefined, { ok: true });
    return [f, one];
  },
});
