// The lead calls on artifacts, skills and the chat's files (the hub's hub/artifacts/calls.ts with index.ts `publish`
// and `read`, hub/skills/calls.ts and hub/intake/chat_file.ts), which the leads area dispatches
// (`LEAD_CALLS`): what the hub's handlers do around the halves this area keeps.
// - `artifact_publish`: a report under a name in the caller's project, a new version each time, with an
//   `artifacts.changed` event. It posts nothing in the chat: a report shows there only where a message links it
//   (`[Title](artifact:<name>)`), which the apps draw as its card. The content goes to the store with no transaction
//   open (`keepVersion`).
// - `artifact_read`: one of the caller's own project's artifacts, as published (`readVersion`), or another bot's of
//   the workspace by `<bot>/<name>`, when its people may see it from here, logged (./across.ts).
// - `skill_save`: the lead writes one of its project's skills, kept as a new version with its one line on why, and
//   one quiet chat line; `skill_install`: the lead installs a project skill from a remote source (`installFrom`),
//   with a chat line for each it kept.
// - `chat_file`: a lead or task puts a file from its session's working directory in its project's chat, read through
//   its machine's node piece by piece (at most ATTACHMENT_MAX_BYTES) and stored as an upload `by` the project's lead,
//   so no person's key reads it and no other project shows it; one never shown goes with the other unused uploads
//   after 24 h (./attachments.ts). A corrected file, by its name or by `replaces`, becomes a new version of the one
//   before (`asVersion`). The hub writes the pieces to a file; here they go to the store as they are read,
//   never the whole file at once: a file of one piece (IMAGE_PIECE_BYTES) is held, one of more is read from the node
//   again for each pass `storeAttachment` makes, and one that reads otherwise on a later pass has changed. A read
//   holds a piece of the node's in memory, so a team has at most CHAT_FILES_PER_TEAM of them on an instance at once,
//   the rest waiting their turn.
// - `attachment_read`: the other way, a file of the caller's own project by id, or of another bot of the workspace
//   its people may see, a piece at a time, for the agent's own agent-mcp to save where it runs (`readPiece`).
import { ATTACHMENT_MAX_BYTES, type ArtifactFormat, type AttachmentMime, type ProjectRef, type ThreadRef } from "fleetd/contracts";
import { reportBlockWarnings } from "fleetd/apps/report_blocks";
import { type Chunks, fits, isImage } from "fleetd/hub/intake/mime";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { isSkillName, WHY_CAP } from "fleetd/hub/skills/frontmatter";
import { isoMs } from "fleetd/hub/store/time";
import type { ArtifactReadOptions } from "fleetd/shared/artifact_page";
import { ToolError } from "fleetd/shared/errors";
import type { SessionCall } from "fleetd/shared/sessions";
import { append, perInstance, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { ExecutorError, executors } from "../tasks/executor/index.ts";
import { botNamed, logRead, mayRead, splitRef } from "./across.ts";
import { formatOfPath, keepVersion, readVersion, saw } from "./artifacts.ts";
import { type AsVersion, asVersion, chunksOf, leadBy, readPiece, replaceable, safeName, storeAttachment } from "./attachments.ts";
import { NotAsGiven } from "./objects.ts";
import { agentWho, getSkill, installFrom, type Kept, setSkill, skillsChanged, uses } from "./skills.ts";
import { TurnsBy } from "./turns.ts";
import { allBotsPath, botSettingsPath } from "../settings_path.ts";

type Handler = (service: Service, team: string, caller: LeadCaller, call: LeadCall) => Promise<Record<string, unknown>>;

const clip = (s: string, max: number) => [...s].slice(0, max).join("");

async function projectTitle(tx: Tx, r: ProjectRef): Promise<string> {
  const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.title ?? r.projectId;
}

/** Who a version names: a task by its title, a project's lead as "Lead" (the hub's `publisher`). */
async function publisher(tx: Tx, caller: LeadCaller): Promise<string> {
  if (caller.agent.kind === "task") {
    const n = Number.parseInt(caller.agent.taskId.slice(1), 10) || 0;
    const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from tasks where n = ${n}`;
    if (row?.title) return row.title;
  }
  return "Lead";
}

/** The contracts' checks on an `artifact_publish` call (the hub's `checkPublish`, its words). */
function checkPublish(call: LeadCall): { name: string; title: string; format?: ArtifactFormat; content?: string; path?: string } {
  const invalid = (why: string) => new ToolError("invalid", `Invalid artifact_publish call: ${why}.`);
  const { name, title, format, content, path } = call as Record<string, unknown>;
  if (typeof name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) throw invalid("name is lowercase words with hyphens, like sweep-report");
  if (typeof title !== "string" || title.length < 1 || title.length > 120 || /[\r\n]/.test(title)) throw invalid("title is one line of 1 to 120 characters");
  if (format !== undefined && format !== "md" && format !== "html") throw invalid("format is md or html");
  return {
    name,
    title,
    ...(format === undefined ? {} : { format: format as ArtifactFormat }),
    ...(typeof content === "string" ? { content } : {}),
    ...(typeof path === "string" ? { path } : {}),
  };
}

const artifactPublish: Handler = async (service, team, caller, raw) => {
  const call = checkPublish(raw);
  if (call.content === undefined) {
    throw new ToolError(
      "invalid",
      "The artifact has no content: give content, or path from your own session's publish_artifact tool, which reads the file.",
      "Call publish_artifact with content, or with path to a file it can read.",
    );
  }
  const { clock } = service;
  const r = caller.projectRef;
  const format = call.format ?? (call.path === undefined ? "md" : formatOfPath(call.path));
  const atMs = clock.now();
  const by = await service.db.transaction(team, (tx) => publisher(tx, caller));
  const title = call.title;
  // The version's row and its event in one transaction, once the content is in the store.
  const version = await keepVersion(service, team, r, call.name, { title, format, by, content: call.content, atMs }, {
    ...(caller.agent.kind === "task" ? { taskId: caller.agent.taskId } : {}),
    after: async (tx, version) => {
      await append(tx, clock, {
        at: isoMs(atMs),
        type: "artifacts.changed",
        machineId: r.machineId,
        projectId: r.projectId,
        summary: `artifact ${call.name} of ${r.machineId}/${r.projectId} published, version ${version}`,
        data: { projectRef: r, name: call.name, version, by: caller.by },
      });
    },
  });
  const link = `[${title}](artifact:${call.name})`;
  const next =
    caller.agent.kind === "task"
      ? `Published as version ${version}: the bot's Artifacts tab has it, and the chat shows it only where a message links it. Put ${link} in your result, so your lead can link to it.`
      : `Published as version ${version}: the bot's Artifacts tab has it, and the chat shows nothing until you link it. Put ${link} in your message (artifact:${call.name}@${version} for this version): the link shows as its card. Publish the same name again for a new version; older ones stay.`;
  // A bad report block still shows, as its data in a table: the publisher is told which, to fix it, as on the hub.
  const warnings = format === "md" ? reportBlockWarnings(call.content) : [];
  if (warnings.length === 0) return { name: call.name, version, next };
  const fix = `Fix ${warnings.length === 1 ? "that block" : "those blocks"} and publish ${call.name} again for a version that draws them.`;
  return { name: call.name, version, warnings, next: `${next} ${fix}` };
};

const artifactRead: Handler = async (service, team, caller, raw) => {
  const { name: ref, version: v } = raw;
  const options = raw as ArtifactReadOptions;
  if (typeof ref !== "string") throw new ToolError("invalid", "Invalid artifact_read call: name is the artifact's name, or <bot>/<name> for another bot's.");
  const version = typeof v === "number" ? v : undefined;
  const { bot, name } = splitRef(ref);
  const own = caller.projectRef;
  // Another bot's (`<bot>/<name>`): found among this workspace's bots only, read when its people may see it from here.
  const source = bot === undefined ? undefined : await service.db.transaction(team, async (tx) => {
    const found = await botNamed(tx, bot);
    return found.machineId === own.machineId && found.projectId === own.projectId ? undefined : await mayRead(tx, own, found);
  });
  if (source === undefined) {
    const read = await readVersion(service, team, own, name, options, version);
    // A task's read of its own bot's: the version it saw, which its next publish of the name builds on (`keepVersion`).
    const agent = caller.agent;
    if (agent.kind === "task") {
      const seen = (read.artifact as { version: number }).version;
      await service.db.transaction(team, (tx) => saw(tx, own, name, agent.taskId, seen));
    }
    return read;
  }
  const read = await readVersion(service, team, source, name, options, version, { title: source.title, bot: bot as string });
  await service.db.transaction(team, (tx) => logRead(tx, service.clock, caller, source, name, { artifact: name, ...(version !== undefined ? { version } : {}) }));
  return { ...read, bot: source.title };
};

const invalid = (why: string) => new ToolError("invalid", `Invalid ${why}.`);

/** The activity record of a skill a lead installed: its name, and `source@commit`. */
async function posted(tx: Tx, service: Service, r: ProjectRef, kept: Kept, source: string, commit: string): Promise<void> {
  const from = clip(`${source}@${commit.slice(0, 12)}`, 280) || "its source";
  const version = kept.changed?.version ?? 1;
  const text = `Installed the skill ${kept.name} from ${from}`;
  await recordActivity(tx, service.clock, r, {
    kind: "skill",
    label: `Installed skill ${kept.name}`,
    detail: text,
    text,
    skillSaved: { name: kept.name, version, created: version === 1, why: `installed from ${from}`, installed: from },
  });
}

const skillInstall: Handler = async (service, team, caller, call) => {
  const { scope, source, skill } = call as { scope?: unknown; source?: unknown; skill?: unknown };
  if (scope !== "project" && scope !== "global") throw invalid("skill_install call: scope is project or global");
  if (typeof source !== "string" || !source) throw invalid("skill_install call: source names where the skill comes from");
  if (skill !== undefined && (typeof skill !== "string" || !isSkillName(skill))) throw invalid("skill_install call: skill is a skill name");
  // Global skills take admin on every machine, which a lead never holds.
  if (scope === "global") {
    throw new ToolError(
      "forbidden",
      "A lead installs skills for its own bot only: global ones take an admin.",
      `Install it with scope project, or ask the human to install it for every bot in ${allBotsPath()}.`,
    );
  }
  const { clock } = service;
  const r = caller.projectRef;
  const title = await service.db.transaction(team, (tx) => projectTitle(tx, r));
  // The skills, their event and a chat line for each in one transaction.
  const { kept, commit } = await installFrom(service, team, clock, "project", r, source, skill as string | undefined, "lead", agentWho(title, "", clock.now()), {
    after: async (tx, put, commit) => {
      await skillsChanged(
        tx,
        clock,
        r,
        put.map((k) => k.name),
        caller.by,
      );
      for (const k of put) await posted(tx, service, r, k, source, commit);
    },
  });
  const names = kept.map((k) => k.name);
  const list = names.map((n) => `fleetd:${n}`).join(", ");
  return {
    installed: names,
    commit,
    next: `Installed ${list}, pinned to this commit; the human updates it in ${botSettingsPath(undefined, "Memory", "Skills")}. Sessions started from now get it (yours from its next start): name it in a brief and the agent uses it.`,
  };
};

const skillSave: Handler = async (service, team, caller, call) => {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the bot's lead saves its skills.");
  const { name, text, why } = call as { name?: unknown; text?: unknown; why?: unknown };
  if (typeof name !== "string" || !isSkillName(name)) throw invalid("skill_save call: name is a skill name");
  if (typeof text !== "string") throw invalid("skill_save call: text is the whole SKILL.md");
  if (typeof why !== "string" || !why || why.length > WHY_CAP || /[\r\n]/.test(why)) throw invalid(`skill_save call: why is one line of 1 to ${WHY_CAP} characters`);
  const { clock } = service;
  const r = caller.projectRef;
  return await service.db.transaction(team, async (tx) => {
    const before = await getSkill(tx, "project", r, name);
    if (before?.install) {
      throw new ToolError("invalid", `${name} was installed from a source, and its updates would replace your change.`, "Save your version under a name of its own.");
    }
    const created = before === undefined;
    const kept = await setSkill(tx, team, clock, "project", r, name, text, false, agentWho(await projectTitle(tx, r), why, clock.now()));
    const version = kept.changed?.version ?? 1;
    await skillsChanged(tx, clock, r, [name], caller.by);
    const skillText = created ? `Saved a new skill, ${name}: ${why}` : `Updated the skill ${name}: ${why}`;
    await recordActivity(tx, clock, r, {
      kind: "skill",
      label: created ? `Saved skill ${name}` : `Updated skill ${name}`,
      detail: skillText,
      text: skillText,
      skillSaved: { name, version, created, why },
    });
    const off = (await uses(tx, r)).get(name)?.off === true;
    return {
      name,
      version,
      created,
      next: off
        ? `Saved as version ${version}. The person turned ${name} off, so your sessions don't get it until they turn it back on.`
        : `Saved as version ${version}; the person sees it in your Skills. Your next session lists it as fleetd:${name}.`,
    };
  });
};

/** The session the caller runs in, by the service's own rows: its working directory is the only place its file is read from. */
async function sessionOf(tx: Tx, caller: LeadCaller): Promise<ThreadRef> {
  const r = caller.projectRef;
  let thread: ThreadRef | undefined;
  if (caller.agent.kind === "lead") {
    const [lead] = await tx<{ thread_id: string; on: string }[]>`
      select thread_id, coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    if (lead) thread = { machineId: lead.on, threadId: lead.thread_id };
  } else if (caller.agent.kind === "task") {
    // Its thread's machine, not its bot's: an agent of a bot on the team's own computer that spilled onto fleetd's
    // computers runs on the `hosted` machine, and its bot's machine has no such session.
    const [task] = await tx<{ on: string; thread_id: string | null }[]>`
      select coalesce(data #>> '{threadRef,machineId}', machine_id) as on, thread_id from tasks where n = ${Number(caller.agent.taskId.slice(1)) || 0}`;
    if (task?.thread_id) thread = { machineId: task.on, threadId: task.thread_id };
  } else {
    throw new ToolError("forbidden", "Only a lead or a task's agent puts an image or file in the chat.");
  }
  if (!thread) throw new ToolError("not_found", "fleetd knows no session of yours to read the file from.", "Call chat_file from your own session.");
  return thread;
}

const changed = (path: string) => new ToolError("failed", `${path} changed while it was read.`, "Call it again once the file is written.");

/** What a node's file read asks for, piece by piece: the call for the piece at an offset, and what the caller is told. */
export type NodeFile = {
  machineId: string;
  /** The read of the piece at `offset` (`read_image` with `file`, or `read_download`). */
  piece(offset: number): SessionCall;
  /** What the caller does when the node refuses the read. */
  fix: string;
  /** Changed while it was read. */
  changed(): ToolError;
};

/**
 * A file read through its node piece by piece: its name and type from the first piece, and its bytes as a source read
 * again from the node each time (a file of one piece is held).
 */
export async function readNodeFile(service: Service, team: string, f: NodeFile): Promise<{ name: string; mime: AttachmentMime; source: Chunks }> {
  const pieceAt = async (offset: number) => {
    let out: Awaited<ReturnType<ReturnType<typeof executors>["call"]>>;
    try {
      // A piece is at most 8 MiB: a minute is room for it on a slow link.
      out = await executors(service).call(team, f.machineId, "read", f.piece(offset), 60_000);
    } catch (error) {
      if (error instanceof ExecutorError && error.kind === "node_failed") throw new ToolError("invalid", error.extra.nodeMessage ?? error.message, f.fix);
      throw fromExecutor(error);
    }
    if (out.kind !== "image") throw fromExecutor(ExecutorError.failed(f.machineId, "read", "the node sent no image"));
    const piece = Buffer.from(out.dataB64, "base64");
    if (out.bytes > ATTACHMENT_MAX_BYTES || (piece.length === 0 && offset < out.bytes) || offset + piece.length > out.bytes) throw f.changed();
    return { name: out.name, mime: out.mime as AttachmentMime, total: out.bytes, piece };
  };
  const head = await pieceAt(0);
  const { name, mime, total } = head;
  // The node checked the bytes; the service checks what it holds again.
  if (!fits(mime, head.piece.subarray(0, 64 * 1024))) throw f.changed();
  if (head.piece.length === total) return { name, mime, source: chunksOf(head.piece) };
  let first: Buffer | undefined = head.piece;
  const source: Chunks = async function* () {
    let have = 0;
    while (have < total) {
      let piece = have === 0 ? first : undefined;
      first = undefined;
      if (!piece) {
        const next = await pieceAt(have);
        if (next.total !== total || next.mime !== mime) throw f.changed();
        piece = next.piece;
      }
      have += piece.length;
      yield piece;
    }
  };
  return { name, mime, source };
}

/** The file at `path` in the session's working directory, read through its node (`read_image` with `file`). */
const readFile = (service: Service, team: string, thread: ThreadRef, path: string) =>
  readNodeFile(service, team, {
    machineId: thread.machineId,
    piece: (offset) => ({ op: "read_image", sessionId: thread.threadId, path, offset, file: true }),
    fix: "Save the file (image, PDF, text or CSV, .docx, .xlsx, .pptx or zip) inside your working directory and pass its path.",
    changed: () => changed(path),
  });

/** A team's file reads from its nodes at once on an instance (chat_file, a screen's download sent), each holding a piece of the node's. */
export const CHAT_FILES_PER_TEAM = 2;
export const chatFiles = perInstance(() => new TurnsBy(CHAT_FILES_PER_TEAM));

const chatFile: Handler = async (service, team, caller, call) => {
  const path = String(call.path ?? "");
  const r = caller.projectRef;
  const replaces = typeof call.replaces === "string" ? call.replaces : undefined;
  const thread = await service.db.transaction(team, async (tx) => {
    if (replaces !== undefined) await replaceable(tx, r, replaces);
    return await sessionOf(tx, caller);
  });
  let as: AsVersion | undefined;
  const stored = await chatFiles(service).run(team, async () => {
    const { name, mime, source } = await readFile(service, team, thread, path);
    try {
      const kept = await storeAttachment(service, team, source, safeName(name), mime, leadBy(r), service.clock.now(), {
        after: async (tx, { attachmentId }) => {
          as = await asVersion(tx, r, attachmentId, replaces);
        },
      });
      return { mime, ...kept };
    } catch (error) {
      if (error instanceof NotAsGiven) throw changed(path);
      throw error;
    }
  });
  const { mime } = stored;
  const became = as as AsVersion | undefined;
  const id = became && "same" in became ? became.same : stored.attachmentId;
  // An image shows inline in an image block, anything else as a file card.
  const image = isImage(mime);
  const kind = image ? "image" : "file";
  // The person's list shows the new one in the old one's place, so nobody is told to delete anything.
  const placed =
    became === undefined
      ? ""
      : "same" in became
        ? `The chat already has this very file, as ${id}. `
        : `Once shown, it replaces ${became.name} as version ${became.version}; the earlier one stays under it, so there is nothing to delete. `;
  const next =
    caller.agent.kind === "task"
      ? `${placed}Put ${id} in your result for your lead to show in ${image ? "an" : "a"} ${kind} block. Unshown, it is deleted after 24 h.`
      : `${placed}Show it in your chat message with a fleetd-block {"v":1,"kind":"${kind}","attachmentId":"${id}","caption":"…"}. Unshown, it is deleted after 24 h.`;
  return { attachmentId: id, mime, bytes: stored.bytes, ...(became && "version" in became ? { version: became.version } : {}), next };
};

const attachmentRead: Handler = async (service, team, caller, call) => await readPiece(service, team, caller, call as unknown as { attachmentId: string; offset?: number; length?: number });

/** What the leads area's dispatcher answers these ops with. */
export const LEAD_CALLS: Readonly<Record<"artifact_publish" | "artifact_read" | "skill_save" | "skill_install" | "chat_file" | "attachment_read", Handler>> = {
  artifact_publish: artifactPublish,
  artifact_read: artifactRead,
  skill_save: skillSave,
  skill_install: skillInstall,
  chat_file: chatFile,
  attachment_read: attachmentRead,
};
