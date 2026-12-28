// What this area reaches in other areas, each behind a small interface (the hub's `hub.area(…)` ports and its
// link/node_port.ts, mcp_oauth's box key, chat's `system_line`): the area's own functions. A test sets its own on its
// instance (`ports(instance.service).machines = …`): per instance, never module-level.
//
// - `Machines`: the link area's (`machineLink`, `links(service).request`, `machineIds`, `machineBoxKey`).
// - `TeamBox`: the vault's (`seal`, `open`, `boxPublicKey`, `openBox`, `sealTo`).
// - `Chat`: the chat area's `systemLine`.
// - `Keys`: whether the device that started a sign-in is still live (the keys area's `getKey`; a port so a test can
//   stand in).
// - `Projects`: a project's settings (its maker, archive): the projects area's `kept`.
import type { ProjectRef } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import type { SessionResult } from "fleetd/shared/sessions";
import { ToolError } from "fleetd/shared/errors";
import type { Tx } from "../area.ts";
import { perInstance, type Service } from "../area.ts";
import { getKey } from "../keys/index.ts";
import { links, machineBoxKey, machineIds, machineLink } from "../link/area.ts";
import { type ChatActivityTone, recordActivity } from "../chat/area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { kept as projectKept } from "../projects/store.ts";
import { boxPublicKey, openBox, sealTo, open as vaultOpen, seal as vaultSeal } from "../vault/team_keys.ts";

/** A team's machines as this area reaches them, from any instance and outside a transaction. */
export type Machines = {
  /** The machine's node is linked now. */
  linked(team: string, machineId: string): Promise<boolean>;
  /** The linked node lists `cap`. */
  can(team: string, machineId: string, cap: string): Promise<boolean>;
  /** One session call (`mcp_secrets`, `mcp_test`): its output, or a ToolError in the hub's words. */
  sessionCall(team: string, machineId: string, call: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The team's machine ids, sorted. */
  ids(team: string): Promise<string[]>;
  /** The machine's box public key (base64), from its last hello. */
  boxKey(team: string, machineId: string): Promise<string | undefined>;
};

/** The refusal for a machine that isn't linked, in the hub's words. */
export const offline = (m: string) => new ToolError("machine_offline", `Machine ${m} is offline.`, `Start the node on ${m} or check its network, then retry.`);

/** How long each session call waits for its node (the hub's link/node_port.ts `CALLS`). */
/** `mcp_test`: fleetd's computers test a stdio or SSE server on one made for the test, with the same room the 1Password
 * test has (src/vault/node.ts). */
const WAIT_SEC: Readonly<Record<string, number>> = { mcp_secrets: 15, mcp_test: 230 };
/** The executor's operation each call reports under (the hub's link/node_port.ts `CALLS`). */
const OPERATION: Readonly<Record<string, string>> = { mcp_secrets: "project", mcp_test: "read" };
const FIX = "Retry; if it keeps failing, check the machine with fleetd_status.";

/**
 * The link area's: each read in a short transaction of its own, a session call to whichever instance holds the
 * machine's socket, waited for with no transaction open. As the hub's `fromExecutor` words them: a node that isn't
 * linked is the offline machine; a node that refused, a link lost mid-call or no answer in time is `failed`,
 * "the node on <machine> refused or failed the <operation> request: <why>".
 */
export const linkMachines = (service: Service): Machines => {
  const state = (team: string, m: string) => service.db.transaction(team, (tx) => machineLink(tx, m));
  return {
    linked: async (team, m) => (await state(team, m))?.linked === true,
    can: async (team, m, cap) => {
      const link = await state(team, m);
      return link?.linked === true && link.capabilities.includes(cap);
    },
    ids: (team) => service.db.transaction(team, (tx) => machineIds(tx)),
    boxKey: (team, m) => service.db.transaction(team, (tx) => machineBoxKey(tx, m)),
    async sessionCall(team, m, call) {
      const failed = (why: string, fix: string) => new ToolError("failed", `the node on ${m} refused or failed the ${OPERATION[call.op] ?? "read"} request: ${why}`, fix);
      let reply: { result?: SessionResult };
      try {
        reply = (await links(service).request(team, m, { t: "session_call", id: "", call } as never, { waitSec: WAIT_SEC[call.op] ?? 15 })) as { result?: SessionResult };
      } catch (e) {
        if (e instanceof NodeCommandError && e.reason === "offline") throw offline(m);
        throw failed(e instanceof Error ? e.message : String(e), FIX);
      }
      const result = reply.result;
      if (result && "err" in result) throw failed(result.err.message || "no reason given", result.err.fix ?? FIX);
      return (result && "ok" in result ? result.ok : {}) as Record<string, unknown>;
    },
  };
};

/**
 * The team's keys, from the vault (its src/vault/team_keys.ts, each function taking `{ tx, service }`): what the
 * service keeps sealed (tokens, client secrets) under the team's data key, and the team's X25519 box key, which the
 * apps seal what they hand the service to (a person's own OAuth client secret). What an app
 * sealed is opened, trimmed and sealed again to keep, as the hub does; never kept as it came.
 */
export type TeamBox = {
  /** Kept at rest for the transaction's team. */
  seal(tx: Tx, plain: Uint8Array): Promise<Uint8Array>;
  /** What `seal` made; undefined when it isn't this team's. */
  open(tx: Tx, sealed: Uint8Array): Promise<Uint8Array | undefined>;
  /** The box public key, standard base64: what the app seals to. */
  boxPublicKey(tx: Tx): Promise<string>;
  /** A sealed box an app made to that key; undefined when it isn't one. */
  openBox(tx: Tx, sealed: Uint8Array): Promise<Uint8Array | undefined>;
  /** A sealed box to a machine's box key. */
  sealTo(publicKey: Uint8Array, plain: Uint8Array): Uint8Array;
};

/** The vault's, inside the caller's transaction. */
export const vaultBox = (service: Service): TeamBox => ({
  seal: (tx, plain) => vaultSeal({ tx, service }, plain),
  open: (tx, sealed) => vaultOpen({ tx, service }, sealed),
  boxPublicKey: (tx) => boxPublicKey({ tx, service }),
  openBox: (tx, sealed) => openBox({ tx, service }, sealed),
  sealTo,
});

/** A connection status notice (Activity + optional lead wake when broken), in the transaction of what it tells. */
export type Chat = { say(tx: Tx, r: ProjectRef, text: string, opts?: { label?: string; tone?: ChatActivityTone; wake?: string }): Promise<void> };
export const chatLines = (service: Service): Chat => ({
  say: async (tx, r, line, opts) => {
    await recordActivity(tx, service.clock, r, {
      kind: "connection",
      label: opts?.label ?? line,
      detail: line,
      text: line,
      ...(opts?.tone !== undefined ? { tone: opts.tone } : {}),
    });
    if (opts?.wake !== undefined) await wakeLead(tx, service.clock, r, { kind: "line", line: "request", text: opts.wake });
  },
});

/** The device that started a sign-in, at its end: still a key of the team, not revoked, its person not removed. */
export type Keys = { live(tx: Tx, keyId: string): Promise<boolean> };
export const KEYS: Keys = {
  // A person removed has their keys revoked in the same transaction.
  async live(tx, keyId) {
    const key = await getKey(tx, keyId);
    return key !== undefined && key.revokedAt === undefined;
  },
};

/** What the hub keeps of any project: its maker and archive. */
export type Kept = { createdBy?: { keyId: string; name: string }; archivedAt?: string };
export type Projects = { kept(tx: Tx, r: ProjectRef): Promise<Kept | undefined> };
export const PROJECTS: Projects = { kept: (tx, r) => projectKept(tx, r) };

export type Ports = { machines: Machines; box: TeamBox; chat: Chat; keys: Keys; projects: Projects };

export const ports = perInstance<Ports>((service) => ({
  machines: linkMachines(service),
  box: vaultBox(service),
  chat: chatLines(service),
  keys: KEYS,
  projects: PROJECTS,
}));

/** The service's own words when a sealed value won't open: never what it held. */
export const text = (bytes: Uint8Array | undefined): string | undefined => {
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

export type { Service };
