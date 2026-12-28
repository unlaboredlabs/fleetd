// Share links' tools: `share_port` (a person's device names the machine; an agent's comes as a lead call from its
// own session, its machine the session's), `share_links_list`, `share_link_renew`, `share_link_revoke`,
// `share_link_open` (a signed-in device's one-time way in) and the admins' `share_links_settings_set`. Each change is
// an audit row of its own (`share_link.*`), written here, as an agent's share is no registry call.
//
// An agent's share may name the `command` that serves the port: fleetd starts it on the machine itself (node/share/
// serve.ts), past the agent's turn, until the link ends. `share_link_open` checks the port first: when nothing answers
// it says the preview stopped instead of opening a dead page, and with `restart` it starts the command again.
import type { AuditActor, MachineId, ShareLink, ShareLinkOpenOutput, SharePortOutput } from "../../shared/contracts.ts";
import { CAP_PREVIEW_SERVE } from "../../shared/share_kept.ts";
import { ToolError } from "../../shared/errors.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { isHuman, readable, requireRole } from "../api/grants.ts";
import { allows } from "../auth/allows.ts";
import { actorOf, botOf } from "../audit/record.ts";
import { auditLog } from "../audit/store.ts";
import { sessionOf } from "../intake/chat_file.ts";
import { executors } from "../executor/index.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { link as nodes } from "../link/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { people } from "../people/store.ts";
import { administrator } from "../people/tools.ts";
import { checkPreviewUrl, CODE_MS, enterUrl, isPort, lifeMinutes, MAX_MINUTES, MAX_OPEN, NAME, newToken } from "./rules.ts";
import { sendKept } from "./kept.ts";
import { codes, cut } from "./serve.ts";
import { type Held, isOpen, shareLinks, shown } from "./store.ts";

const PAGE = settingsPath("Machines", "Share links");

const off = () =>
  new ToolError("forbidden", "Share links are off in this workspace.", `An owner or admin turns them on in ${PAGE}.`);

const noAddress = () =>
  new ToolError(
    "failed",
    "This workspace has no preview address yet, so a share link has nowhere to live.",
    `An owner or admin sets one in ${PAGE}: a wildcard name of its own, like https://preview.example.com (the docs' Share links page says how).`,
  );

const badMinutes = () => new ToolError("invalid", `minutes: 1 to ${MAX_MINUTES}.`);

/** The preview address links live under, or the refusal to make one without it. */
function base(hub: Hub): string {
  const url = shareLinks(hub).setting("preview_url");
  if (!url) throw noAddress();
  return url;
}

/** A link's row for `name`, open; else not_found. */
function openLink(hub: Hub, name: unknown): Held {
  const l = typeof name === "string" && NAME.test(name) ? shareLinks(hub).get(name) : undefined;
  if (!l || !isOpen(l, hub.clock.now())) {
    throw new ToolError("not_found", "That share link has ended or never was.", "Make a new one: share_port with the port.");
  }
  return l;
}

const audit = (hub: Hub, kind: string, actor: AuditActor, l: Held, summary: string, projectRef?: { machineId: string; projectId: string }) =>
  auditLog(hub).record({
    kind,
    actor,
    ...(projectRef ? { bot: botOf(hub, projectRef) } : {}),
    target: l.name,
    summary,
    data: { machine: l.machineId, port: l.port, expiresAt: new Date(l.expiresMs).toISOString() },
  });

const where = (l: Held) => `port ${l.port} on ${l.machineId}`;

export type Share = {
  machineId: MachineId;
  port: unknown;
  minutes?: unknown;
  label?: unknown;
  actor: AuditActor;
  projectId?: string;
  threadId?: string;
  /** The shell command that serves the port, and its folder: an agent's. */
  command?: string;
  cwd?: string;
};

/** Shares a port: a new link, or the open one of that port renewed. */
export function share(hub: Hub, s: Share): ShareLink {
  const sl = shareLinks(hub);
  if (!sl.enabled()) throw off();
  const at = base(hub);
  if (!isPort(s.port)) throw new ToolError("invalid", "port: the dev server's TCP port on its machine, 1 to 65535.");
  const minutes = lifeMinutes(s.minutes);
  if (minutes === undefined) throw badMinutes();
  const label = typeof s.label === "string" && s.label.trim() !== "" ? s.label.trim().slice(0, 120) : undefined;
  const known = hub.db.conn.query("SELECT 1 FROM machines WHERE machine_id = ?").get(s.machineId);
  if (!known) throw new ToolError("not_found", `This workspace has no machine ${s.machineId}.`);
  const expiresMs = hub.clock.now() + minutes * 60_000;
  const ref = s.projectId !== undefined ? { machineId: s.machineId, projectId: s.projectId } : undefined;
  const already = sl.openAt(s.machineId, s.port);
  if (already) {
    if (s.command !== undefined) sl.setCommand(already.name, s.command, s.cwd);
    const renewed = sl.renew(already.name, Math.max(expiresMs, already.expiresMs), label)!;
    audit(hub, "share_link.renew", s.actor, renewed, `Renewed the share link of ${where(renewed)}`, ref);
    sendKept(hub, renewed.machineId);
    return shown(renewed, at);
  }
  if (sl.open().length >= MAX_OPEN) {
    throw new ToolError("invalid", `This workspace has ${MAX_OPEN} share links open, the most it holds.`, `Stop one you no longer need in ${PAGE}.`);
  }
  const made = sl.create({
    machineId: s.machineId,
    port: s.port,
    ...(label !== undefined ? { label } : {}),
    createdBy: s.actor,
    ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
    ...(s.threadId !== undefined ? { threadId: s.threadId } : {}),
    expiresMs,
    ...(s.command !== undefined ? { command: s.command } : {}),
    ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
  });
  audit(hub, "share_link.create", s.actor, made, `Shared ${where(made)} for ${minutes} minutes`, ref);
  sendKept(hub, made.machineId);
  return shown(made, at);
}

/** A person's own device: a member of this workspace, signed in. */
function member(hub: Hub, caller: Caller): { personId: string; name: string } {
  const p = isHuman(caller) && caller.person !== undefined ? people(hub).get(caller.person.personId) : undefined;
  if (!p || p.removedAt !== undefined) {
    throw new ToolError("forbidden", "Only the workspace's members open and make share links, from their own devices.");
  }
  return { personId: p.personId, name: p.name };
}

/** How long a start waits for the machine: the node's own wait for the port (node/share/serve.ts), and some. */
const START_WAIT_MS = 45_000;

export type Served = { answering: boolean; started?: boolean; log?: string; why?: string };

/**
 * Asks the link's machine whether its port answers, and with `start`, when it doesn't, to start the link's command
 * there. Undefined when the machine can't say (offline, or a node from before `preview_serve`): the link is taken to
 * be up, as before.
 */
export async function served(hub: Hub, l: Held, start: boolean): Promise<Served | undefined> {
  if (!nodes(hub).can(l.machineId, CAP_PREVIEW_SERVE)) return undefined;
  const go = start && l.command !== undefined && l.threadId !== undefined;
  try {
    const out = await executors(hub).call(
      l.machineId,
      "read",
      {
        op: "preview_serve",
        ...(l.threadId !== undefined ? { thread: l.threadId } : {}),
        port: l.port,
        start: go,
        ...(go ? { command: l.command!, ...(l.cwd !== undefined ? { cwd: l.cwd } : {}), untilMs: l.expiresMs } : {}),
      },
      go ? START_WAIT_MS : 10_000,
    );
    if (out.kind !== "preview_serve") return undefined;
    if (go && l.cwd === undefined && out.cwd !== undefined) shareLinks(hub).setCwd(l.name, out.cwd);
    return { answering: out.answering, ...(out.started ? { started: true } : {}), ...(out.log ? { log: out.log } : {}), ...(out.why ? { why: out.why } : {}) };
  } catch {
    return undefined;
  }
}

/** An agent's `command`, or why it can't be one. */
function commandOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim() === "" || v.length > 2000 || /[\r\n]/.test(v)) {
    throw new ToolError("invalid", "command: the one-line shell command that serves the port, such as `npm run start -- --port 4173`.");
  }
  return v.trim();
}

/** An agent's `cwd`: a full path. */
function cwdOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v.startsWith("/") || v.length > 1000 || /[\r\n]/.test(v)) throw new ToolError("invalid", "cwd: a full path, starting with /.");
  return v;
}

/** The agent's share: its own session's machine, the agent named as the bot's. With a command, fleetd starts it there
 * when the port doesn't answer yet, and says how that went. */
async function agentShare(hub: Hub, caller: LeadCaller, call: Record<string, unknown>): Promise<SharePortOutput & { block: Record<string, unknown>; next: string }> {
  const session = sessionOf(hub, caller);
  const command = commandOf(call.command);
  const cwd = cwdOf(call.cwd);
  const link = share(hub, {
    machineId: session.machineId,
    port: call.port,
    minutes: call.minutes,
    label: call.label,
    actor: { kind: "agent", name: caller.agent.kind === "task" ? "An agent" : "The lead" },
    projectId: caller.projectRef.projectId,
    threadId: session.threadId,
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  });
  const held = shareLinks(hub).get(link.name)!;
  const out = held.command !== undefined ? await served(hub, held, true) : undefined;
  const server =
    held.command === undefined
      ? "Without a command, nobody can restart the server once it stops: share_port again with command to have fleetd run it."
      : out === undefined
        ? "Its machine didn't say whether the port answers."
        : out.answering
          ? `${out.started ? "fleetd started your command and keeps it running" : "The port answers. fleetd starts your command again if it stops, and keeps it running"} past your turn, until the link ends or your order closes.${out.log ? ` Its log: ${out.log}.` : ""}`
          : `The port doesn't answer: ${out.why ?? "nothing listens there."}${out.log ? ` Its log: ${out.log}.` : ""} Fix it and share_port again.`;
  const block = { v: 1, kind: "preview", name: link.name, port: link.port, ...(link.label !== undefined ? { label: link.label } : {}) };
  return {
    link,
    block,
    next:
      "Put the block in your message (a lead) or your result (a task) as a ```fleetd-block fence: the chat shows it as an Open preview card. " +
      `Only the workspace's signed-in members open it, until ${link.expiresAt} at the latest: it ends sooner if your order closes. share_port again renews it. ` +
      server,
  };
}

/** `share_link_open`'s answer while the port answers nothing: whether the caller's Restart can start it, and after one, why not. */
async function openOrStopped(hub: Hub, caller: Caller, l: Held, restart: boolean): Promise<ShareLinkOpenOutput | undefined> {
  const out = await served(hub, l, restart);
  if (out === undefined || out.answering) return undefined;
  const restartable = l.command !== undefined && l.threadId !== undefined && allows(caller, "operate", l.machineId);
  return { stopped: true, restartable, ...(restart && out.why ? { why: out.why } : {}) };
}

/** An order closed or an agent stopped: the links its agents made end, and the servers fleetd ran for them stop. */
export function endFor(hub: Hub, threads: string[], why: string): void {
  const sl = shareLinks(hub);
  const ended = sl.openOfThreads(threads);
  for (const l of ended) {
    sl.revoke(l.name);
    cut(hub, l.name);
    audit(hub, "share_link.revoke", { kind: "workspace", name: "fleetd" }, l, `Stopped the share link of ${where(l)}: ${why}`);
  }
  for (const machineId of new Set(ended.map((l) => l.machineId))) sendKept(hub, machineId);
}

export function registerLeadCalls(hub: Hub): void {
  leadCalls(hub).register("share_port", (caller, call) => agentShare(hub, caller, call));
}

export function register(tools: Registry): void {
  tools.add("share_port", (hub, caller, input) => {
    const who = member(hub, caller);
    // A key limited to some machines shares only their ports: a link is a way into the machine's own loopback.
    requireRole(caller, "operate", input.machineId);
    return { link: share(hub, { machineId: input.machineId, port: input.port, minutes: input.minutes, label: input.label, actor: { kind: "person", ...who } }) };
  });
  tools.add("share_links_list", (hub, caller) => {
    const sl = shareLinks(hub);
    const url = sl.setting("preview_url");
    return { enabled: sl.enabled(), links: url ? sl.open().filter((l) => readable(caller, l.machineId)).map((l) => shown(l, url)) : [], ...(url ? { previewUrl: url } : {}) };
  });
  tools.add("share_link_renew", (hub, caller, input) => {
    const l = openLink(hub, input.name);
    requireRole(caller, "operate", l.machineId);
    const minutes = lifeMinutes(input.minutes);
    if (minutes === undefined) throw badMinutes();
    const renewed = shareLinks(hub).renew(l.name, hub.clock.now() + minutes * 60_000)!;
    audit(hub, "share_link.renew", actorOf(hub, caller), renewed, `Renewed the share link of ${where(renewed)} for ${minutes} minutes`);
    sendKept(hub, renewed.machineId);
    return { link: shown(renewed, base(hub)) };
  });
  tools.add("share_link_revoke", (hub, caller, input) => {
    const l = openLink(hub, input.name);
    requireRole(caller, "operate", l.machineId);
    shareLinks(hub).revoke(l.name);
    cut(hub, l.name);
    audit(hub, "share_link.revoke", actorOf(hub, caller), l, `Stopped the share link of ${where(l)}`);
    sendKept(hub, l.machineId);
    return {};
  });
  tools.add("share_link_open", async (hub, caller, input) => {
    const who = member(hub, caller);
    if (!shareLinks(hub).enabled()) throw off();
    const l = openLink(hub, input.name);
    // A restart runs the link's command on its machine.
    requireRole(caller, input.restart === true ? "operate" : "read", l.machineId);
    const stopped = await openOrStopped(hub, caller, l, input.restart === true);
    if (stopped) return stopped;
    const code = newToken();
    codes(hub).put(code, { name: l.name, personId: who.personId, untilMs: hub.clock.now() + CODE_MS }, hub.clock.now());
    return { url: enterUrl(base(hub), l.name, code, input.to) };
  });
  tools.add("share_links_settings_set", (hub, caller, input) => {
    if (!administrator(hub, caller)) {
      throw new ToolError("forbidden", "Only the workspace's owners and admins turn share links on or off and set where they live.");
    }
    const sl = shareLinks(hub);
    const actor = actorOf(hub, caller);
    if (input.previewUrl !== undefined) {
      if (input.previewUrl.trim() === "") sl.set("preview_url", undefined);
      else {
        const checked = checkPreviewUrl(input.previewUrl, hub.url());
        if ("why" in checked) throw new ToolError("invalid", `previewUrl: ${checked.why}.`);
        sl.set("preview_url", checked.url);
      }
      auditLog(hub).record({ kind: "workspace.settings", actor, target: "Share links", summary: `Set the share links' address to ${sl.setting("preview_url") ?? "none"}` });
    }
    if (input.enabled !== undefined && input.enabled !== sl.enabled()) {
      sl.set("enabled", input.enabled ? "1" : "0");
      if (!input.enabled) for (const l of sl.open()) cut(hub, l.name);
      for (const machineId of new Set(sl.open().map((l) => l.machineId))) sendKept(hub, machineId);
      auditLog(hub).record({ kind: "share_link.switch", actor, target: "Share links", summary: input.enabled ? "Turned share links on" : "Turned share links off" });
    }
    const url = sl.setting("preview_url");
    return { enabled: sl.enabled(), ...(url ? { previewUrl: url } : {}) };
  });
}
