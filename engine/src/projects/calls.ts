// A lead's setup calls for its own project (the hub's hub/projects/calls.ts and propose.ts): `repo_add`,
// `repo_create`, `repo_remove`, `project_setup` and `project_propose`, answered for the leads area's dispatch
// (`LEAD_CALLS`), and a person's `project_setup_undo`. They do what a person does in the project's settings: add,
// create and remove repos, set the title, icon, picture, color and shape, its setup commands,
// plain variables and archive. What guards people has no field here and is refused before the call reaches this file
// (the dispatch's `namedIn`).
//
// Every change posts one system line in the project's chat and keeps what was there before
// (`project_setup_changes`): a person's Undo on the line, from their own device, puts it back. A clone runs on after
// `repo_add` returns; its end, or its failure with the fix, wakes the lead.
//
// What differs from the hub:
// - A clone a lead waits for is a row (`project_setup_clones`) while it runs; one cut off with its instance is told
//   to its lead by the clone's job (./clones.ts), where the hub tells it at its next start.
// - An Undo being made is the lease `undo:<message>`, each call its own holder, where the hub keeps a set in memory:
//   a second tap, on this instance or another, finds it held.
// - The projects a person's Approve on a proposal card made are rows (`project_proposals`), where the hub keeps them in
//   memory, so the lead's call finds its outcome on any instance. The card itself is asked and answered by the
//   approvals: they call `proposal` for it and `make` on Approve.
import { cloneUrl, HOSTS } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { ApprovalMode, GitHubRepo, HumanRequest, MachineId, ProjectIcon, ProjectInspect, ProjectProblem, ProjectRef, ProjectRepo, ProjectSummary, RepoName, ToolPreview, WorktreeSetup, Merger, MergeMode } from "fleetd/contracts";
import { ATTACHMENT_MAX_BYTES } from "fleetd/contracts";
import { directProposal, isDirectProposal, proposalPending } from "fleetd/hub/approvals/permissions";
import type { ProposalApprover } from "fleetd/hub/approvals/ports";
import { clipUtf16, sortedValue } from "fleetd/hub/integrations/policy";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { render } from "fleetd/hub/projects/avatar-render";
import { build, noAnswers, proposalFailure } from "fleetd/hub/projects/inspect";
import { peopleOnly } from "fleetd/hub/projects/people_only";
import { checkCreate, createdLine, type RepoCreateCall } from "fleetd/hub/projects/repo_create_rules";
import { redact } from "fleetd/hub/redact";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { acquireLease, addJob, type Caller, failure, isUuid, type OutsideJob, outsideJob, releaseLease, requireHuman, requireRole, type Service, type Tx, unknownProject } from "../area.ts";
import { byId, recordActivity, setSetupChanged } from "../chat/area.ts";
import { ports } from "../chat/ports.ts";
import { change, create, PROMPT_ANSWER_JOB } from "../chat/requests.ts";
import { installRows } from "../github/app.ts";
import { forEveryBot } from "../hidden.ts";
import { connectedHosts } from "../hosts/index.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { add, finishRegistration } from "./add.ts";
import { type SharedBefore, undoneLines, undoShare } from "../vault/share.ts";
import { setupChanged } from "./image.ts";
import { bestWorker, type Ctx, fromMachine, inTx, nodeCall, repoOf, unreadFix } from "./discover.ts";
import { keep, jpegOf, picked, restoreIcon } from "./look.ts";
import { REMOVE_TIMEOUT_MS } from "./remove.ts";
import { addedSource, addTo, removeFrom } from "./repos.ts";
import { PROJECT_PROPOSE_TOOL, PROPOSAL_JOB } from "./proposal.ts";
import { MachineError, type Seams } from "./seams.ts";

export { PROJECT_PROPOSE_TOOL, PROPOSAL_JOB };
import { announce, BOT_COLOR_DEFAULT, BOT_SHAPE_DEFAULT, botColorOf, env, issuesSince, rename, repoNamed, setColor, setEnv, setSetupIn, setShape, settleTrains, setupIn } from "./settings.ts";
import { folderPath, projectAt, projectGet, repos } from "./store.ts";
import { applyTighten, checkTighten, tightening } from "./tighten.ts";

/** What was there before a change, by its kind: what Undo puts back. */
type Before =
  | { kind: "repo_added"; repo: RepoName; created: boolean }
  | { kind: "repo_removed"; repo: RepoName; path?: string; setup?: WorktreeSetup }
  | { kind: "title"; title: string }
  | { kind: "look"; icon?: ProjectIcon; color: string; shape?: string }
  | { kind: "setup"; repo?: RepoName; setup?: WorktreeSetup }
  | { kind: "env"; set: { name: string; value: string }[]; remove: string[] }
  | { kind: "archived" }
  | SharedBefore;

type SetupCall = {
  archive?: boolean;
  color?: string;
  env?: { set?: { name: string; value: string }[]; remove?: string[] };
  icon?: ProjectIcon;
  picture?: string;
  setup?: { commands: string[]; repo?: RepoName };
  shape?: string;
  title?: string;
  // Only stricter than now (./tighten.ts).
  approvals?: ApprovalMode;
  merges?: Merger;
  mergeMode?: MergeMode;
};

const invalid = (why: string, fix?: string) => new ToolError("invalid", why, fix);

/** A lead's call from its own session, and nobody else's. */
function onlyLead(caller: LeadCaller, op: string, fix = "A person changes the same in the bot's settings in the app."): void {
  if (caller.agent.kind === "lead") return;
  throw new ToolError("forbidden", `${op} is a bot's lead's call, from its own session.`, fix);
}

async function projectOf(tx: Tx, r: ProjectRef): Promise<ProjectSummary> {
  const project = await projectGet(tx, r);
  if (!project) throw unknownProject(r);
  return project;
}

// ---- The chat line, and what it keeps for Undo.

const SETUP_LABELS: Readonly<Record<Before["kind"], string>> = {
  repo_added: "Repo added",
  repo_removed: "Repo removed",
  title: "Bot renamed",
  look: "Look changed",
  setup: "Setup changed",
  env: "Variables changed",
  archived: "Bot archived",
  vault_shared: "Vault shared",
};

/** One activity record that says what changed, with what was there before kept under its messageId for Undo. */
async function post(tx: Tx, clock: Clock, r: ProjectRef, text: string, before: Before, names?: string[], picture?: Uint8Array, source?: string): Promise<void> {
  const { message } = await recordActivity(tx, clock, r, {
    kind: "setup",
    label: SETUP_LABELS[before.kind] ?? "Setup changed",
    detail: text,
    text,
    setupChanged: { kind: before.kind, ...(names ? { names } : {}) },
    ...(source !== undefined ? { source } : {}),
  });
  await tx`insert into project_setup_changes (message_id, machine_id, project_id, before, picture, at_ms)
    values (${message.messageId}, ${r.machineId}, ${r.projectId}, ${JSON.stringify(before)}, ${picture ?? null}, ${clock.now()})
    on conflict (team_id, message_id) do update set before = excluded.before, picture = excluded.picture, at_ms = excluded.at_ms`;
}

/** Wakes the project's lead with one line, in the caller's transaction. */
const tell = (tx: Tx, clock: Clock, r: ProjectRef, line: "request" | "quiet", text: string) => wakeLead(tx, clock, r, { kind: "line", line, text });

// ---- Repos.

/** A clone the lead waits for: its row while it runs. */
async function cloneWaited(tx: Tx, addId: string, r: ProjectRef, repo: string, path: string, proposed: string | null): Promise<void> {
  await tx`insert into project_setup_clones (add_id, machine_id, project_id, repo, path, proposed) values (${addId}, ${r.machineId}, ${r.projectId}, ${repo}, ${path}, ${proposed})
    on conflict (team_id, add_id) do nothing`;
}

const cloneDone = (tx: Tx, addId: string) => tx`delete from project_setup_clones where add_id = ${addId}`;

/** What the lead whose proposal's clone was cut off is told. */
const interrupted = (title: string, repo: string, path: string) =>
  `project_propose: fleetd restarted while cloning ${repo} into ${path}, so the bot ${title} was not created. Tell the person: they can add it with New bot in the app, where a clone that finished on the machine is added as it is.`;

/** Tell the lead its clone was interrupted. True if the machine had already registered the proposed bot. */
export async function cutOff(tx: Tx, service: Service, addId: string): Promise<boolean> {
  const { clock } = service;
  const [row] = await tx<{ machine_id: string; project_id: string; repo: string; path: string; proposed: string | null }[]>`
    select machine_id, project_id, repo, path, proposed from project_setup_clones where add_id = ${addId}`;
  if (!row) return false;
  await cloneDone(tx, addId);
  const r = { machineId: row.machine_id, projectId: row.project_id };
  if (row.proposed !== null) {
    const [proposal] = await tx<{ request_id: string }[]>`select request_id from project_proposals where project_id = ${addId}`;
    if (proposal) {
      const made = await registered(tx, service, addId, row.proposed, row.repo);
      await finishProposal(tx, service, proposal.request_id, made ?? `fleetd restarted while cloning ${row.repo}.`);
      if (made) {
        await tell(tx, clock, r, "request", `project_propose: ${row.proposed} is a bot now (${addId}), at ${made.path}.`);
        return true;
      }
    }
  }
  const text =
    row.proposed === null
      ? `repo_add: fleetd restarted while cloning ${row.repo} into ${row.path}, so it was not added. Call repo_add with the same url or path again: a clone that finished on the machine is added as it is.`
      : interrupted(row.proposed, row.repo, row.path);
  await tell(tx, clock, r, "request", text);
  return false;
}

async function repoAdd(c: Ctx, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  onlyLead(caller, "repo_add");
  const r = caller.projectRef;
  const m = r.machineId;
  const { url, path, name } = call as { url?: string; path?: string; name?: RepoName };
  if ((url === undefined) === (path === undefined)) {
    throw invalid("Give url (a GitHub URL or owner/repo, cloned onto the bot's machine) or path (a checkout already there), one of them.");
  }
  // A folder already a project of the machine (one no bot uses) is added as it is: not created.
  const created = path === undefined || (await inTx(c, (tx) => projectAt(tx, m, folderPath(path)))) === undefined;
  let unread: GitHubRepo | undefined;
  const out = await addTo(
    c,
    { machineId: m, projectId: r.projectId, ...(name !== undefined ? { name } : {}), ...(path !== undefined ? { path } : { url: url as string, useExisting: true }) },
    {
      card: true,
      cloned: async (repo, addId) => {
        await inTx(c, async (tx) => {
          await cloneDone(tx, addId);
          await post(tx, c.clock, r, `Added the repo ${repo.name}`, { kind: "repo_added", repo: repo.name, created: true }, [repo.name], undefined, addedSource(repo.repoKey, c.clock.now()));
          await tell(tx, c.clock, r, "request", `repo_add: ${repo.name} is cloned and is a repo of the bot now, at ${repo.path ?? "its checkout"} on ${m}. spawn_agent takes it with repo. If a fresh computer needs steps before work can start in it, set them with project_setup.`);
        });
      },
      unreached: async (_, repo) => void (unread = repo),
      cloneFailed: async (problem: ProjectProblem, addId, repo) => {
        const fix = await unreadFix(c, repo, problem.fix, problem.code);
        await inTx(c, async (tx) => {
          await cloneDone(tx, addId);
          await tell(tx, c.clock, r, "request", `repo_add: ${url ?? path} was not added. ${problem.message}${fix ? ` ${fix}.` : ""}`);
        });
      },
    },
  ).catch(async (error: unknown) => {
    if (unread === undefined || !(error instanceof ToolError)) throw error;
    throw new ToolError(error.code, error.message, await unreadFix(c, unread, error.fix), error.reason);
  });
  if (out.repo) {
    const repo = out.repo;
    await inTx(c, (tx) => post(tx, c.clock, r, `Added the repo ${repo.name}`, { kind: "repo_added", repo: repo.name, created }, [repo.name], undefined, addedSource(repo.repoKey, c.clock.now())));
    return {
      repo: repo.name,
      path: out.path,
      next: `${repo.name} is a repo of the bot now, at ${out.path} on ${m}: spawn_agent takes it with repo. The chat says so in one line the person can undo.`,
    };
  }
  // A clone can end before this call does: its row goes in only while the clone's own still runs.
  // A path that is another bot's folder is cloned too, as a separate copy of its GitHub repo: the clone's row names it.
  const addId = out.addId as string;
  const cloned = await inTx(c, async (tx) => {
    const [running] = await tx<{ repo: string }[]>`select repo from project_clones where add_id = ${addId}`;
    if (running) await cloneWaited(tx, addId, r, running.repo, out.path, null);
    return running?.repo;
  });
  const what = out.separateFrom !== undefined ? `a separate copy of ${cloned ?? url ?? path} beside ${out.separateFrom}` : (cloned ?? url ?? path);
  return {
    cloning: true,
    path: out.path,
    next: `Cloning ${what} into ${out.path} on ${m}. You are woken when it ends, or when it fails, with the fix: carry on with other work or end your turn, and spawn nothing in it before then.`,
  };
}

/**
 * Refuses a repo to be made on GitCafe or Origin: `owner` names one of them, or the workspace has connected one and not
 * GitHub. fleetd's clients for both answer `createRepo` as unsupported.
 */
async function onlyOnGithub(c: Ctx, owner: unknown): Promise<void> {
  const others = Object.values(HOSTS).filter((h) => h.id !== "github");
  let on: string[] = others.filter((h) => typeof owner === "string" && `${owner.toLowerCase()}/`.startsWith(`${h.key}/`)).map((h) => h.name);
  if (on.length === 0) {
    if (c.seams.github.ownLogin?.()) return;
    on = (await connectedHosts(c.service, c.team)).map((h) => h.name);
    if (on.length === 0 || (await inTx(c, installRows)).some((r) => !r.suspended)) return;
  }
  const names = on.join(" or ");
  throw new ToolError("failed", `fleetd can't create a repo on ${names} yet.`, `Tell the person so. They make it on ${names}, with a first commit, and you add it with repo_add by its address`);
}

/**
 * `repo_create`, on the person's word: the repository made on GitHub with the team's own connection (./seams.ts
 * `create`), a README its first commit, then added to the bot as `repo_add` adds a URL. Nothing is pushed: the lead
 * hands the folder's work to a writer, whose order holds the repository's token.
 */
async function repoCreate(c: Ctx, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  onlyLead(caller, "repo_create");
  await onlyOnGithub(c, (call as { owner?: unknown }).owner);
  const input = checkCreate(call as unknown as RepoCreateCall);
  const create = c.seams.github.create;
  if (!create) throw new ToolError("failed", "GitHub isn't set up on this service.", "Tell the person fleetd can't create repos here; never ask them for a token or to make the repo by hand");
  const made = await create(c.service, c.team, { name: input.name, private: input.private, ...(input.owner !== undefined ? { owner: input.owner } : {}), ...(input.description !== undefined ? { description: input.description } : {}) });
  const added = await repoAdd(c, caller, { op: "repo_add", url: made.full } as LeadCall);
  return { created: made.full, url: made.url, private: made.private, ...added, next: `${createdLine(made.full, made.private)} ${String(added.next)}` };
}

async function repoRemove(c: Ctx, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  onlyLead(caller, "repo_remove");
  const r = caller.projectRef;
  return await inTx(c, async (tx) => {
    const repo = (await repoNamed(tx, r, (call as { repo?: RepoName }).repo)) as ProjectRepo;
    const path = repo.path ?? (await projectGet(tx, repo.checkout))?.workspaceRoot;
    const setup = await setupIn(tx, r, repo.repoId);
    const out = await removeFrom(tx, c, r, repo.name);
    await post(tx, c.clock, r, `Removed the repo ${repo.name}`, { kind: "repo_removed", repo: repo.name, ...(path !== undefined ? { path } : {}), ...(setup ? { setup } : {}) }, [repo.name]);
    const stopped = out.cancelled.length > 0 ? ` Its tasks were stopped: ${out.cancelled.join(", ")}.` : "";
    return {
      removed: repo.name,
      cancelled: out.cancelled,
      next: `${repo.name} is out of the bot; its checkout stays on disk${path !== undefined ? ` at ${path}` : ""}.${stopped} The chat says so in one line; the person's Undo on it brings the repo back.`,
    };
  });
}

// ---- project_setup.

/** Names that usually hold a credential: the ones a pasted .env starts as a secret in the apps (projectModel.ts). */
const SECRETISH = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PRIVATE|CREDENTIAL|AUTH|DSN|COOKIE|SESSION/u;
/** A payment provider's secret and restricted keys. */
const PAID_KEY = /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/u;
/** One unbroken run of eight characters or more with a digit in it, as a key is and a word or a short number isn't. */
const OPAQUE = /^(?=\S*[0-9])\S{8,}$/u;
const NUMBER = /^-?[0-9]+(?:\.[0-9]+)?$/u;
/** A host as people write one: lowercase dotted names, `localhost` or an IPv4 address, with a port or without. */
const HOST = /^(?:localhost|(?:[0-9]{1,3}\.){3}[0-9]{1,3}|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?::[0-9]{1,5})?$/u;
/** A path from a root, the home or here, in short segments. */
const PATH = /^(?:~|\.{1,2})?(?:\/[A-Za-z0-9._~-]{1,32})+\/?$/u;
/** A variable's name as the vault takes one (vault/fields.ts `checkEnvName`). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** The URL a value is, with a host: `redis://localhost:6379`, never `user:word`. */
function urlOf(value: string): URL | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/]/iu.test(value)) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

const hasPassword = (value: string) => (urlOf(value.trim())?.password ?? "") !== "";

/** What a dev variable holds under a name like `NEXTAUTH_URL` and no key is: a number, a host, a path, a URL with nobody's login in it, or a list of them. */
function address(value: string): boolean {
  return value.split(",").every((part) => {
    if (NUMBER.test(part) || HOST.test(part) || PATH.test(part)) return true;
    const url = urlOf(part);
    return url !== undefined && url.username === "" && url.password === "";
  });
}

/** A value fleetd's own redaction would hide, a URL with a password in it, or an opaque value under a name that usually holds a credential. */
function looksLikeKey(name: string, raw: string): boolean {
  const value = raw.trim();
  if (redact(raw) !== raw || redact(`${name}=${raw}`) !== `${name}=${raw}` || PAID_KEY.test(raw) || hasPassword(value)) return true;
  return SECRETISH.test(name.toUpperCase()) && OPAQUE.test(value) && !address(value);
}

/** The key a lead's plain variables go into the vault under: operate on its project's machine and nothing more. */
function leadKey(caller: LeadCaller, project: ProjectSummary): Caller {
  return {
    keyId: "lead-setup",
    name: caller.by,
    prefix: "",
    kind: "agent",
    grants: [{ role: "operate", machines: [project.machineId] }],
    createdAt: new Date(0).toISOString(),
  } as unknown as Caller;
}

/** The image at `path` in the lead's working directory, read from its session on its machine and rendered as a picture. */
async function pictureAt(c: Ctx, caller: LeadCaller): Promise<(path: string) => Promise<Uint8Array>> {
  const r = caller.projectRef;
  const [lead] = await inTx(c, (tx) => tx<{ thread_id: string; on: string }[]>`
    select thread_id, coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`);
  if (!lead) throw new ToolError("not_found", "fleetd knows no session of yours to read the file from.", "Call chat_file from your own session.");
  return async (path) => {
    const pieces: Buffer[] = [];
    let have = 0;
    for (;;) {
      const out = await nodeCall(c, lead.on, "read", { op: "read_image", sessionId: lead.thread_id, path, offset: have, file: false }, 60_000).catch((error) => {
        if (error instanceof MachineError && error.kind === "node_failed") throw new ToolError("invalid", error.nodeMessage ?? error.message, "Give the path of an image in your working directory");
        throw fromMachine(error);
      });
      if (out.kind !== "image") throw fromMachine(MachineError.failed(lead.on, "read", "the node sent no image"));
      const piece = Buffer.from(out.dataB64, "base64");
      if (out.bytes > ATTACHMENT_MAX_BYTES || (piece.length === 0 && have < out.bytes)) throw new ToolError("failed", `${path} changed while it was read.`, "Try again");
      pieces.push(piece);
      have += piece.length;
      if (have >= out.bytes) break;
    }
    return await render(new Uint8Array(Buffer.concat(pieces)), undefined);
  };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(a, b) === 0;

async function setup(c: Ctx, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  onlyLead(caller, "project_setup");
  const r = caller.projectRef;
  const s = call as SetupCall;

  // Everything is checked before anything changes.
  if ((call as Record<string, unknown>).instructions !== undefined) {
    throw invalid("Instructions fields have been removed; rules now live in memory.", "Use remember to save rules in memory instead.");
  }
  const fields: (keyof SetupCall)[] = ["title", "icon", "picture", "color", "shape", "setup", "env", "archive", "approvals", "merges", "mergeMode"];
  if (fields.every((k) => s[k] === undefined)) {
    throw invalid("project_setup changes nothing as sent.", "Give any of title, icon, picture, color, shape, setup, env, archive, approvals, merges or mergeMode");
  }
  const stricter = tightening(s) ? await inTx(c, (tx) => checkTighten(tx, caller, s)) : undefined;
  if (s.icon !== undefined && s.picture !== undefined) throw invalid("Give icon or picture, not both: an icon replaces a picture.");
  if (s.archive === false) throw invalid("archive takes true only: a person brings an archived bot back, from the app.");
  const title = s.title?.trim();
  if (title !== undefined && title === "") throw invalid("A bot's title has at least one letter.");
  const envChange = { set: s.env?.set ?? [], remove: s.env?.remove ?? [] };
  const { project, was, setupRepo } = await inTx(c, async (tx) => ({
    project: await projectOf(tx, r),
    was: new Map((await env(tx, r)).map((v) => [v.name, v])),
    setupRepo: s.setup === undefined ? undefined : await repoNamed(tx, r, s.setup.repo),
  }));
  for (const v of envChange.set) {
    if (!ENV_NAME.test(v.name)) throw invalid(`${v.name} is not a variable name: letters, digits and _, not starting with a digit.`);
    if (envChange.remove.includes(v.name)) throw invalid(`${v.name} is both set and removed.`);
    if (looksLikeKey(v.name, v.value)) {
      throw new ToolError(
        "forbidden",
        `${v.name}'s value looks like a key or a password, and project_setup sets plain variables only.`,
        `Call request_secret for ${v.name}: the person enters it on their own device, and it never passes through you`,
      );
    }
  }
  for (const name of [...envChange.set.map((v) => v.name), ...envChange.remove]) {
    if (was.get(name)?.kind === "secret") throw peopleOnly("vault", `${name} is a secret a person set.`);
  }
  const picture = s.picture === undefined ? undefined : await (await pictureAt(c, caller))(s.picture);

  const said: string[] = [];
  /** One thing changed and its line posted, or nothing to change; a failure names what changed before it. */
  const step = async (change: () => Promise<string | undefined>): Promise<void> => {
    try {
      const line = await change();
      if (line !== undefined) said.push(line);
    } catch (e) {
      if (!(e instanceof ToolError) || said.length === 0) throw e;
      throw new ToolError(e.code, `${e.message} Changed before that, each with its line in the chat: ${said.join("; ")}.`, e.fix, e.reason);
    }
  };

  if (title !== undefined) {
    await step(async () => {
      if (title === project.title) return undefined;
      await rename(c, project, title);
      const line = `Renamed the bot to ${title}`;
      await inTx(c, (tx) => post(tx, c.clock, r, line, { kind: "title", title: project.title }));
      return line;
    });
  }

  if (s.icon !== undefined || picture !== undefined || s.color !== undefined || s.shape !== undefined) {
    await step(() =>
      inTx(c, async (tx) => {
        const now = await projectOf(tx, r);
        const before: Before = { kind: "look", color: now.avatarColor ?? BOT_COLOR_DEFAULT, shape: now.avatarShape ?? BOT_SHAPE_DEFAULT };
        const pick = await picked(tx, r);
        if (pick) before.icon = pick;
        const jpeg = await jpegOf(tx, r);
        const parts: string[] = [];
        if (s.icon !== undefined && (jpeg !== undefined || pick?.face !== s.icon.face || pick.color !== s.icon.color)) {
          await restoreIcon(tx, r, s.icon, c.clock.now());
          await tx`delete from project_avatars where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
          await announce(tx, c.clock, r, `${now.title} has a new icon`, { icon: s.icon, avatar: null });
          parts.push("icon");
        }
        if (picture !== undefined && (jpeg === undefined || !sameBytes(jpeg, picture))) {
          await announce(tx, c.clock, r, `${now.title} has a new picture`, { avatar: (await keep(tx, c.clock.now(), r, picture)) ?? null });
          parts.push("picture");
        }
        if (s.color !== undefined && botColorOf(s.color) !== botColorOf(before.color)) {
          await setColor(tx, c.clock, await projectOf(tx, r), s.color);
          parts.push("color");
        }
        if (s.shape !== undefined && s.shape !== before.shape) {
          await setShape(tx, c.clock, await projectOf(tx, r), s.shape);
          parts.push("shape");
        }
        if (parts.length === 0) return undefined;
        const line = `Changed the bot's ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}` : parts.join("")}`;
        await post(tx, c.clock, r, line, before, undefined, jpeg);
        return line;
      }),
    );
  }

  if (s.setup !== undefined) {
    const commands = s.setup.commands;
    await step(() =>
      inTx(c, async (tx) => {
        const had = await setupIn(tx, r, setupRepo?.repoId);
        if (JSON.stringify(had?.commands ?? []) === JSON.stringify(commands)) return undefined;
        await setSetupIn(tx, r, setupRepo?.repoId, { commands, inputs: had?.inputs ?? [] });
        await announce(tx, c.clock, r, `${(await projectOf(tx, r)).title}'s setup commands changed`, { setup: true });
        const of = setupRepo ? ` of ${setupRepo.name}` : "";
        const line = commands.length === 0 ? `Turned off the setup commands${of}` : `Set the setup commands${of}`;
        await post(tx, c.clock, r, line, { kind: "setup", ...(setupRepo ? { repo: setupRepo.name } : {}), ...(had ? { setup: had } : {}) });
        return line;
      }).then((line) => {
        if (line !== undefined) setupChanged(c, r, setupRepo?.repoId);
        return line;
      }),
    );
  }

  if (envChange.set.length > 0 || envChange.remove.length > 0) {
    await step(async () => {
      const set = envChange.set.filter((v) => was.get(v.name)?.value !== v.value);
      const remove = envChange.remove.filter((name) => was.has(name));
      if (set.length === 0 && remove.length === 0) return undefined;
      const { env: after, missed } = await setEnv(c, leadKey(caller, project), r, set.map((v) => ({ kind: "plain" as const, name: v.name, value: v.value })), remove);
      // What took, by what the project holds now.
      const is = new Map(after.map((v) => [v.name, v]));
      const took = [...set.map((v) => v.name), ...remove].filter((name) => was.get(name)?.value !== is.get(name)?.value);
      if (took.length > 0) {
        const sets = took.filter((name) => is.has(name)).length;
        const one = took.length === 1 ? took[0] : undefined;
        const line =
          one !== undefined
            ? sets === 1
              ? `Set the variable ${one}`
              : `Removed the variable ${one}`
            : sets === took.length
              ? `Set ${sets} variables`
              : sets === 0
                ? `Removed ${took.length} variables`
                : `Changed ${took.length} variables`;
        const before: Before = { kind: "env", set: took.flatMap((name) => (was.has(name) ? [{ name, value: was.get(name)?.value ?? "" }] : [])), remove: took.filter((name) => !was.has(name)) };
        await inTx(c, (tx) => post(tx, c.clock, r, line, before, took));
        said.push(line);
      }
      if (missed.length > 0) throw new ToolError("failed", `These variables didn't take: ${missed.join(", ")}.`, "Call project_setup with them again");
      return undefined;
    });
  }

  if (stricter !== undefined) await step(() => inTx(c, async (tx) => applyTighten(tx, c.clock, await projectOf(tx, r), caller, stricter)));

  if (s.archive === true) {
    await step(() =>
      inTx(c, async (tx) => {
        if ((await projectOf(tx, r)).archivedAt !== undefined) return undefined;
        await tx`insert into project_settings (machine_id, project_id, archived_ms) values (${r.machineId}, ${r.projectId}, ${c.clock.now()})
          on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms, archived_by = null`;
        await settleTrains(tx, [r]);
        const p = await projectOf(tx, r);
        await announce(tx, c.clock, r, `${p.title} archived`, { title: p.title, archivedAt: p.archivedAt ?? null });
        const line = "Archived the bot";
        await post(tx, c.clock, r, line, { kind: "archived" });
        return line;
      }),
    );
  }

  if (said.length === 0) return { changed: [], next: "Nothing changed: the bot already has all of it." };
  const archived = s.archive === true ? " The bot is archived: say so in one line and end your turn; nothing wakes you until a person brings it back." : "";
  // A stricter setting has no Undo: undoing it would loosen it, which only a person does in the bot's settings.
  const strict = said.some((l) => l.startsWith("Made stricter"));
  const undo =
    strict && said.length === 1
      ? "It is one line in the chat; only a person loosens it again, in the bot's settings."
      : `Each is one line in the chat, which the person can undo${strict ? ", but only a person loosens the stricter settings, in the bot's settings" : ""}.`;
  return { changed: said, next: `${said.join(". ")}. ${undo}${archived}` };
}

// ---- project_propose (propose.ts).

/** What a card shows, and all that approving it makes. */
type Shown = { projectId?: string; title: string; repo: GitHubRepo | null; machineId: MachineId; path: string };
/** The approvals' answer to a proposal: the card to show, or why none is shown (approvals/ports.ts `PromptVerdict`). */
export type ProposalVerdict = { ask: ToolPreview } | { deny: string };

const THEMSELVES = "The person makes it themselves with New bot in the app";
/** The approved proposals' outcomes a team keeps for their lead's call to take (the hub's, at most 50). */
export const PROPOSALS_KEPT = 50;
const proposalOf = (r: ProjectRef, title: string, repo: GitHubRepo | null) => JSON.stringify([r.machineId, r.projectId, title, repo]);
const words = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\.+$/u, "");

/** A proposal as its call gives it: a title on one line, and a GitHub repo or none. */
function asked(input: unknown): { title: string; repo: GitHubRepo | null } {
  const { title, url } = (input !== null && typeof input === "object" ? input : {}) as { title?: unknown; url?: unknown };
  const name = typeof title === "string" ? title.trim() : "";
  if (name === "" || name.length > 200 || /[\r\n]/u.test(name)) throw new ToolError("invalid", "Give title: the new bot's name, on one line of at most 200 characters.");
  if (url === undefined) return { title: name, repo: null };
  if (typeof url !== "string") throw new ToolError("invalid", "url is a GitHub URL or owner/repo.");
  return { title: name, repo: repoOf(url) };
}

/**
 * A key that may add a project on any machine, as the workspace's placement rule puts it (no bot keeps its proposer's
 * machine): the service's own for a card's check, or the approver's.
 */
function keyFor(by?: ProposalApprover): Caller {
  return {
    keyId: "project-propose",
    name: by?.name ?? "fleetd",
    prefix: "",
    kind: by ? "human" : "agent",
    grants: [{ role: "operate", machines: "*" }],
    createdAt: new Date(0).toISOString(),
    ...(by?.person ? { person: by.person } : {}),
  } as unknown as Caller;
}

function preview(shown: Shown): ToolPreview {
  // As `project_add` from a person's own device: everyone on the team can use it, with a repo or without.
  const whose = shown.repo === null ? "once you approve" : `cloned from ${shown.repo} once you approve`;
  // `onlyMe: false` for one release: an older app shows a card without it as a generic one, not New project.
  const card = { ...shown, onlyMe: false, what: `A new bot, ${whose}. Everyone in this workspace can use it. Nothing is made before that.` };
  return { server: "fleetd", tool: "project_propose", action: "write", title: clipUtf16(`Create the bot “${shown.title}”`, 200), input: JSON.stringify(sortedValue(card), null, 2) };
}

/**
 * The card for a lead's proposal (for the approvals): its title, its repo and the folder, on the machine the
 * workspace's placement rule picks now (never the proposer's own: its lead may have moved off it), checked as
 * `project_add`'s dry run checks them, making nothing. What could not be made is refused here, before a person is asked.
 */
export async function proposal(service: Service, team: string, seams: Seams, _project: ProjectRef, input: unknown): Promise<ProposalVerdict> {
  const c: Ctx = { service, team, seams, clock: service.clock };
  try {
    const { title, repo } = asked(input);
    const out = await add(c, keyFor(), { ...(repo === null ? { create: true } : { url: repo }), title, dryRun: true });
    if (out.clone?.exists) {
      return { deny: `Blocked by fleetd: no card was shown. ${out.clone.path} already exists, so ${repo} can't be cloned there. ${THEMSELVES}, where a checkout that is there can be added as it is.` };
    }
    return { ask: preview({ projectId: randomUUID(), title, repo, machineId: out.machineId, path: out.path }) };
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    // A folder that is taken has a fix worded for a person's form; any other fix is the lead's to pass on.
    const fix = e.code === "invalid" || !e.fix ? `Propose it under another title, or: ${THEMSELVES}` : e.fix;
    return { deny: `Blocked by fleetd: no card was shown. ${words(e)}. ${fix.replace(/\.+$/u, "")}.` };
  }
}

function shownOf(shown: unknown): Shown | undefined {
  const s = (shown !== null && typeof shown === "object" ? shown : {}) as Record<string, unknown>;
  if (typeof s.title !== "string" || typeof s.machineId !== "string" || typeof s.path !== "string") return undefined;
  if (s.repo !== null && typeof s.repo !== "string") return undefined;
  if (s.projectId !== undefined && (typeof s.projectId !== "string" || !isUuid(s.projectId))) return undefined;
  return { projectId: s.projectId, title: s.title, repo: s.repo as GitHubRepo | null, machineId: s.machineId as MachineId, path: s.path };
}

type Destination = Pick<Shown, "machineId" | "path">;

/** An instance stopped between the node reporting its upsert and the registration transaction.
 * Finish the original registration without a second upsert, including the repo and project.added. */
async function registered(tx: Tx, service: Service, projectId: string, title: string, repo?: string, personId?: string): Promise<Destination | undefined> {
  const name = `register-bot:${projectId}`;
  const [made] = await tx<{ machine_id: string; path: string; inspect: ProjectInspect | null }[]>`
    select p.machine_id, p.data ->> 'workspaceRoot' as path, q.inspect
    from projects p join project_proposals q using (team_id, project_id)
    where p.project_id = ${projectId} and p.data ->> 'title' = ${title} and exists (select 1 from leases where name = ${name})`;
  if (!made) return;
  const { machine_id: machineId, path } = made;
  const facts = { exists: true, isGit: true, remote: repo && cloneUrl(repo), defaultBranch: made.inspect?.defaultBranch };
  const inspect = made.inspect ?? build(repo, noAnswers(), facts, [], true);
  await tx`delete from leases where name = ${name}`;
  await finishRegistration(tx, service, { machineId, projectId }, { title, path, inspect, created: true, addId: repo ? projectId : undefined }, facts, { gitInit: !repo, ...(personId ? { personId } : {}) });
  return { machineId, path };
}

/** A placement is a prediction until the machine is picked. Keep the actual location on reload, too. */
function placed(r: HumanRequest, at: Destination): void {
  const preview = r.permission?.preview;
  if (preview) preview.input = JSON.stringify(sortedValue({ ...JSON.parse(preview.input), ...at }), null, 2);
}

/** Settle the card with the event that ends creation, including an interrupted clone on a different instance. */
async function finishProposal(tx: Tx, service: Service, requestId: string, result: Destination | string): Promise<boolean> {
  const request = await requestOf(tx, requestId, true);
  if (request?.state !== "approved" || request.permission?.toolName !== PROJECT_PROPOSE_TOOL) return false;
  await tx`update project_proposals set inspect = null where request_id = ${requestId} and inspect is not null`;
  await change(tx, service.clock, ports(service), requestId, "approved", (r) => {
    r.state = typeof result === "string" ? "failed" : "ran";
    r.finishedAt = new Date(service.clock.now()).toISOString();
    if (typeof result === "string") r.evidence = clipUtf16(result, 2000);
    else placed(r, result);
  });
  return true;
}

/** The preview is the reservation. Only an approved card gets a durable claim, including an id for a legacy card. */
async function make(c: Ctx, project: ProjectRef, card: Shown, by: ProposalApprover, requestId: string): Promise<void> {
  const { title, repo, path } = card;
  const { service, clock } = c;
  const claim = await inTx(c, async (tx) => {
    const id = card.projectId ?? randomUUID();
    const [first] = await tx`insert into project_proposals (request_id, project_id, proposal, made_ms)
      values (${requestId}, ${id}, ${proposalOf(project, title, repo)}, ${clock.now()}) on conflict do nothing returning request_id`;
    if (first) {
      if ((await tx`select 1 from projects where project_id = ${id} union all select 1 from project_clones where add_id = ${id}`).length) {
        throw invalid("This bot id is already in use.");
      }
      return { projectId: id, retry: false };
    }
    const [saved] = await tx<{ project_id: string | null }[]>`select project_id from project_proposals where request_id = ${requestId}`;
    if (!saved) throw invalid("This bot id is already in use.");
    // An older release already took this approval, or a clone is running under its own lease.
    if (!saved.project_id || (await tx`select 1 from project_clones where add_id = ${saved.project_id}`).length) return;
    if (card.projectId && card.projectId !== saved.project_id) throw invalid("This card no longer matches the proposed bot.");
    return { projectId: saved.project_id, retry: true };
  });
  if (!claim) return;
  const { projectId } = claim;
  const who = by.person?.name ?? by.name;
  const LEAD = "its own lead starts with their first message there";
  // A handover after this commit finds either a running clone or a settled card. The prompt's
  // answer and the result it consumes are already there, whichever instance delivers them.
  const done = async (tx: Tx, result: Record<string, unknown> & { next: string }) => {
    if (by.direct) return tell(tx, clock, project, "request", `project_propose: ${result.next}`);
    await tx`update project_proposals set result = ${result}::jsonb where request_id = ${requestId}`;
    await forEveryBot(tx, "the last results are kept, whichever bot they are of", () => tx`update project_proposals set result = null where request_id in (
      select request_id from project_proposals where result is not null order by made_ms desc, request_id offset ${PROPOSALS_KEPT})`.execute());
    await addJob(tx, PROMPT_ANSWER_JOB, { requestId });
  };
  const created = (tx: Tx, at: string) => done(tx, {
    created: true, projectId, title, path: at, next: `${title} is a bot now, at ${at}, in everyone's list of bots; ${LEAD}.`,
  });
  if (claim.retry && repo === null) {
    const recovered = await inTx(c, async (tx) => {
      const at = await registered(tx, service, projectId, title, undefined, by.person?.personId);
      if (!at) return false;
      if (await finishProposal(tx, service, requestId, at)) await created(tx, at.path);
      return true;
    });
    if (recovered) return;
  }
  const keepMachine = (await inTx(c, (tx) => c.seams.machines.link(tx, card.machineId)))?.linked === true;
  // Proposals name a new folder or a new clone, never an existing local checkout.
  const machineId = keepMachine ? card.machineId : await bestWorker(c);
  if (!machineId) throw new ToolError("machine_offline", "No computer is online.");
  const input = repo === null
    ? { create: true, title, machineId, ...(keepMachine ? { path } : {}) }
    : { url: repo, title, machineId, ...(keepMachine ? { dest: path } : {}) };
  await add(c, keyFor(by), input, {
    projectId,
    async cloning(tx, machineId, at) {
      if (repo === null) throw invalid("This card has no repo to clone.");
      if (machineId !== card.machineId || at !== path) {
        await change(tx, clock, ports(service), requestId, "approved", (r) => placed(r, { machineId, path: at }));
      }
      await cloneWaited(tx, projectId, project, repo, at, title);
      await done(tx, {
        cloning: true, title, path: at,
        next: `${who} approved it: cloning ${repo} into ${at}, and ${title} is a bot once that ends. You are woken when it ends, or when it fails: tell the person then, and never before that it exists.`,
      });
    },
    async added(tx, machineId, at) {
      await finishProposal(tx, service, requestId, { machineId, path: at });
      if (repo === null) return created(tx, at);
      await cloneDone(tx, projectId);
      await tell(tx, clock, project, "request", `project_propose: ${repo} is cloned, and ${title} is a bot now (${projectId}), at ${at}, as one ${who} added themselves; ${LEAD}.`);
    },
    async failed(tx, problem) {
      await cloneDone(tx, projectId);
      const why = proposalFailure(problem.code, problem.message, repo);
      await finishProposal(tx, service, requestId, `${why}\n${redact(problem.message)}`);
      await tell(tx, clock, project, "request", `project_propose: the bot ${title} was not created. ${problem.message}${problem.fix ? ` ${problem.fix}.` : ""} Tell the person.`);
    },
  });
}

/** The job key serializes retries across instances. No transaction stays open while a machine works. */
export function proposalJob(seams: Seams): OutsideJob {
  return outsideJob(async ({ team, service, clock }, job) => {
    const requestId = (job.data as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string") return;
    const r = await service.db.transaction(team, (tx) => requestOf(tx, requestId));
    if (r?.permission?.toolName !== PROJECT_PROPOSE_TOOL || r.state !== "approved") return;
    let card: Shown | undefined;
    try {
      card = shownOf(JSON.parse(r.permission.preview?.input ?? ""));
    } catch {
      // A damaged card can't authorize a creation.
    }
    const by = { name: r.answeredBy?.replace(/^human:/u, "") ?? "a person", ...(r.answeredByPerson ? { person: r.answeredByPerson } : {}), direct: isDirectProposal(r.permission) };
    try {
      if (!card) throw invalid("The card has no bot to create.");
      await make({ service, team, seams, clock }, r.projectRef, card, by, requestId);
    } catch (e) {
      if (!(e instanceof ToolError || e instanceof MachineError)) throw e;
      const code = e instanceof ToolError ? e.code : e.kind;
      const reason = e.message === "This bot id is already in use." || e.message === "No computer is online." ? e.message : proposalFailure(code, e.message, card?.repo ?? null);
      const refused = `${reason}\nThe bot was not created: ${redact(words(e))}. Propose it again once that is sorted, or: ${THEMSELVES}`;
      await service.db.transaction(team, async (tx) => {
        if (!await finishProposal(tx, service, requestId, refused)) return;
        if (by.direct) await tell(tx, clock, r.projectRef, "request", `project_propose: ${refused.replaceAll("\n", " ")}`);
        else await addJob(tx, PROMPT_ANSWER_JOB, { requestId, refused });
      });
    }
  }, { key: (job) => `proposal:${(job.data as { requestId: string }).requestId}` });
}

/** A request as chat keeps it; `lock`: its row held until the transaction ends. */
async function requestOf(tx: Tx, requestId: string, lock = false): Promise<HumanRequest | undefined> {
  const n = /^Q[1-9][0-9]{0,15}$/u.test(requestId) ? Number(requestId.slice(1)) : undefined;
  if (n === undefined) return undefined;
  const [row] = lock ? await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n} for update` : await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n}`;
  return row?.data;
}

async function answer(c: Ctx, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const { projectRef: project, threadId } = caller;
  const { title, repo } = asked(call);
  const [row] = await inTx(c, (tx) => tx<{ result: Record<string, unknown> }[]>`
    update project_proposals set result = null where request_id = (
      select request_id from project_proposals where proposal = ${proposalOf(project, title, repo)} and result is not null order by made_ms limit 1 for update skip locked)
    returning old.result`);
  if (row) return row.result;
  if (!threadId) throw new ToolError("forbidden", "Only a lead's own session can propose a bot.");
  const card = await proposal(c.service, c.team, c.seams, project, call);
  if ("deny" in card) throw invalid(card.deny);
  const opened = await inTx(c, (tx) => create(tx, c.clock, ports(c.service), directProposal(project, threadId, card.ask)));
  return proposalPending(opened.requestId);
}

// ---- A person's Undo.

/** Puts back what was there before the change. Returns what to tell the person, if anything. */
async function restore(c: Ctx, caller: Caller, r: ProjectRef, before: Before, picture: Uint8Array | undefined): Promise<string | undefined> {
  switch (before.kind) {
    case "vault_shared":
      // A lead's share of its bot's variable: who used it before, from any of the change's lines (src/vault/share.ts).
      return await undoShare(c.service, c.team, caller, before);
    case "repo_added": {
      const { repo, forget } = await inTx(c, async (tx) => {
        const repo = await repos.byName(tx, r, before.repo);
        if (!repo) return { repo, forget: false };
        await removeFrom(tx, c, r, repo.name);
        return { repo, forget: before.created && !(await repos.held(tx, repo.checkout)) };
      });
      if (!repo) return "It was already out of the bot.";
      // A checkout the add made a project of the machine is forgotten again; its files stay.
      if (forget) {
        await nodeCall(c, repo.checkout.machineId, "project", { op: "project_remove", projectId: repo.checkout.projectId }, REMOVE_TIMEOUT_MS).catch((error) =>
          console.warn(`an undone repo's checkout was not forgotten: ${failure(error)}`),
        );
      }
      return `Its checkout stays on disk${repo.path !== undefined ? ` at ${repo.path}` : ""}.`;
    }
    case "repo_removed": {
      if (before.path === undefined) throw new ToolError("failed", `fleetd doesn't know where ${before.repo}'s checkout was.`, "Add it again in the bot's settings.");
      const out = await addTo(c, { machineId: r.machineId, projectId: r.projectId, name: before.repo, path: before.path }, { takeBack: true });
      const back = before.setup;
      if (back && out.repo) {
        const repoId = out.repo.repoId;
        await inTx(c, (tx) => setSetupIn(tx, r, repoId, back));
        setupChanged(c, r, repoId);
      }
      return undefined;
    }
    case "title": {
      const project = await inTx(c, (tx) => projectOf(tx, r));
      if (project.title !== before.title) await rename(c, project, before.title);
      return undefined;
    }
    case "look":
      await inTx(c, async (tx) => {
        await restoreIcon(tx, r, before.icon, c.clock.now());
        const avatarId = await keep(tx, c.clock.now(), r, picture);
        const project = await projectOf(tx, r);
        await announce(tx, c.clock, r, `${project.title}'s look is back`, { icon: project.icon, avatar: avatarId ?? null });
        await setColor(tx, c.clock, project, before.color);
        // A change kept before shapes has none to put back.
        if (before.shape !== undefined) await setShape(tx, c.clock, project, before.shape);
      });
      return undefined;
    case "setup":
      await inTx(c, async (tx) => {
        const repo = before.repo === undefined ? undefined : await repos.byName(tx, r, before.repo);
        if (before.repo !== undefined && !repo) throw new ToolError("not_found", `${before.repo} is no longer a repo of the bot.`, "Its setup commands went with it.");
        await setSetupIn(tx, r, repo?.repoId, before.setup ?? { commands: [], inputs: [] });
        await announce(tx, c.clock, r, `${(await projectOf(tx, r)).title}'s setup commands changed`, { setup: true });
        return repo?.repoId;
      }).then((repoId) => setupChanged(c, r, repoId));
      return undefined;
    case "env": {
      // A variable a person has made a secret since stays theirs.
      const secret = new Set((await inTx(c, (tx) => env(tx, r))).flatMap((v) => (v.kind === "secret" ? [v.name] : [])));
      const { missed } = await setEnv(
        c,
        caller,
        r,
        before.set.filter((v) => !secret.has(v.name)).map((v) => ({ kind: "plain" as const, name: v.name, value: v.value })),
        before.remove.filter((name) => !secret.has(name)),
      );
      if (missed.length > 0) throw new ToolError("failed", `These variables didn't go back: ${missed.join(", ")}.`, "Try again.");
      return undefined;
    }
    case "archived":
      await inTx(c, async (tx) => {
        await tx`update project_settings set archived_ms = null, archived_by = null, issues_since_ms = ${issuesSince(c)} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
        await settleTrains(tx, [r]);
        const p = await projectOf(tx, r);
        await announce(tx, c.clock, r, `${p.title} back`, { title: p.title, archivedAt: p.archivedAt ?? null });
      });
      return "Its lead starts with the next chat message.";
  }
}

/** How long one Undo may take before another tap may try it again: a repo's re-add asks its machine. */
const UNDO_SECONDS = 120;

export async function setupUndo(c: Ctx, caller: Caller, input: { projectRef: ProjectRef; messageId: string }): Promise<{ ok: true; next?: string }> {
  requireHuman(caller, "project_setup_undo");
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  // Each call its own holder: a lease is renewed by the holder that has it, so a second tap on this same instance
  // must find it taken, as one on another instance does.
  const holder = randomUUID();
  const lease = `undo:${input.messageId}`;
  const found = await inTx(c, async (tx) => {
    const message = await byId(tx, input.messageId);
    const item = message?.setupChanged;
    if (!message || !item || message.projectRef.machineId !== r.machineId || message.projectRef.projectId !== r.projectId) {
      throw new ToolError("not_found", `No setup line ${input.messageId} in this chat.`);
    }
    if (item.undone === true) return "done" as const;
    if (!(await acquireLease(tx, lease, holder, UNDO_SECONDS))) return "running" as const;
    // Re-read after taking the lease: another tap may have committed undone=true and deleted project_setup_changes
    // under READ COMMITTED between the first read and acquireLease.
    if ((await byId(tx, input.messageId))?.setupChanged?.undone === true) {
      await releaseLease(tx, lease, holder);
      return "done" as const;
    }
    const [row] = await tx<{ before: string; picture: Uint8Array | null }[]>`select before, picture from project_setup_changes where message_id = ${message.messageId}`;
    if (!row) throw new ToolError("not_found", "fleetd no longer holds what was there before this change.", "Change it back in the bot's settings.");
    return { before: JSON.parse(row.before) as Before, ...(row.picture ? { picture: row.picture } : {}) };
  });
  if (found === "done") return { ok: true, next: "Already undone." };
  if (found === "running") return { ok: true, next: "Already being undone." };
  try {
    const next = await restore(c, caller, r, found.before, found.picture);
    await inTx(c, async (tx) => {
      const message = await byId(tx, input.messageId);
      if (message?.setupChanged) await setSetupChanged(tx, c.clock, message, { ...message.setupChanged, undone: true });
      await tx`delete from project_setup_changes where message_id = ${input.messageId}`;
      // A share's lines in the other bots' chats go with it, and its own bot's lead is the one told.
      if (found.before.kind === "vault_shared") await undoneLines(tx, c.clock, found.before, input.messageId);
      await tell(tx, c.clock, found.before.kind === "vault_shared" ? found.before.owner : r, "quiet", `${caller.person?.name ?? caller.name} undid a setup change of yours: "${message?.text ?? message?.setupChanged?.kind ?? ""}". It is as it was before; make it again only if they ask.`);
    });
    return { ok: true, ...(next !== undefined ? { next } : {}) };
  } finally {
    await inTx(c, (tx) => releaseLease(tx, lease, holder)).catch(() => {});
  }
}

/** A lead call's handler, as the leads area's dispatch calls it (src/leads/calls.ts `LeadOp`). */
type LeadOp = (service: Service, team: string, caller: LeadCaller, call: LeadCall) => Promise<Record<string, unknown>>;

/** The lead's setup calls, on `seams` (the area's): for the leads area's `OPS`. */
export function leadCalls(seams: Seams): Record<"repo_add" | "repo_create" | "repo_remove" | "project_setup" | "project_propose", LeadOp> {
  const ctx = (service: Service, team: string): Ctx => ({ service, team, seams, clock: service.clock });
  return {
    repo_add: (service, team, caller, call) => repoAdd(ctx(service, team), caller, call),
    repo_create: (service, team, caller, call) => repoCreate(ctx(service, team), caller, call),
    repo_remove: (service, team, caller, call) => repoRemove(ctx(service, team), caller, call),
    project_setup: (service, team, caller, call) => setup(ctx(service, team), caller, call),
    project_propose: async (service, team, caller, call) => {
      onlyLead(caller, "project_propose", "A person makes a bot themselves with New bot in the app.");
      return await answer(ctx(service, team), caller, call);
    },
  };
}

