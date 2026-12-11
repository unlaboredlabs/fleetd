// `fleetd project add|list|stop|remove|set|models|repo` and `fleetd machine set`:
// the hub's add-a-project service (project_discover and project_add) from a terminal, a project's or the fleet's
// settings, and a project's repos.
import { readFileSync } from "node:fs";
import { normalize, resolve as resolvePath } from "node:path";
import { ArgError, parse, type Parsed } from "./args.ts";
import type { AiModel, AiPick, Effort } from "../shared/contracts.ts";
import { clientRequestId, homeDir, isTty, ioMessage, println, readSetup, resolveHome, s, tilde } from "./common.ts";
import type { McpClient } from "./mcp_client.ts";
import { call, Out, Stop } from "./out.ts";
import { connectTo, connectWith } from "./setup/doctor.ts";
import { isFailure } from "./setup/steps.ts";
import { localWorkspace, NoSignIn, NOT_SIGNED_IN, signInAt } from "./login.ts";
import * as tty from "./tty.ts";
import { PROJECT_USAGE, MACHINE_SET_USAGE } from "./usages.ts";
export { PROJECT_USAGE, MACHINE_SET_USAGE };


const SPEC = {
  options: {
    machine: "str",
    title: "str",
    dest: "str",
    "use-existing": "bool",
    copy: "bool",
    yes: "bool",
    workspace: "str",
    "max-agents": "str",
    "pause-extras": "bool",
    "fleet-cap": "str",
    "key-file": "str",
    // Taken to say what replaced it: allowed profiles are gone.
    profiles: "str",
    merges: "str",
    "merge-mode": "str",
    leads: "str",
    agents: "str",
    reasoning: "str",
    name: "str",
    new: "str",
    // Still taken from older scripts, and needs nothing now: a new bot's folder is a git repo unless --no-git.
    "git-init": "bool",
    "no-git": "bool",
    archived: "bool",
    ids: "bool",
  },
  positionals: true,
} as const;

/** A clone reports each phase and every 5 percent; this long without a word, it is not coming. */
const QUIET_LIMIT_MS = 20 * 60_000;
const FOLDER_NEEDS =
  "a plain folder with no git: its lead chats, remembers and uses screens here; agents that change code need a git repo";

function usage(message: string): number {
  process.stderr.write(`fleetd: ${message}\n\nusage:\n${PROJECT_USAGE}`);
  return 2;
}

// ---- what a person gives ----

function shortRemote(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  if (url.endsWith(".git")) url = url.slice(0, -4);
  if (url.startsWith("git@")) {
    const rest = url.slice(4);
    const colon = rest.indexOf(":");
    if (colon >= 0) return `${rest.slice(0, colon)}/${rest.slice(colon + 1)}`;
  }
  for (const scheme of ["https://", "http://", "ssh://git@", "ssh://", "git://"]) {
    if (url.startsWith(scheme)) {
      const rest = url.slice(scheme.length);
      const at = rest.lastIndexOf("@");
      return at < 0 ? rest : rest.slice(at + 1);
    }
  }
  return url;
}

/** The GitHub repository in what a person pastes: a URL, `github.com/o/r`, `git@github.com:o/r.git` or `o/r`. */
export function githubRepo(raw: string): string | undefined {
  const text = raw.trim();
  const short = shortRemote(text);
  let path: string | undefined;
  for (const prefix of ["github.com/", "www.github.com/"]) {
    if (short.startsWith(prefix)) {
      path = short.slice(prefix.length).split("/").slice(0, 2).join("/");
      break;
    }
  }
  if (path === undefined && !text.includes(":") && !text.includes(".") && !text.startsWith("/")) path = short;
  if (path === undefined) return undefined;
  if (path.endsWith(".git")) path = path.slice(0, -4);
  const m = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/.exec(path);
  return m && m[2] !== "." && m[2] !== ".." ? path : undefined;
}

export type AddSource = { path: string } | { github: string };

/** A path when it looks like one (`/`, `~`, `.`), else a GitHub repository, else neither. */
export function addSource(raw: string): AddSource | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  if (/^[/~.]/.test(text)) return { path: text };
  const repo = githubRepo(text);
  return repo === undefined ? undefined : { github: repo };
}

/** `~/x` against `home`, `x` and `./x` against `cwd`; `/x` as given. No trailing `/`. */
export function resolveUserPath(text: string, cwd: string, home: string): string {
  const path = text === "~" ? home : text.startsWith("~/") ? `${home}/${text.slice(2)}` : resolvePath(cwd, text);
  const out = normalize(path);
  return out.length > 1 ? out.replace(/\/+$/, "") : out;
}

/** This machine's host name: /etc/hostname, else `hostname -s`. */
export function localHostName(): string {
  try {
    const name = readFileSync("/etc/hostname", "utf8").trim();
    if (name) return name;
  } catch {}
  const out = Bun.spawnSync(["hostname", "-s"], { stderr: "ignore" }).stdout.toString().trim();
  return out || "this-machine";
}

/** A machine id from a host name: its first label, lowercased, other characters as single `-`. */
export function machineIdFromHost(host: string): string {
  const h = host.split("@").pop() ?? host;
  const label = (h.split(".")[0] ?? h).toLowerCase();
  let id = "";
  let replacing = false;
  for (const c of label) {
    if (/[a-z0-9-]/.test(c)) {
      id += c;
      replacing = false;
    } else if (!replacing) {
      id += "-";
      replacing = true;
    }
  }
  return [...id.replace(/^-+|-+$/g, "")].slice(0, 32).join("");
}

/** This machine's id: the one `fleetd init` set up here, else the one its host name gives. */
function localMachine(home: string): string {
  try {
    const setup = readSetup(home);
    const local = setup && Object.entries(setup.machines).find(([, m]) => m.local);
    if (local) return local[0];
  } catch {}
  return machineIdFromHost(localHostName());
}

/** The inspect, as a few lines for a person. */
function describe(inspect: any): string {
  const list = (key: string[]) => {
    let at = inspect;
    for (const k of key) at = at?.[k];
    if (!Array.isArray(at)) return undefined;
    const names = at.filter((n) => typeof n === "string") as string[];
    const shown = names.slice(0, 6).join(", ");
    const text = names.length > 6 ? `${shown} and ${names.length - 6} more` : shown;
    return text === "" ? undefined : text;
  };
  const lines = [`Lead needs: ${s(inspect, "/leadNeeds")}`];
  if (s(inspect, "/leadNeeds") === FOLDER_NEEDS) return lines.join("\n");
  if (typeof inspect?.defaultBranch === "string") lines.push(`Default branch: ${inspect.defaultBranch}`);
  lines.push(
    `CI: ${list(["ci", "workflows"]) ?? "none"}; required checks: ${list(["ci", "requiredChecks"]) ?? "none"}`,
  );
  const squashAllowed = inspect?.merge?.squashAllowed;
  const squash = squashAllowed === true ? "squash allowed" : squashAllowed === false ? "squash OFF" : "squash unknown";
  const protectedWord = inspect?.merge?.protected === true ? "protected" : "unprotected";
  const rulesets = list(["merge", "rulesets"]);
  lines.push(`Merge: ${protectedWord}, ${squash}${rulesets === undefined ? "" : `, rulesets: ${rulesets}`}`);
  for (const note of Array.isArray(inspect?.notes) ? inspect.notes : []) {
    lines.push(`Note: ${typeof note === "string" ? note : ""}`);
  }
  return lines.join("\n");
}

const VERBS = ["add", "list", "remove", "archive", "unarchive", "stop", "set", "models", "repo"];
const PROFILES_GONE = "project profiles and project profile are gone: project models shows and picks the models leads and agents run on";

export async function projectCommand(argv: string[]): Promise<number> {
  const verb = argv[0];
  if (verb === undefined) return usage("missing project command");
  if (verb === "profiles" || verb === "profile") return usage(PROFILES_GONE);
  if (!VERBS.includes(verb)) return usage(`unknown project command '${verb}'`);
  const v = parse(argv.slice(1), SPEC);
  if (v instanceof ArgError) return usage(v.message);
  const home = resolveHome();
  const out = new Out(isTty() && !v.flag("yes"));
  const keyFile = v.str("key-file") || undefined;
  const workspace = v.str("workspace") || undefined;
  let client: McpClient;
  try {
    const picksMerges = verb === "set" && (v.str("merges") !== undefined || v.str("merge-mode") !== undefined);
    // These speak for the person: their human key, from --key-file or this computer's fleetd login.
    const picksModels = verb === "models" && (v.str("leads") !== undefined || v.str("agents") !== undefined);
    const speaks = verb === "stop" || picksModels || picksMerges;
    if (!speaks && keyFile !== undefined) {
      return usage("--key-file is for project stop, project models --leads or --agents and project set --merges or --merge-mode");
    }
    let signed: { url: string; key: string } | undefined;
    let noSignIn: string | undefined;
    try {
      if (keyFile === undefined) signed = signInAt(workspace);
    } catch (error) {
      if (!(error instanceof NoSignIn)) throw error;
      noSignIn = error.message;
    }
    if (keyFile !== undefined) {
      let key: string;
      try {
        key = readFileSync(keyFile, "utf8").trim();
      } catch (error) {
        return out.fail(new Stop(3, `cannot read --key-file: ${ioMessage(error)}`));
      }
      client = await connectWith(home, workspace, "fleetd-project", key);
    } else if (signed !== undefined) {
      client = await connectWith(home, signed.url, "fleetd-project", signed.key);
    } else if (speaks) {
      return out.fail(new Stop(3, noSignIn ?? NOT_SIGNED_IN));
    } else if (workspace !== undefined || localWorkspace(home)) {
      client = await connectTo(home, workspace, "fleetd-project");
    } else {
      return out.fail(new Stop(4, NOT_SIGNED_IN));
    }
  } catch (f) {
    if (isFailure(f)) return out.fail(new Stop(4, f.message, f.fix));
    throw f;
  }
  try {
    switch (verb) {
      case "add":
        await add(client, out, v, home);
        break;
      case "list":
        await list(client, v);
        break;
      case "remove":
        await remove(client, out, v);
        break;
      case "archive":
      case "unarchive":
        await archive(client, out, v, verb === "archive");
        break;
      case "stop":
        await stop(client, out, v);
        break;
      case "set":
        await set(client, out, v);
        break;
      case "models":
        await models(client, out, v);
        break;
      default:
        await repo(client, out, v);
    }
    return 0;
  } catch (error) {
    if (error instanceof tty.Cancelled) return out.fail(new Stop(1, "stopped"));
    if (!(error instanceof Stop)) throw error;
    return error.code === 2 ? usage(error.message) : out.fail(error);
  }
}

async function list(client: McpClient, v: Parsed) {
  const body = await call(client, "project_get", { machineId: null });
  const projects: any[] = Array.isArray(body?.projects) ? body.projects : [];
  const archived = v.flag("archived");
  const shown = projects.filter((p) => archived || p.archivedAt === undefined);
  if (projects.length === 0) println("No bots yet: fleetd project add <path|github-url>");
  else if (shown.length === 0) println("Every bot is archived: fleetd project list --archived shows them");
  const ids = v.flag("ids");
  for (const p of shown) {
    const arch = p.archivedAt !== undefined ? "  (archived)" : "";
    const title = s(p, "/title");
    const twin = projects.filter((o) => s(o, "/title") === title).length > 1;
    const name = ids || twin ? `${s(p, "/projectId")}  ${title}` : title;
    println(`${name}  ${tilde(s(p, "/workspaceRoot"))}${arch}`);
  }
}

async function archive(client: McpClient, out: Out, v: Parsed, archived: boolean) {
  const [machine, project] = await find(client, v);
  await call(client, "project_archive", { machineId: machine, projectId: s(project, "/projectId"), archived });
  const title = s(project, "/title");
  out.success(
    archived
      ? `${title} is archived; its chat, memory and folder stay`
      : `${title} is back; its lead starts with your next message`,
  );
}

async function stop(client: McpClient, out: Out, v: Parsed) {
  const [machine, project] = await find(client, v);
  const title = s(project, "/title");
  if (out.tty) {
    const sure = await tty
      .confirm(`Stop everything in ${title}? The lead's turn and its agents stop; the lead stays.`, false)
      .catch(() => false);
    if (!sure) return;
  }
  const body = await call(client, "chat_stop", {
    projectRef: { machineId: machine, projectId: s(project, "/projectId") },
    clientRequestId: clientRequestId(),
  });
  out.success(`${title}: ${s(body, "/summary") || s(body, "/message/text")}`);
}

const find = (client: McpClient, v: Parsed) => findTarget(client, v.positionals[0]);

/** The bot named by `<bot id or title>` (or legacy `<machine>/<bot id or title>`). */
async function findTarget(client: McpClient, target: string | undefined): Promise<[string, any]> {
  if (target === undefined) throw new Stop(2, "give the bot's name or id");
  const slash = target.indexOf("/");
  if (slash >= 0) {
    const [machine, which] = [target.slice(0, slash), target.slice(slash + 1)];
    const body = await call(client, "project_get", { machineId: machine });
    const projects: any[] = Array.isArray(body?.projects) ? body.projects : [];
    const byTitle = projects.filter((p) => s(p, "/title") === which);
    const found = projects.find((p) => s(p, "/projectId") === which) ?? (byTitle.length === 1 ? byTitle[0] : undefined);
    if (found !== undefined) return [s(found, "/machineId"), found];
  }
  const body = await call(client, "project_get", { machineId: null });
  const projects: any[] = Array.isArray(body?.projects) ? body.projects : [];
  const byTitle = projects.filter((p) => s(p, "/title") === target);
  const found = projects.find((p) => s(p, "/projectId") === target) ?? (byTitle.length === 1 ? byTitle[0] : undefined);
  if (found === undefined) {
    throw new Stop(3, `no single bot '${target}'`, "fleetd project list --ids shows their ids");
  }
  return [s(found, "/machineId"), found];
}

async function remove(client: McpClient, out: Out, v: Parsed) {
  const [machine, project] = await find(client, v);
  const title = s(project, "/title");
  if (out.tty) {
    const sure = await tty
      .confirm(
        `Remove ${title}? Its agents stop and its chat, memory, skills and orders are erased; its files stay.`,
        false,
      )
      .catch(() => false);
    if (!sure) return;
  }
  await call(client, "project_remove", { machineId: machine, projectId: s(project, "/projectId") });
  out.success(`${title} deleted; its files, branches and agents' working copies stay`);
}

const NEITHER = (text: string) =>
  `'${text}' is neither a path (/…, ~/…, ./…) nor a GitHub repo (https://github.com/owner/repo)`;

async function repo(client: McpClient, out: Out, v: Parsed) {
  const sub = v.positionals[0];
  if (sub !== "add" && sub !== "list" && sub !== "remove") throw new Stop(2, "give project repo add, list or remove");
  const [machine, project] = await findTarget(client, v.positionals[1]);
  const title = s(project, "/title");
  const at = { machineId: machine, projectId: s(project, "/projectId") };
  const arg = v.positionals[2];
  if (sub === "list") {
    const body = await call(client, "project_repo_list", at);
    const repos: any[] = Array.isArray(body?.repos) ? body.repos : [];
    if (repos.length === 0) {
      println(`${title} holds no repo, a plain folder: fleetd project repo add ${machine}/${title} <path|github-url>`);
    }
    for (const r of repos) {
      const [key, base] = [s(r, "/repoKey"), s(r, "/base")];
      const lands = key === "" ? "no remote" : base === "" ? key : `${key} on ${base}`;
      println(`${s(r, "/name")}  ${tilde(s(r, "/path"))}  ${lands}`);
    }
    return;
  }
  if (sub === "add") {
    if (arg === undefined) throw new Stop(2, "give the repo as a path or a GitHub URL");
    const input: Record<string, unknown> = { ...at, name: v.str("name") ?? null };
    const source = addSource(arg);
    if (source === undefined) throw new Stop(2, NEITHER(arg));
    if ("path" in source) input.path = resolveUserPath(source.path, process.cwd(), homeDir());
    else {
      input.url = arg;
      input.dest = v.str("dest") ?? null;
      if (v.flag("use-existing")) input.useExisting = true;
      if (v.flag("copy")) input.copy = true;
    }
    const head = await call(client, "events_wait", { timeoutSec: 0 });
    const cursor = head?.cursor ?? 0;
    const added = await call(client, "project_repo_add", input);
    if (typeof added?.addId === "string") {
      if (typeof added.separateFrom === "string") out.info(`${tilde(added.separateFrom)} is another bot's or taken: this is a separate copy`);
      await followClone(client, out, machine, s(added, "/path"), added.addId, cursor);
      out.success(`added to ${title}`);
      return;
    }
    out.success(`${s(added, "/repo/name")} added to ${title}`);
    return;
  }
  if (arg === undefined) throw new Stop(2, "give the repo's name (fleetd project repo list shows them)");
  if (out.tty) {
    const sure = await tty.confirm(`Remove ${arg} from ${title}? Its agents stop; its files stay.`, false).catch(() => false);
    if (!sure) return;
  }
  const body = await call(client, "project_repo_remove", { ...at, name: arg });
  out.success(`${arg} removed from ${title}`);
  out.info(s(body, "/next"));
}

function countOf(v: Parsed, name: string): number | undefined {
  const n = v.str(name);
  if (n === undefined) return undefined;
  const parsed = /^\+?[0-9]+$/.test(n) ? Number(n) : NaN;
  if (!(parsed >= 1 && parsed <= 1000)) {
    throw new Stop(2, `--${name} takes a number from 1 to 1000${name === "max-agents" ? " or default" : ""}`);
  }
  return parsed;
}

/** `format!("{x:<w$}")`: pads by characters. */
export const padEnd = (text: string, width: number) => text + " ".repeat(Math.max(0, width - [...text].length));
export const padStart = (text: string, width: number) => " ".repeat(Math.max(0, width - [...text].length)) + text;

/** A model's short name and its speed ("Opus 5.5 Fast"), or its id when the list doesn't have it. */
function modelWords(ref: any, models: AiModel[]): string {
  const model = typeof ref?.model === "string" ? ref.model : "?";
  const speed = ref?.ultrafast === true ? "Ultrafast" : ref?.fast === true ? "Fast" : "";
  // An older hub lists a fast mode as its own entry, named with it.
  const old = models.find((m) => m.id === model && (m.fast === true) === (speed === "Fast"));
  if (old?.fast === true) return old.name;
  const name = models.find((m) => m.id === model && m.fast !== true)?.name ?? model;
  return speed === "" ? name : `${name} ${speed}`;
}

/** A model's name with a speed after it ("Opus 5.5 Fast", "GPT-6.2 Sol Ultrafast"): the model and its speed's flags. */
function speedNamed(v: string, models: AiModel[]): { model: AiModel; flags: { fast?: true; ultrafast?: true } } | undefined {
  const named = /^(.*\S)\s+(fast|ultrafast)$/iu.exec(v);
  if (named === null) return undefined;
  const [, name, word] = named as unknown as [string, string, string];
  const speed = word.toLowerCase() as "fast" | "ultrafast";
  const model = models.find((m) => m.fast !== true && (m.name.toLowerCase() === name.toLowerCase() || m.id === name));
  if (model === undefined || !(model.speeds ?? []).includes(speed)) return undefined;
  return { model, flags: speed === "fast" ? { fast: true } : { ultrafast: true } };
}

/** A pick, in words: "Auto", or a model's short name and its reasoning level. */
function pickWords(pick: any, models: AiModel[]): string {
  if (pick?.auto === true) return "Auto";
  return `${modelWords(pick, models)} at ${typeof pick?.reasoning === "string" ? pick.reasoning : "?"}`;
}

/** ai_picks_get's answer, a line each: Leads and Agents (a bot's own, or the workspace's it follows), then the models a pick may name. */
export function modelsLines(view: any, bot: boolean): string[] {
  const models: AiModel[] = Array.isArray(view?.models) ? view.models : [];
  const lines: string[] = [];
  for (const [label, part] of [["Leads", "leads"], ["Agents", "agents"]] as const) {
    const own = bot ? view?.bot?.[part] : undefined;
    const pick = own ?? view?.[part];
    let words = pickWords(pick, models);
    if (pick?.auto === true && part === "agents") words += ": each lead picks for each agent";
    else if (pick?.auto === true && view?.autoLead !== undefined) words += `: ${modelWords(view.autoLead, models)} now`;
    if (bot) words += own !== undefined ? " (this bot's own)" : " (the workspace's)";
    lines.push(`${padEnd(label, 8)} ${words}`);
  }
  if (models.length > 0) {
    const width = Math.max(...models.map((m) => [...m.name].length));
    const idWidth = Math.max(...models.map((m) => [...m.id].length));
    lines.push("", "Models:");
    for (const m of models) {
      const speeds = (m.speeds ?? []).map((sp) => (sp === "ultrafast" ? "Ultrafast" : sp === "fast" ? "Fast" : sp));
      const at = speeds.length === 0 ? "" : `; speeds Standard, ${speeds.join(", ")} (faster costs more)`;
      lines.push(`  ${padEnd(m.name, width)}  ${padEnd(m.id, idWidth)}  ${m.efforts.join(", ")} (starts at ${m.defaultEffort})${at}`);
      if (typeof m.refused === "string") lines.push(`  ! ${m.refused}`);
    }
  }
  return lines;
}

/**
 * `--leads` or `--agents`'s pick: auto; workspace (a bot's only: back to the workspace's, null); or a model by its
 * short name ("Opus 5.5", "Opus 5.5 Fast", "GPT-6.2 Sol Ultrafast") or id, at --reasoning or the level it starts at.
 */
export function pickFlag(flag: string, value: string, reasoning: string | undefined, models: AiModel[], bot: boolean): AiPick | null {
  const v = value.trim();
  if (v.toLowerCase() === "auto") return { auto: true };
  if (v.toLowerCase() === "workspace") {
    if (!bot) throw new ArgError(`--${flag} workspace is for a bot: the workspace's own pick is auto or a model`);
    return null;
  }
  const lower = v.toLowerCase();
  const sped = speedNamed(v, models);
  const model =
    models.find((m) => m.name.toLowerCase() === lower) ??
    models.find((m) => m.id === v && m.fast !== true) ??
    models.find((m) => m.id === v) ??
    sped?.model;
  if (model === undefined) {
    const names = models.map((m) => m.name).join(", ");
    throw new ArgError(`--${flag} takes auto${bot ? ", workspace" : ""} or a model: ${names === "" ? "none is connected" : names}`);
  }
  const level = reasoning ?? model.defaultEffort;
  if (!(model.efforts as string[]).includes(level)) {
    throw new ArgError(`${model.name} takes --reasoning ${model.efforts.join(", ")}, got '${level}'`);
  }
  const flags = model === sped?.model ? sped.flags : model.fast === true ? { fast: true as const } : {};
  return { model: model.id, ...flags, reasoning: level as Effort };
}

async function models(client: McpClient, out: Out, v: Parsed) {
  const at: { machineId?: string; projectId?: string } = {};
  if (v.positionals.length > 0) {
    const [machine, project] = await find(client, v);
    Object.assign(at, { machineId: machine, projectId: s(project, "/projectId") });
  }
  const bot = at.projectId !== undefined;
  const sets = (["leads", "agents"] as const)
    .map((part) => [part, v.str(part)] as const)
    .filter((p): p is readonly ["leads" | "agents", string] => p[1] !== undefined);
  const reasoning = v.str("reasoning");
  if (sets.length === 0 && reasoning !== undefined) throw new Stop(2, "--reasoning goes with --leads or --agents <model>");
  let view = await call(client, "ai_picks_get", at);
  if (sets.length > 0) {
    const asked: [string, AiPick | null][] = [];
    try {
      for (const [part, value] of sets) asked.push([part, pickFlag(part, value, reasoning, view?.models ?? [], bot)]);
    } catch (error) {
      throw new Stop(2, (error as Error).message);
    }
    for (const [part, pick] of asked) view = await call(client, "ai_picks_set", { ...at, part, pick });
    out.success(typeof view?.next === "string" ? view.next : "Set.");
  }
  for (const line of modelsLines(view, bot)) println(line);
}

/** `--merges`: you (people merge the bot's PRs, as the app's Who merges says it) or fleetd. */
export function mergesFlag(value: string | undefined): "people" | "fleetd" | undefined {
  if (value === undefined) return undefined;
  if (value === "you" || value === "people") return "people";
  if (value === "fleetd") return "fleetd";
  throw new Stop(2, `--merges takes you or fleetd, got '${value}'`);
}

/** `--merge-mode`: test (test, then merge: batches) or verify (merge, then verify). */
export function mergeModeFlag(value: string | undefined): "test_first" | "verify_after" | undefined {
  if (value === undefined) return undefined;
  if (value === "test" || value === "test_first") return "test_first";
  if (value === "verify" || value === "verify_after") return "verify_after";
  throw new Stop(2, `--merge-mode takes test or verify, got '${value}'`);
}

async function set(client: McpClient, out: Out, v: Parsed) {
  if (v.str("profiles") !== undefined) {
    throw new Stop(2, "--profiles is gone: a bot's agents may run on any model; project models <machine>/<bot> --agents <model> pins one");
  }
  // null: back to its machine's cap within the fleet cap.
  const merges = mergesFlag(v.str("merges"));
  const mergeMode = mergeModeFlag(v.str("merge-mode"));
  const maxAgents: number | null | undefined = v.str("max-agents") === "default" ? null : countOf(v, "max-agents");
  const fleetCap = countOf(v, "fleet-cap");
  if (merges !== undefined || mergeMode !== undefined) {
    const [machine, project] = await find(client, v);
    const body = await call(client, "project_set", {
      machineId: machine,
      projectId: s(project, "/projectId"),
      ...(merges !== undefined ? { merges } : {}),
      ...(mergeMode !== undefined ? { mergeMode } : {}),
    });
    out.success(typeof body?.next === "string" ? body.next : "Set.");
    if (maxAgents === undefined && fleetCap === undefined) return;
  }
  const input: Record<string, any> = {};
  if (fleetCap !== undefined) input.cap = fleetCap;
  const target = v.positionals[0];
  if (target !== undefined && maxAgents !== undefined) {
    const [machine, project] = await find(client, v);
    input.project = {
      projectRef: { machineId: machine, projectId: s(project, "/projectId") },
      pauseExtras: v.flag("pause-extras"),
    };
    if (maxAgents === null) input.project.followDefault = true;
    else input.project.maxAgents = maxAgents;
  } else if (target !== undefined) {
    if (merges === undefined && mergeMode === undefined) {
      throw new Stop(2, "give --max-agents <n>, --merges you|fleetd or --merge-mode test|verify for the bot");
    }
  } else if (maxAgents !== undefined) {
    throw new Stop(2, "--max-agents needs the bot as <machine>/<bot>");
  } else if (fleetCap === undefined) {
    throw new Stop(2, "give --max-agents <n>, --merges or --merge-mode with a bot, or --fleet-cap <n>");
  }
  const body = await call(client, "cap_set", input);
  out.success(typeof body?.next === "string" ? body.next : "Set.");
}

// ---- machine set ----


function machineUsage(message: string): number {
  process.stderr.write(`fleetd: ${message}\n\nusage:\n${MACHINE_SET_USAGE}`);
  return 2;
}

/** `machine_roles_set`'s input from `--roles` and `--max-sessions`; undefined when neither is given. */
export function rolesInput(machine: string, roles?: string, maxSessions?: string): Record<string, unknown> | undefined {
  if (roles === undefined && maxSessions === undefined) return undefined;
  const input: Record<string, unknown> = { machineId: machine };
  if (roles !== undefined) {
    const list: string[] = [];
    for (const role of roles.split(",").map((r) => r.trim()).filter(Boolean)) {
      if (role !== "agents" && role !== "sessions") {
        throw new ArgError(`--roles takes agents, sessions or both (agents,sessions), not ${role}`);
      }
      if (!list.includes(role)) list.push(role);
    }
    if (list.length === 0) throw new ArgError("--roles takes agents, sessions or both (agents,sessions)");
    input.roles = list;
  }
  if (maxSessions === "auto") input.autoSessions = true;
  else if (maxSessions !== undefined) {
    const n = /^[+-]?[0-9]+$/.test(maxSessions) ? Number(maxSessions) : NaN;
    if (!(n >= 1 && n <= 64)) throw new ArgError("--max-sessions takes a number from 1 to 64 or auto");
    input.maxSessions = n;
  }
  return input;
}

function rolesLine(machine: any): string {
  const roles = (Array.isArray(machine?.roles) ? machine.roles : [])
    .filter((r: unknown) => typeof r === "string")
    .map((r: string) => (r === "sessions" ? "screens" : r));
  const n = (k: string) => (typeof machine?.[k] === "number" ? machine[k] : 0);
  return `${s(machine, "/machineId")}: ${roles.join(" and ")}, ${n("sessionsLive")} of ${n("maxSessions")} screens (${s(machine, "/maxSessionsWhy")}).`;
}

export async function machineSetCommand(argv: string[]): Promise<number> {
  const v = parse(argv, {
    options: { "max-agents": "str", roles: "str", "max-sessions": "str", workspace: "str" },
    positionals: true,
  });
  if (v instanceof ArgError) return machineUsage(v.message);
  if (v.positionals.length !== 1) {
    return machineUsage(
      "give the machine's id: fleetd machine set <id> --max-agents <n>|auto or --roles agents,sessions",
    );
  }
  const machine = v.positionals[0]!;
  let roles;
  try {
    roles = rolesInput(machine, v.str("roles"), v.str("max-sessions"));
  } catch (error) {
    return machineUsage((error as Error).message);
  }
  let input: Record<string, any> | undefined = { machine: { machineId: machine } };
  const max = v.str("max-agents");
  if (max === undefined) {
    if (roles === undefined) return machineUsage("give --max-agents <n>|auto, --roles or --max-sessions");
    input = undefined;
  } else if (max === "auto") input.machine.auto = true;
  else {
    try {
      input.machine.maxAgents = countOf(v, "max-agents");
    } catch {
      return machineUsage("--max-agents takes a number from 1 to 1000 or auto");
    }
  }
  const home = resolveHome();
  const out = new Out(isTty());
  let client;
  try {
    client = await connectTo(home, v.str("workspace"), "fleetd-machine");
  } catch (f) {
    if (isFailure(f)) return out.fail(new Stop(4, f.message, f.fix));
    throw f;
  }
  try {
    if (input !== undefined) {
      const body = await call(client, "cap_set", input);
      out.success(typeof body?.next === "string" ? body.next : "Set.");
    }
    if (roles !== undefined) {
      const body = await call(client, "machine_roles_set", roles);
      const line = body?.machine !== undefined ? rolesLine(body.machine) : "";
      out.success(typeof body?.next === "string" ? `${line} ${body.next}` : line);
    }
  } catch (error) {
    if (error instanceof Stop) return out.fail(error);
    throw error;
  }
  return 0;
}

// ---- add ----

type Pick = { path: string; machine: string } | { url: string };

async function pick(client: McpClient, out: Out, machine: string | undefined): Promise<Pick> {
  const spinner = tty.spinner();
  spinner.start("Looking for repos on your machines and GitHub…");
  let found;
  try {
    found = await call(client, "project_discover", { machineId: machine ?? null });
  } finally {
    spinner.stop("Found");
  }
  const items: tty.Item<Pick | "paste">[] = [];
  for (const m of Array.isArray(found?.machines) ? found.machines : []) {
    const id = s(m, "/machineId");
    for (const r of Array.isArray(m.repos) ? m.repos : []) {
      if (r.projectId !== undefined) continue;
      items.push({
        value: { machine: id, path: s(r, "/path") },
        label: s(r, "/name"),
        hint: `${id} · ${tilde(s(r, "/path"))} · ${s(r, "/remote")}`,
      });
    }
    if (m.problem !== undefined) out.info(`${id}: ${s(m.problem, "/message")}`);
  }
  const github = found?.github ?? {};
  for (const r of Array.isArray(github.repos) ? github.repos : []) {
    if (Array.isArray(r.checkouts) && r.checkouts.length > 0) continue;
    const priv = r.private === true ? "private · " : "";
    items.push({ value: { url: s(r, "/url") }, label: s(r, "/repo"), hint: `clone · ${priv}gh on ${s(github, "/ghOn")}` });
  }
  if (github.problem !== undefined) out.info(`${s(github.problem, "/message")} (${s(github.problem, "/fix")})`);
  items.push({ value: "paste", label: "Paste a GitHub URL", hint: "or owner/repo" });
  const choice = await tty.select("Which repo?", items);
  if (choice !== "paste") return choice;
  const url = await tty.input("GitHub repo", {
    placeholder: "https://github.com/owner/repo",
    validate: (t) => {
      const src = addSource(t);
      return src && "github" in src ? undefined : "a GitHub URL or owner/repo";
    },
  });
  return { url };
}

async function add(client: McpClient, out: Out, v: Parsed, home: string) {
  if (out.tty) tty.intro("Add a bot");
  if (v.str("machine") !== undefined) {
    throw new Stop(2, "bots aren't tied to a machine: leave out --machine");
  }
  const newName = v.str("new");
  if (newName !== undefined) return addNew(client, out, v, newName);
  const text = v.positionals[0];
  let picked: Pick;
  if (text !== undefined) {
    const source = addSource(text);
    if (source === undefined) throw new Stop(2, NEITHER(text));
    picked =
      "path" in source
        ? { machine: localMachine(home), path: resolveUserPath(source.path, process.cwd(), homeDir()) }
        : { url: text };
  } else if (out.tty) {
    picked = await pick(client, out, undefined);
  } else {
    throw new Stop(2, "give a path or a GitHub URL (or run it in a terminal to pick one)");
  }
  const input: Record<string, unknown> = { title: v.str("title") ?? null };
  if ("path" in picked) {
    input.machineId = picked.machine;
    input.path = picked.path;
  } else {
    input.url = picked.url;
    input.dest = v.str("dest") ?? null;
    const preview = await call(client, "project_add", { ...input, dryRun: true });
    const target = preview?.clone ?? {};
    const dest = s(target, "/path");
    if (out.tty) out.info(describe(preview?.inspect ?? null));
    const same = target.sameRemote === true;
    if (v.flag("use-existing")) input.useExisting = true;
    else if (same && v.str("dest") === undefined) {
      if (!out.tty) {
        throw new Stop(
          3,
          `already cloned at ${dest}`,
          "Pass --use-existing to add that checkout, or --dest <dir> to clone elsewhere",
        );
      }
      const useIt = await tty.confirm(`Already cloned at ${tilde(dest)}. Add that checkout?`, true).catch(() => false);
      if (!useIt) throw new Stop(1, "not added", "Clone somewhere else with --dest <dir>");
      input.useExisting = true;
    } else if (out.tty && dest !== "") {
      const go = await tty.confirm(`Clone into ${tilde(dest)}?`, true).catch(() => false);
      if (!go) return;
    }
  }
  const head = await call(client, "events_wait", { timeoutSec: 0 });
  const cursor = head?.cursor ?? 0;
  const added = await call(client, "project_add", input);
  const machine = s(added, "/machineId");
  const path = s(added, "/path");
  if (typeof added?.addId !== "string") {
    out.success(`${tilde(path)} ${added?.created === true ? "added" : "is already a bot"}`);
    out.info(describe(added?.inspect ?? null));
    return finish(out);
  }
  const event = await followClone(client, out, machine, path, added.addId, cursor);
  out.info(describe(event?.data?.inspect ?? null));
  finish(out);
}

async function addNew(client: McpClient, out: Out, v: Parsed, name: string) {
  const input: Record<string, unknown> = { create: true, title: name };
  const dest = v.str("dest");
  if (dest !== undefined) {
    if (!dest.startsWith("/")) {
      throw new Stop(
        2,
        `--dest ${dest} is not a full path`,
        "Give it starting with /, or leave it out for ~/fleetd/projects/<name>",
      );
    }
    input.path = dest;
  }
  if (v.flag("no-git")) input.gitInit = false;
  const added = await call(client, "project_add", input);
  out.success(`${name} made`);
  out.info(describe(added?.inspect ?? null));
  finish(out);
}

/** Follows a clone's events to its `project.added`; its `project.add_failed` stops. */
async function followClone(
  client: McpClient,
  out: Out,
  machine: string,
  path: string,
  addId: string,
  cursor: unknown,
): Promise<any> {
  const bar = out.tty ? tty.progressBar(100) : undefined;
  bar?.start(`Cloning into ${tilde(path)}`);
  if (!out.tty) println(`cloning into ${path}`);
  let lastPhase = "";
  let heard = Date.now();
  for (;;) {
    if (Date.now() - heard > QUIET_LIMIT_MS) {
      bar?.error("no word from the clone");
      throw new Stop(
        1,
        `no progress from the clone for ${QUIET_LIMIT_MS / 60_000} minutes`,
        "fleetd project list shows whether it was added; else add it again",
      );
    }
    const page = await call(client, "events_wait", {
      cursor,
      timeoutSec: 50,
      machineId: machine,
      types: ["project.clone_progress", "project.added", "project.add_failed"],
    });
    cursor = page?.cursor ?? cursor;
    for (const e of Array.isArray(page?.events) ? page.events : []) {
      if (s(e, "/data/addId") !== addId) continue;
      heard = Date.now();
      const type = s(e, "/type");
      if (type === "project.clone_progress") {
        const phase = s(e, "/data/phase").replaceAll("_", " ");
        const pct = typeof e.data?.percent === "number" ? e.data.percent : undefined;
        if (bar) {
          bar.setPosition(pct ?? 0);
          bar.setMessage(`${phase} ${s(e, "/data/detail")}`);
        } else if (phase !== lastPhase) println(`  ${phase}`);
        lastPhase = phase;
      } else if (type === "project.added") {
        const done = `${tilde(path)} cloned and added`;
        if (bar) bar.stop(done);
        else println(`✓ ${done}`);
        return e;
      } else {
        bar?.error("clone failed");
        throw new Stop(1, s(e, "/data/message"), typeof e.data?.fix === "string" ? e.data.fix : undefined);
      }
    }
  }
}

function finish(out: Out) {
  const next =
    "Write to its lead in the app's chat, or from any agent with chat_send; it starts as the bot is made.";
  if (out.tty) tty.outro(next);
  else println(next);
}
