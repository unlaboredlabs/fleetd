// What people and agents ask of share links, as the hub answers it (hub/share_links/tools.ts): make one for a port
// (the open one of that port renewed), list, renew, stop, open one already signed in (the apps' "Open preview"), and
// the admin switch. An agent's `share_port` is a lead call (its session is its computer's on fleetd's computers); a
// person's names the machine.
//
// A link is refused while the service has no preview domain (PREVIEW_DOMAIN), while the workspace's admin turned links
// off, while the operator did, past MAX_OPEN open at once, and for a machine the workspace hasn't.
import type { ProjectRef, ShareLinkOpenInput, ShareLinkOpenOutput, ShareLinkRenewInput, ShareLinkRevokeInput, ShareLinksSettingsSetInput, SharePortInput, ThreadRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { enterUrl, isPort, lifeMinutes, MAX_MINUTES, MAX_OPEN, newPreviewName, safePath } from "fleetd/hub/share_links/rules";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, type Caller, isHuman, requireRole, type Service, type Tx } from "../area.ts";
import { type Actor, audit } from "../audit/record.ts";
import { administrator } from "../people/tools.ts";
import { freshComputer } from "../plugs.ts";
import { previewUrlRefusal } from "../plugs/words.ts";
import { settingsPath } from "../settings_path.ts";
import { gate, linksAt, ownAddress } from "./gate.ts";
import { agentMachines, KEEP_MS, keepUntil, keptAfter } from "./kept.ts";
import { previews } from "./limits.ts";
import { restartable, served, serverNext } from "./serve.ts";
import * as rows from "./rows.ts";
import type { LinkRow, MadeBy } from "./rows.ts";

const PAGE = settingsPath("Machines", "Share links");
const NO_DOMAIN = () => new ToolError("failed", "Share links aren't set up on this service yet.", "Open the app in the agent's browser for now.");
const OFF = () => new ToolError("forbidden", "Share links are off in this workspace.", `An owner or admin turns them on in ${PAGE}.`);
const OPS_OFF = () => new ToolError("forbidden", "fleetd has paused share links for now.", "Try again later.");
const NONE = () => new ToolError("not_found", "That share link has ended or doesn't exist.", "Make a new one: share_port with the port.");
const BAD_MINUTES = () => new ToolError("invalid", `minutes: how long the link lasts, 1 to ${MAX_MINUTES}.`);

/** Where links live (./gate.ts linksAt), or the refusal while there is no preview domain. */
function domainOf(service: Service): string {
  const origin = linksAt(service);
  if (origin === undefined) throw ownAddress(service).is?.none() ?? NO_DOMAIN();
  return origin;
}

const where = (l: LinkRow) => `port ${l.port} on ${l.machineId === RUNNER_ID ? "an agent's computer" : l.machineId}`;

export type Make = {
  machineId: string;
  port: unknown;
  minutes?: unknown;
  label?: unknown;
  threadRef?: ThreadRef;
  projectRef?: ProjectRef;
  by: MadeBy;
  actor: Actor;
  /** The shell command that serves the port, and its folder: an agent's. */
  command?: string;
  cwd?: string;
};

/** A new link, or the open one of the same port renewed; its line written. */
export async function make(service: Service, tx: Tx, team: string, m: Make): Promise<LinkRow> {
  domainOf(service);
  if (previews(service).isOff(team)) throw OPS_OFF();
  if (!(await rows.enabled(tx))) throw OFF();
  const port = m.port;
  if (!isPort(port)) throw new ToolError("invalid", "port: the dev server's TCP port on its machine, 1 to 65535.");
  const minutes = lifeMinutes(m.minutes);
  if (minutes === undefined) throw BAD_MINUTES();
  const label = typeof m.label === "string" && m.label.trim() !== "" ? m.label.trim().slice(0, 120) : undefined;
  if (m.machineId === RUNNER_ID) {
    if (!m.threadRef) throw new ToolError("invalid", "A link on fleetd's computers is made by the agent whose computer it is: ask it to share its port.");
  } else {
    const [known] = await tx`select 1 from machines where machine_id = ${m.machineId}`;
    if (!known) throw new ToolError("not_found", `This workspace has no machine called ${m.machineId}.`);
  }
  const now = service.clock.now();
  const expiresMs = now + minutes * 60_000;
  const open = await rows.openLinks(tx, now);
  // On fleetd's computers each session's computer is its own: the same port of another session's is another link.
  const already = open.find((l) => l.machineId === m.machineId && l.port === port && (m.machineId !== RUNNER_ID || l.threadRef?.threadId === m.threadRef?.threadId));
  if (already) {
    const renewed = {
      ...already,
      expiresMs: Math.max(expiresMs, already.expiresMs),
      ...(label !== undefined ? { label } : {}),
      ...(m.command !== undefined ? { command: m.command, ...(m.cwd !== undefined ? { cwd: m.cwd } : {}) } : {}),
    };
    await rows.setExpiry(tx, already.name, renewed.expiresMs, label);
    if (m.command !== undefined) await rows.setCommand(tx, already.name, m.command, m.cwd);
    await rows.said(tx, service.clock, "renew", renewed, m.actor, `Renewed the share link of ${where(renewed)}`);
    keptAfter(service, tx, [m.machineId]);
    return renewed;
  }
  if ((await rows.openCount(tx, now)) >= MAX_OPEN) throw new ToolError("invalid", `This workspace has ${MAX_OPEN} share links open, the most it holds.`, `Stop one you no longer need in ${PAGE}.`);
  const link = await rows.insert(tx, {
    name: newPreviewName(),
    machineId: m.machineId,
    port,
    ...(label !== undefined ? { label } : {}),
    ...(m.threadRef ? { threadRef: m.threadRef } : {}),
    ...(m.projectRef ? { projectRef: m.projectRef } : {}),
    createdBy: m.by,
    createdMs: now,
    expiresMs,
    ...(m.command !== undefined ? { command: m.command } : {}),
    ...(m.cwd !== undefined ? { cwd: m.cwd } : {}),
  });
  await rows.said(tx, service.clock, "create", link, m.actor, `Shared ${where(link)} for ${minutes} minutes`);
  keptAfter(service, tx, [m.machineId]);
  return link;
}

/** The caller's person, a member now, from their own device: else the refusal. */
async function member(tx: Tx, caller: Caller): Promise<{ personId: string; name: string }> {
  const personId = isHuman(caller) ? caller.person?.personId : undefined;
  const [p] = personId === undefined ? [] : await tx<{ name: string }[]>`select name from people where person_id = ${personId} and removed_ms is null`;
  if (personId === undefined || !p) throw new ToolError("forbidden", "Only the workspace's members open and make share links, from their own devices.");
  return { personId, name: p.name };
}

/** Who acted, as the audit log says it. */
const actorOf = (caller: Caller): Actor => (isHuman(caller) && caller.person ? { kind: "person", personId: caller.person.personId } : { kind: "agent", name: caller.name });

// ── Tools ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A person's `share_port`: the machine they pick. */
export async function sharePort(service: Service, tx: Tx, team: string, caller: Caller, input: SharePortInput) {
  const domain = domainOf(service);
  const who = await member(tx, caller);
  // A key limited to some machines shares only their ports, as on the hub: a link is a way into the machine's own loopback.
  requireRole(caller, "operate", input.machineId);
  if (input.machineId === RUNNER_ID) throw new ToolError("invalid", "A link on fleetd's computers is made by the agent whose computer it is: ask it to share its port.");
  const link = await make(service, tx, team, {
    machineId: input.machineId,
    port: input.port,
    minutes: input.minutes,
    label: input.label,
    by: { kind: "person", ...who },
    actor: { kind: "person", personId: who.personId },
  });
  return { link: rows.shown(domain, link) };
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

/** An agent's `share_port` (a lead call): the machine its session runs on, its computer's on fleetd's computers. */
export async function sharePortCall(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) {
  const domain = domainOf(service);
  const machineId = caller.via ?? caller.projectRef.machineId;
  if (!caller.threadId) throw new ToolError("forbidden", "share_port is an agent's, from its own session.");
  const threadRef: ThreadRef = { machineId, threadId: caller.threadId };
  const name = caller.agent.kind === "task" ? "An agent" : "The lead";
  const command = commandOf(call.command);
  const cwd = cwdOf(call.cwd);
  const [link, fresh] = await service.db.transaction(team, (tx) => Promise.all([
    make(service, tx, team, {
      machineId,
      port: call.port,
      minutes: call.minutes,
      label: call.label,
      threadRef,
      projectRef: caller.projectRef,
      by: { kind: "agent", name },
      actor: { kind: "agent", name },
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    }),
    machineId === RUNNER_ID && freshComputer(tx, threadRef.threadId),
  ]));
  const shown = rows.shown(domain, link);
  // fleetd starts the command when the port doesn't answer yet, and says how it went.
  const server = ` ${serverNext(link, link.command !== undefined ? await served(service, team, link, true) : undefined)}`;
  return {
    link: shown,
    block: { v: 1, kind: "preview", name: link.name, port: link.port, ...(link.label !== undefined ? { label: link.label } : {}) },
    next:
      "Put the block in your message (a lead) or your result (a task) as a ```fleetd-block fence: the chat shows it as an Open preview card. " +
      `Only the workspace's signed-in members open it, until ${shown.expiresAt} at the latest: it ends sooner if your order closes. share_port again renews it. ` +
      (fresh ? `This is a fresh computer. The preview stops when your agent ends and fleetd destroys the computer.${server}` : machineId === RUNNER_ID
        ? `The dev server keeps running on your computer after you end, while the link is open, at most ${KEEP_MS / 3_600_000} hours past your last step unless a person renews it; then fleetd stops it and the computer.${server}`
        : `The server keeps running after you end, until the link ends; then fleetd stops it.${server}`),
  };
}

/** `share_links_list`: the open links of the machines the caller reads. */
export async function list(service: Service, tx: Tx, caller: Caller) {
  const origin = linksAt(service);
  const [links, enabled] = await Promise.all([
    origin === undefined ? Promise.resolve([]) : rows.openLinks(tx, service.clock.now()),
    rows.enabled(tx),
  ]);
  return { enabled, links: links.filter((l) => allows(caller, "read", l.machineId)).map((l) => rows.shown(origin as string, l)), ...(origin === undefined ? {} : { previewUrl: origin }) };
}

/** An open link, or the refusal. */
async function openOne(service: Service, tx: Tx, name: unknown): Promise<LinkRow> {
  const l = typeof name === "string" ? await rows.link(tx, name) : undefined;
  if (!l || !rows.opens(l, service.clock.now())) throw NONE();
  return l;
}

export async function renew(service: Service, tx: Tx, caller: Caller, input: ShareLinkRenewInput) {
  const domain = domainOf(service);
  const l = await openOne(service, tx, input.name);
  requireRole(caller, "operate", l.machineId);
  const minutes = lifeMinutes(input.minutes);
  if (minutes === undefined) throw BAD_MINUTES();
  const renewed = { ...l, expiresMs: service.clock.now() + minutes * 60_000 };
  await rows.setExpiry(tx, l.name, renewed.expiresMs);
  await rows.said(tx, service.clock, "renew", renewed, actorOf(caller), `Renewed the share link of ${where(renewed)} for ${minutes} minutes`);
  // A person's own renew keeps an agent's computer up to the link's new end; an agent's keeps it no longer (./kept.ts).
  if (isHuman(caller) && l.machineId === RUNNER_ID) await keepUntil(tx, l.name, renewed.expiresMs);
  keptAfter(service, tx, [l.machineId]);
  return { link: rows.shown(domain, renewed) };
}

export async function revoke(service: Service, tx: Tx, team: string, caller: Caller, input: ShareLinkRevokeInput) {
  const l = await openOne(service, tx, input.name);
  requireRole(caller, "operate", l.machineId);
  await rows.revoke(tx, l.name, service.clock.now());
  await rows.said(tx, service.clock, "revoke", l, actorOf(caller), `Stopped the share link of ${where(l)}`);
  keptAfter(service, tx, [l.machineId]);
  gate(service).forget(team, l.name);
  gate(service).seen.delete(l.name);
  return {};
}

/**
 * `share_link_open`: the link's address with a one-time code, so the app opens it already signed in. Its port is
 * checked first (./serve.ts): while nothing answers there it says the preview stopped and whether the caller's Restart
 * can start it, and with `restart` it starts the link's command again first. Opening takes read on the link's machine,
 * a Restart operate, as `share_port` does. It holds no transaction while the machine works.
 */
export async function openLink(service: Service, team: string, caller: Caller, input: ShareLinkOpenInput): Promise<ShareLinkOpenOutput> {
  const domain = domainOf(service);
  const ready = async (tx: Tx) => {
    const who = await member(tx, caller);
    if (!(await rows.enabled(tx))) throw OFF();
    const l = await openOne(service, tx, input.name);
    requireRole(caller, input.restart === true ? "operate" : "read", l.machineId);
    return { who, l };
  };
  const { l } = await service.db.transaction(team, ready);
  const out = await served(service, team, l, input.restart === true && restartable(l));
  if (out !== undefined && !out.answering) return { stopped: true, restartable: restartable(l) && allows(caller, "operate", l.machineId), ...(input.restart === true && out.why ? { why: out.why } : {}) };
  return await service.db.transaction(team, async (tx) => {
    const { who } = await ready(tx);
    const to = safePath(input.to);
    const code = await rows.mintCode(tx, service.clock, l.name, who.personId, to);
    return { url: enterUrl(domain, l.name, code, to) };
  });
}

/** `share_links_settings_set`: the admin switch, and the address where the workspace sets its own (./gate.ts OwnAddress); else it is the service's (PREVIEW_DOMAIN). */
export async function settingsSet(service: Service, tx: Tx, team: string, caller: Caller, input: ShareLinksSettingsSetInput) {
  if (!(await administrator(tx, caller))) throw new ToolError("forbidden", "Only the workspace's owners and admins turn share links on or off and set where they live.");
  const own = ownAddress(service).is;
  if (own && input.previewUrl !== undefined) {
    own.set(input.previewUrl);
    await audit(tx, service.clock, { kind: "workspace.settings", actor: actorOf(caller), target: "Share links", summary: `Set the share links' address to ${own.origin() ?? "none"}` });
  } else if (input.previewUrl !== undefined && input.previewUrl.trim() !== "") throw new ToolError("invalid", previewUrlRefusal());
  if (input.enabled !== undefined && input.enabled !== (await rows.enabled(tx))) {
    await rows.setEnabled(tx, input.enabled);
    keptAfter(service, tx, await agentMachines(tx, service.clock.now()));
    await audit(tx, service.clock, {
      kind: "share_link.switch",
      actor: actorOf(caller),
      target: "Share links",
      summary: input.enabled ? "Turned share links on" : "Turned share links off",
      data: { enabled: input.enabled },
    });
    if (!input.enabled) {
      for (const [name, s] of gate(service).seen) {
        if (s.team !== team) continue;
        gate(service).forget(team, name);
        gate(service).seen.delete(name);
      }
    }
  }
  const origin = linksAt(service);
  return { enabled: await rows.enabled(tx), ...(origin === undefined ? {} : { previewUrl: origin }) };
}
