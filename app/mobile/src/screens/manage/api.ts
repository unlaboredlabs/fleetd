// The hub calls behind a bot's screens, each as the desktop makes it: New Bot (project_discover with host_app_repos, then the desktop's
// create flow: project_add for the bot, project_repo_add for each of its repos), its screen's reads (agents_list, orders_board,
// checklist_get, pr_list, skills_list, agent_messages' count), Rename (project_settings_set's title),
// Who merges and its risk rules (project_settings_get, project_settings_set), Archive, its bot's shape and color (avatarShape, avatarColor) or picture (attachment_put, then project_avatar_set), the person's own picture
// and name (person_avatar_set, person_name_set), Approvals, its Computer (project_settings_get for each repo's setup and image, project_image_rebuild), Forget
// Browser Sign-ins and Delete (project_settings_get for its worktrees, then project_remove with them).
// A project's own tools go by the desktop's names for them (PROJECT_TOOLS); Payments' calls are its own (Payments.tsx).
import { APPROVED_FIRST_PAGE, APPROVED_PAGE, discovery, linesOf, mergeLines, PROJECT_TOOLS, rulesText, type ApprovedPages, type CreateCall, type ApprovalMode, type ApprovalsOutput, type AttachmentMime, type ComputerImage, type AvatarCrop, type AgentRow, type Discovery, type HostApp, type HostAppReposOutput, type HubError, type HubEvent, type Merger, type MergeMode, type MergeShared, type OrderCard, type PrRow, type ProjectRef, type ProjectSettings, type ProjectSummary, type RiskRules, type SkillSummary, type UpToDateRule, type TodoItem } from "../../desktop";
import type { Session } from "../../session";
import { upload, UPLOAD_TIMEOUT_MS } from "../../upload";
import { MERGES_DAYS } from "./model";

export type Hub = Pick<Session, "call">;

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: HubError };

export const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
export const sameProject = (a: ProjectRef | undefined, b: ProjectRef): boolean => a?.machineId === b.machineId && a.projectId === b.projectId;

// What a project's Skills, Artifacts and Watching screens last read, kept a moment for each hub so going between a list
// and what is in it doesn't ask again: one kind of read (a list, or an item at a version), dropped as a whole for a project.
const TTL_MS = 15_000;

interface Reads<R> {
  readonly done: Map<string, { readonly value: R; readonly at: number }>;
  readonly pending: Map<string, Promise<R>>;
}

export class ProjectReads<R extends { readonly ok: boolean }> {
  readonly #byHub = new WeakMap<Hub, Reads<R>>();
  /** The version an item's newest read holds. */
  readonly #newest: (value: R) => number | undefined;

  constructor(newest: (value: R) => number | undefined = () => undefined) {
    this.#newest = newest;
  }

  #key(p: ProjectRef, item = "", version?: number): string {
    return `${p.machineId}/${p.projectId}\0${item}\0${version === undefined ? "cur" : String(version)}`;
  }

  /** What was read less than 15 s ago. A version by its number never changes, so it stays; one that is the newest may be kept as that. */
  peek(hub: Hub, p: ProjectRef, item?: string, version?: number): R | undefined {
    const done = this.#byHub.get(hub)?.done;
    if (version !== undefined) {
      const hit = done?.get(this.#key(p, item, version));
      if (hit !== undefined) return hit.value;
    }
    const cur = done?.get(this.#key(p, item));
    if (cur === undefined || Date.now() - cur.at >= TTL_MS) return undefined;
    return version === undefined || this.#newest(cur.value) === version ? cur.value : undefined;
  }

  /** What is kept, else what `ask` answers, asked once for everyone who wants it meanwhile. `force`: asked in any case. */
  read(hub: Hub, p: ProjectRef, ask: () => Promise<R>, { item, version, force = false }: { item?: string; version?: number | undefined; force?: boolean } = {}): Promise<R> {
    const kept = this.peek(hub, p, item, version);
    if (kept !== undefined && !force) return Promise.resolve(kept);
    const reads = this.#byHub.get(hub) ?? { done: new Map(), pending: new Map() };
    this.#byHub.set(hub, reads);
    const key = this.#key(p, item, version);
    const inflight = reads.pending.get(key);
    if (inflight !== undefined && !force) return inflight;
    const run: Promise<R> = ask().then((value) => {
      // A read still out when its project was dropped was asked before what changed: its answer isn't kept.
      if (reads.pending.get(key) !== run) return value;
      reads.pending.delete(key);
      if (value.ok) reads.done.set(key, { value, at: Date.now() });
      return value;
    });
    reads.pending.set(key, run);
    return run;
  }

  drop(hub: Hub, p: ProjectRef): void {
    const reads = this.#byHub.get(hub);
    const prefix = `${p.machineId}/${p.projectId}\0`;
    for (const map of [reads?.done, reads?.pending]) for (const key of map?.keys() ?? []) if (key.startsWith(prefix)) map?.delete(key);
  }
}

/** The hub gives the node 70 s to stop a project's processes, end its previews and browser, then remove it. */
export const REMOVE_MS = 80_000;

/**
 * Checkouts on the machines and the person's GitHub repos (`gh repo list` can take a while), machine ids as names;
 * `home` leaves out the machines no project lives on (the agents' Mac: projectHome).
 */
const DISCOVER_MS = 45_000;

export const discover = async (hub: Hub, name: (machineId: string) => string, home?: (machineId: string) => boolean): Promise<Result<Discovery>> => {
  const [r, hosts] = await Promise.all([hub.call("project_discover", {}, DISCOVER_MS), hostRepos(hub)]);
  return r.ok ? { ok: true, value: discovery(r.output, name, home, undefined, hosts) } : r;
};

/** The workspace's apps on GitCafe and Origin; none on a workspace that has no such calls. */
export const hostApps = async (hub: Hub): Promise<readonly HostApp[]> => {
  const r = await hub.call("host_app_get", {});
  return r.ok ? r.output.apps : [];
};

/** The repos those apps reach, beside GitHub's. */
const hostRepos = async (hub: Hub): Promise<readonly HostAppReposOutput[]> => {
  const on = (await hostApps(hub)).filter((a) => a.state === "connected");
  const reads = await Promise.all(on.map((a) => hub.call("host_app_repos", { host: a.host }, DISCOVER_MS)));
  return reads.flatMap((r) => (r.ok ? [r.output] : []));
};

/** project_add and project_repo_add may each run gh on the hub. */
const CREATE_MS = 120_000;

/** One of New Bot's calls (the desktop's create.ts): the bot itself, or one of its repos. */
export const createCall = async (hub: Hub, call: CreateCall): Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: HubError }> =>
  call.kind === "create" ? hub.call("project_add", call.input, CREATE_MS) : hub.call("project_repo_add", call.input, CREATE_MS);

/** Its settings' title. Its folder keeps its name. */
export const rename = async (hub: Hub, p: ProjectRef, name: string): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), title: name });
  return r.ok ? { ok: true, value: null } : r;
};

/** Its bot's color, from the palette (BOT_COLORS). */
export const setBotColor = async (hub: Hub, p: ProjectRef, avatarColor: string): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), avatarColor });
  return r.ok ? { ok: true, value: null } : r;
};

/** Its bot's body, from the shapes (BOT_SHAPES). */
export const setBotShape = async (hub: Hub, p: ProjectRef, avatarShape: string): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), avatarShape });
  return r.ok ? { ok: true, value: null } : r;
};

/** Archived, it keeps its chat, memory and folder, and its lead doesn't start until it is brought back. */
export const setArchived = async (hub: Hub, p: ProjectRef, archived: boolean): Promise<Result<null>> => {
  const r = await hub.call(PROJECT_TOOLS.archive, { ...ref(p), archived });
  return r.ok ? { ok: true, value: null } : r;
};

type Signed = Pick<Session, "call" | "state">;
const uploadPicture = (hub: Signed, bytes: Uint8Array, mime: AttachmentMime) =>
  upload((tool, input, ms) => hub.call(tool, input, ms), bytes, mime === "image/png" ? "picture.png" : "picture.jpg", mime, undefined, undefined, hub.state.me);

/** A picture as it was picked and the square of it to keep: sent to the hub, which keeps that square alone. */
export const setPicture = async (hub: Signed, p: ProjectRef, bytes: Uint8Array, mime: AttachmentMime, crop: AvatarCrop): Promise<Result<ProjectSummary>> => {
  const sent = await uploadPicture(hub, bytes, mime);
  if (!sent.ok) return { ok: false, error: { code: "failed", message: sent.message } };
  const r = await hub.call("project_avatar_set", { ...ref(p), attachmentId: sent.ref.attachmentId, crop }, UPLOAD_TIMEOUT_MS);
  return r.ok ? { ok: true, value: r.output.project } : r;
};

/** The person's own picture, as picked with the square to keep, as a project's (setPicture). */
export const setMyPicture = async (hub: Signed, bytes: Uint8Array, mime: AttachmentMime, crop: AvatarCrop): Promise<Result<null>> => {
  const sent = await uploadPicture(hub, bytes, mime);
  if (!sent.ok) return { ok: false, error: { code: "failed", message: sent.message } };
  const r = await hub.call("person_avatar_set", { attachmentId: sent.ref.attachmentId, crop }, UPLOAD_TIMEOUT_MS);
  return r.ok ? { ok: true, value: null } : r;
};

/** The person's own picture taken away: their initials show again. */
export const removeMyPicture = async (hub: Hub): Promise<Result<null>> => {
  const r = await hub.call("person_avatar_set", {});
  return r.ok ? { ok: true, value: null } : r;
};

/**
 * The person's own name, as typed: the hub trims it, drops control characters and refuses an empty one, and answers
 * with the name it kept. Its people.changed brings it to every open app, this one's Settings and chats list too.
 */
export const setMyName = async (hub: Hub, name: string): Promise<Result<string>> => {
  const r = await hub.call("person_name_set", { name });
  return r.ok ? { ok: true, value: r.output.person.name } : r;
};

/** Its picture taken away: its bot shows again. */
export const removePicture = async (hub: Hub, p: ProjectRef): Promise<Result<ProjectSummary>> => {
  const r = await hub.call("project_avatar_set", ref(p));
  return r.ok ? { ok: true, value: r.output.project } : r;
};

export interface Info {
  readonly agents?: readonly AgentRow[];
  readonly orders?: readonly OrderCard[];
  readonly checklist?: readonly TodoItem[];
  readonly checklistTruncated?: boolean;
  readonly prs?: readonly PrRow[];
  /** Its skills, for its Skills row's count. */
  readonly skills?: readonly SkillSummary[];
  /** How many DMs its agents sent each other, for its row's count. */
  readonly dms?: number;
  /** The first read that failed, said under the sections; what did come is shown. */
  readonly error?: HubError;
}

/** One read landed over what is shown: its section replaced, the first failure kept. */
export const withPart = (shown: Info, got: Info): Info => ({ ...shown, ...got, ...(shown.error === undefined ? {} : { error: shown.error }) });

/**
 * Its screen's reads, side by side; its skills and its agents' DMs' count only from a hub that keeps them (`has`). Each read is handed to
 * `part` as it lands, so a slow one (pr_list waits on GitHub, seconds on a cold cache) holds up none of the others;
 * the promise answers them all, with the first that failed.
 */
export const readInfo = async (
  hub: Hub,
  p: ProjectRef,
  nowMs: number,
  has: { readonly skills: boolean; readonly dms: boolean; readonly orders?: boolean },
  part?: (got: Info) => void,
): Promise<Info> => {
  const projectRef = ref(p);
  const since = new Date(nowMs - MERGES_DAYS * 86_400_000).toISOString();
  let all: Info = {};
  const publish = (got: Info) => {
    all = withPart(all, got);
    part?.(got);
  };
  const land = <T,>(read: Promise<T>, piece: (r: T) => Info): Promise<void> =>
    read.then((r) => publish(piece(r)));
  const failed = (r: { ok: false; error: HubError }): Info => ({ error: r.error });
  const shipping = async () => {
    const rows = new Map<string, PrRow>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pageNum = 0;
    do {
      const page = await hub.call("pr_list", { projectRef, closedSince: since, ...(cursor ? { cursor } : {}) });
      if (!page.ok) {
        if (pageNum > 1) publish({ prs: [...rows.values()] });
        return publish(failed(page));
      }
      pageNum++;
      const { prs, nextCursor } = page.output;
      for (const pr of prs) rows.set(`${pr.repo}:${pr.number}`, pr);
      // Publish page 1 right away for fast first paint; coalesce remaining pages into one final publish.
      if (pageNum === 1) publish({ prs: [...rows.values()] });
      // Every page: the week's merges and the two weeks' chart count them all. The hub leaves out what closed before
      // closedSince, so the pages end by themselves.
      if (!nextCursor || seen.has(nextCursor)) {
        if (pageNum > 1) publish({ prs: [...rows.values()] });
        return;
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
  };
  await Promise.all([
    // Those that ended in the last day too: each opens the record the workspace kept of it.
    land(hub.call("agents_list", { projectRef, endedSince: new Date(nowMs - 86_400_000).toISOString() }), (r) => (r.ok ? { agents: r.output.agents } : failed(r))),
    land(hub.call("checklist_get", { projectRef }), (r) => (r.ok ? { checklist: r.output.items, checklistTruncated: r.output.truncated === true } : failed(r))),
    ...(has.orders === false ? [] : [land(hub.call("orders_board", { projectRef }), (r) => (r.ok ? { orders: r.output.orders } : failed(r)))]),
    shipping(),
    ...(has.skills ? [land(hub.call("skills_list", { projectRef }), (r) => (r.ok ? { skills: r.output.skills } : failed(r)))] : []),
    ...(has.dms ? [land(hub.call("agent_messages", { projectRef, limit: 1 }), (r) => (r.ok ? { dms: r.output.total } : failed(r)))] : []),
  ]);
  return all;
};

/** Starts its lead again now, or once its turn ends. */
export const restartLead = async (hub: Hub, p: ProjectRef): Promise<Result<null>> => {
  const r = await hub.call("project_set", { ...ref(p), leadRestart: true });
  return r.ok ? { ok: true, value: null } : r;
};

/** How its risky actions are approved, and the log of what ran without asking. */
export const readApprovals = async (hub: Hub, p: ProjectRef): Promise<Result<ApprovalsOutput>> => {
  const read = await hub.call(PROJECT_TOOLS.approvals, { ...ref(p), limit: APPROVED_FIRST_PAGE });
  return read.ok ? { ok: true, value: read.output } : read;
};

/** A mode picked: the checker always runs on the hub's own model. */
export const setApprovalMode = async (hub: Hub, p: ProjectRef, mode: ApprovalMode): Promise<Result<null>> => {
  const r = await hub.call(PROJECT_TOOLS.approvalsSet, { ...ref(p), mode });
  return r.ok ? { ok: true, value: null } : r;
};

/** A page of what ran without asking, newest first: from the newest, or older than `before` (the last page's `older`). */
export const readApprovedPage = async (hub: Hub, p: ProjectRef, before?: number): Promise<Result<ApprovedPages>> => {
  const r = await hub.call(PROJECT_TOOLS.approvals, { ...ref(p), limit: APPROVED_PAGE, ...(before === undefined ? {} : { before }) });
  return r.ok ? { ok: true, value: { log: r.output.log, older: r.output.older } } : r;
};

/**
 * Its settings as the workspace alone has them, at once: the bot's computer isn't asked, which can take seconds (30 on
 * one that is slow to answer). Never for Delete, whose warning names the work only the computer knows of.
 */
const QUICK = { machine: false } as const;

/** One repo's setup for its Computer, at once; the bot's own directory's without `repo`. */
export const readSetup = async (hub: Hub, p: ProjectRef, repo?: string): Promise<Result<ProjectSettings>> => {
  const r = await hub.call("project_settings_get", { ...ref(p), ...QUICK, ...(repo === undefined ? {} : { repo }) });
  return r.ok ? { ok: true, value: r.output.settings } : r;
};

/** The same with its image, which its computer says. */
export const readComputer = async (hub: Hub, p: ProjectRef, repo?: string): Promise<Result<ProjectSettings>> => {
  const r = await hub.call("project_settings_get", { ...ref(p), ...(repo === undefined ? {} : { repo }) });
  return r.ok ? { ok: true, value: r.output.settings } : r;
};

/** Builds its image again in the background; the hub answers with it building. */
export const rebuildImage = async (hub: Hub, p: ProjectRef, repo?: string): Promise<Result<ComputerImage>> => {
  const r = await hub.call("project_image_rebuild", { ...ref(p), ...(repo === undefined ? {} : { repo }) });
  return r.ok ? { ok: true, value: r.output.image } : r;
};

/** Who merges its PRs from now on: people (You) or fleetd's merge train. */
export const setWhoMerges = async (hub: Hub, p: ProjectRef, merges: Merger): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), merges });
  return r.ok ? { ok: true, value: null } : r;
};

/** How the train merges its PRs from now on: test, then merge, or merge, then verify. */
export const setMergeMode = async (hub: Hub, p: ProjectRef, mergeMode: MergeMode): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), mergeMode });
  return r.ok ? { ok: true, value: null } : r;
};

/** Both WhoMerges' risk rules and merge train facts in a single project_settings_get call. */
export const readMergeSettings = async (
  hub: Hub,
  p: ProjectRef,
): Promise<Result<{ rules: RiskRules | undefined; upToDate: UpToDateRule[]; shared?: MergeShared }>> => {
  const r = await hub.call("project_settings_get", { ...ref(p), ...QUICK });
  if (!r.ok) return r;
  const { mergeRules, upToDate, mergeShared } = r.output.settings;
  return { ok: true, value: { rules: mergeRules, upToDate: upToDate ?? [], ...(mergeShared ? { shared: mergeShared } : {}) } };
};

const callAutomationList = (hub: Hub, p: ProjectRef) => hub.call("automation_list", { projectRef: ref(p) });
export type AutomationListResult = Awaited<ReturnType<typeof callAutomationList>>;

const automations = new ProjectReads<AutomationListResult>();

export const peekAutomations = (hub: Hub, p: ProjectRef): AutomationListResult | undefined => automations.peek(hub, p);

/** An event after which this bot's automations read again; one that names no bot is any bot's. */
export const touchesAutomations = (event: HubEvent, p: ProjectRef): boolean =>
  event.type.startsWith("automation.") && (event.projectId === undefined || (event.projectId === p.projectId && event.machineId === p.machineId));

export const invalidateAutomations = (hub: Hub, p: ProjectRef): void => automations.drop(hub, p);

/** Cached + deduplicated automation_list shared by Watching, Watcher, CheckIn and SimpleInfo. */
export const readAutomations = (hub: Hub, p: ProjectRef, force = false): Promise<AutomationListResult> => automations.read(hub, p, () => callAutomationList(hub, p), { force });

/** Turns off "require branches to be up to date" on `repo`'s main, and nothing else of its rules (an admin's). */
export const turnOffUpToDate = async (hub: Hub, p: ProjectRef, repo: string): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), upToDateOff: repo });
  return r.ok ? { ok: true, value: null } : r;
};

/** Replaces its risk rules; the hub says which rule it can't take. */
export const setRules = async (hub: Hub, p: ProjectRef, mergeRules: RiskRules): Promise<Result<null>> => {
  const r = await hub.call("project_settings_set", { ...ref(p), mergeRules });
  return r.ok ? { ok: true, value: null } : r;
};

/** The two lists of rules as typed, over the ones they were opened on. */
export interface TypedRules {
  readonly from: RiskRules;
  readonly itself: string;
  readonly person: string;
}

/**
 * Saves the rules as typed, null once done. When someone else changed them since they were opened nothing is written:
 * it answers both changes together, over the rules as they are now, to look at and save again.
 */
export const saveRules = async (hub: Hub, p: ProjectRef, typed: TypedRules): Promise<Result<TypedRules | null>> => {
  const read = await readMergeSettings(hub, p);
  if (!read.ok) return read;
  const now = read.value.rules ?? typed.from;
  const both = (list: keyof RiskRules) => mergeLines(rulesText(typed.from[list]), typed[list], rulesText(now[list]));
  const changed = rulesText(now.itself) !== rulesText(typed.from.itself) || rulesText(now.person) !== rulesText(typed.from.person);
  return changed ? { ok: true, value: { from: now, itself: both("itself"), person: both("person") } } : setRules(hub, p, { itself: linesOf(typed.itself), person: linesOf(typed.person) });
};

/** Its settings fresh from its machine, so the confirm names every worktree with uncommitted changes. */
export const readForDelete = async (hub: Hub, p: ProjectRef): Promise<Result<ProjectSettings>> => {
  const r = await hub.call("project_settings_get", ref(p));
  return r.ok ? { ok: true, value: r.output.settings } : r;
};

/**
 * Stops its agents and erases everything fleetd keeps for it, its fleetd worktrees and its other repos' checkouts
 * with it; with `removeFolder` its folder goes too.
 */
export const deleteProject = async (hub: Hub, p: ProjectRef, removeFolder = false): Promise<Result<null>> => {
  const r = await hub.call("project_remove", { ...ref(p), removeWorktrees: true, ...(removeFolder ? { removeFolder: true } : {}) }, REMOVE_MS);
  return r.ok ? { ok: true, value: null } : r;
};
