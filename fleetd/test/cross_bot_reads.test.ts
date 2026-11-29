// Bots in one workspace read each other's reports and files (W1022): a lead or task reads another bot's artifact as
// `<bot>/<name>` and its files by id, when every person who sees the reading bot sees that one too. A bot not in this
// workspace, an archived one, or one some of the reader's people can't see is refused in plain words, and each read
// across bots is an audit row.
import { expect, test } from "bun:test";
import { registerLeadCalls as artifactCalls } from "../src/hub/artifacts/calls.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { registerLeadCalls as fileCalls } from "../src/hub/intake/chat_file.ts";
import { store as keep } from "../src/hub/intake/attachments.ts";
import { leadBy, leadCalls } from "../src/hub/lead_calls/index.ts";
import { checkCall } from "../src/hub/lead_calls/policy.ts";
import type { CallerAgent, LeadCall } from "../src/hub/leads/seams.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ProjectRef, ProjectSummary } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

// Shop (the helpers' own, on lab-a) reads; Unlabored Labs shares its machine; Ledger runs on another, lab-b.
const LABS: ProjectRef = { machineId: PROJECT.machineId, projectId: "labs-7" };
const LEDGER: ProjectRef = { machineId: "lab-b", projectId: "ledger" };

function rig() {
  const t = testHub();
  for (const [r, title] of [[LABS, "Unlabored Labs"], [LEDGER, "Ledger"]] as const) {
    store(t.hub).projectsUpsertMany(r.machineId, [
      { ...r, title, workspaceRoot: `/srv/${r.projectId}`, lastActivityAt: "", threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
    ]);
  }
  artifactCalls(t.hub);
  fileCalls(t.hub);
  const call = async (r: ProjectRef, agent: CallerAgent, raw: Record<string, unknown>) => {
    const c = raw as LeadCall;
    checkCall(agent, c);
    return (await leadCalls(t.hub).handler(c.op)?.({ projectRef: r, by: leadBy(r), agent }, c)) as Record<string, any>;
  };
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (error) {
      if (error instanceof ToolError) return error.toJSON();
      throw error;
    }
    throw new Error("not refused");
  };
  /** A file shown in `r`'s chat: its id. */
  const file = async (r: ProjectRef, text: string) => {
    const { attachmentId } = await keep(t.hub, { bytes: new TextEncoder().encode(text) }, "forms.txt", "text/plain", "key_h");
    t.hub.db.conn.query("UPDATE attachments SET project = ? WHERE n = ?").run(`${r.machineId}/${r.projectId}`, Number(attachmentId.slice(1)));
    return attachmentId;
  };
  /** A person whose device reads only `machines`. */
  const person = (id: string, machines: string[] | "*") => {
    t.hub.db.conn.run(`INSERT INTO people (person_id, name, role, created_ms) VALUES ('${id}', '${id}', 'member', 0)`);
    t.hub.auth.keys.createKeyFor(`${id}'s phone`, [{ role: "operate", machines }], "human", id as never);
  };
  const audits = () => auditLog(t.hub).list({}).events.filter((e) => e.kind === "bot.read");
  return { ...t, call, refused, file, person, audits };
}

const lead: CallerAgent = { kind: "lead" };
const task: CallerAgent = { kind: "task", taskId: "T4" };

test("a lead and a task read another bot's artifact by its link name or id, and each read is an audit row", async () => {
  const { call, refused, audits, done } = rig();
  try {
    await call(LABS, lead, { op: "artifact_publish", name: "vat-forms", title: "VAT forms", content: "# VAT\n\nFiled." });
    await call(LABS, lead, { op: "artifact_publish", name: "vat-forms", title: "VAT forms", content: "# VAT\n\nFiled, v2." });
    const read = await call(PROJECT, lead, { op: "artifact_read", name: "unlabored-labs/vat-forms" });
    expect([read.content, read.bot, read.versions]).toEqual(["# VAT\n\nFiled, v2.", "Unlabored Labs", [2, 1]]);
    // By its bot id and one version, from a task.
    expect((await call(PROJECT, task, { op: "artifact_read", name: "labs-7/vat-forms", version: 1 })).content).toBe("# VAT\n\nFiled.");
    // Its own artifacts read as before, with no bot named; its own bot by name reads the same.
    await call(PROJECT, lead, { op: "artifact_publish", name: "notes", title: "Notes", content: "mine" });
    expect((await call(PROJECT, lead, { op: "artifact_read", name: "notes" })).bot).toBeUndefined();
    expect((await call(PROJECT, lead, { op: "artifact_read", name: "shop/notes" })).bot).toBeUndefined();
    // A name it lacks lists that bot's, in the same form.
    expect(await refused(call(PROJECT, lead, { op: "artifact_read", name: "unlabored-labs/kvk" }))).toEqual({
      code: "not_found",
      message: "No artifact kvk in Unlabored Labs.",
      fix: "The newest artifacts of Unlabored Labs: unlabored-labs/vat-forms.",
    });
    // Two reads of another bot, none of its own.
    expect(audits().map((e) => [e.actor.name, e.bot?.name, e.target, e.summary])).toEqual([
      ["An agent of Shop", "Unlabored Labs", "vat-forms", "Read vat-forms of Unlabored Labs from Shop"],
      ["The lead of Shop", "Unlabored Labs", "vat-forms", "Read vat-forms of Unlabored Labs from Shop"],
    ]);
  } finally {
    done();
  }
});

test("a bot that isn't in this workspace, an archived one, and one the reader's people can't see are refused", async () => {
  const { hub, call, refused, person, done } = rig();
  try {
    await call(LEDGER, lead, { op: "artifact_publish", name: "books", title: "Books", content: "ledger's" });
    await call(LABS, lead, { op: "artifact_publish", name: "vat-forms", title: "VAT forms", content: "labs'" });
    // Another workspace's bot, or none: this workspace has no such bot.
    expect(await refused(call(PROJECT, lead, { op: "artifact_read", name: "acme-admin/books" }))).toEqual({
      code: "not_found",
      message: "No bot acme-admin in this workspace.",
      fix: "Name it as its links do, or by its bot id from factory_status.",
    });
    // Everyone sees every machine: Ledger, on another machine, reads.
    person("p_ada", "*");
    expect((await call(PROJECT, lead, { op: "artifact_read", name: "ledger/books" })).content).toBe("ledger's");
    // Bea sees Shop's machine but not Ledger's: Shop's lead can't read Ledger's, so nothing reaches her through Shop.
    person("p_bea", ["lab-a"]);
    expect(await refused(call(PROJECT, lead, { op: "artifact_read", name: "ledger/books" }))).toEqual({
      code: "forbidden",
      message: "Ledger is archived, or its people can't see it from this bot: its items aren't readable here.",
      fix: "Ask its lead with project_message to send what you need.",
    });
    // The other way is fine: everyone who sees Ledger sees Shop too.
    await call(PROJECT, lead, { op: "artifact_publish", name: "notes", title: "Notes", content: "shop's" });
    expect((await call(LEDGER, lead, { op: "artifact_read", name: "shop/notes" })).content).toBe("shop's");
    // An archived bot's are refused.
    hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES ('lab-a', 'labs-7', 1) ON CONFLICT DO UPDATE SET archived_ms = 1");
    expect((await refused(call(PROJECT, lead, { op: "artifact_read", name: "unlabored-labs/vat-forms" }))).message).toBe(
      "Unlabored Labs is archived, or its people can't see it from this bot: its items aren't readable here.",
    );
  } finally {
    done();
  }
});

test("a file another bot shows reads by its id, with the same refusals, and one read is one audit row", async () => {
  const { call, refused, file, person, audits, done } = rig();
  try {
    const forms = await file(LABS, "VAT number pending");
    const piece = async (r: ProjectRef, id: string, offset?: number) =>
      call(r, task, { op: "attachment_read", attachmentId: id, ...(offset !== undefined ? { offset } : {}) });
    const read = await piece(PROJECT, forms);
    expect([Buffer.from(read.dataB64, "base64").toString(), read.bot, read.name]).toEqual(["VAT number pending", "Unlabored Labs", "forms.txt"]);
    // A later piece of the same read isn't another row.
    await piece(PROJECT, forms, 4);
    expect(audits().map((e) => [e.bot?.name, e.target])).toEqual([["Unlabored Labs", forms]]);
    // Its own bot's file names no bot.
    expect((await piece(LABS, forms)).bot).toBeUndefined();
    // None by that id in this workspace.
    expect(await refused(piece(PROJECT, "F99"))).toEqual({
      code: "not_found",
      message: "No attachment F99 in this workspace.",
      fix: "Use the id (F12) your brief, chat or another bot's text names for the file.",
    });
    // A file of a bot some of the reader's people can't see.
    const books = await file(LEDGER, "books");
    person("p_bea", ["lab-a"]);
    expect((await refused(piece(PROJECT, books))).message).toBe(
      "Ledger is archived, or its people can't see it from this bot: its items aren't readable here.",
    );
  } finally {
    done();
  }
});
