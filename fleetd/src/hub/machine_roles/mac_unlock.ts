import type { MacUnlockInput, MacUnlockOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { MAC_UNLOCK, validAddress, type UnlockAction, type UnlockReply } from "../../shared/mac_unlock.ts";
import type { NodeActionResult } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { allowsEverywhere, requireHuman, unknownMachine } from "../api/refusals.ts";
import { link } from "../link/index.ts";
import { store } from "../store/hub_store.ts";
import { request } from "./calls.ts";

type Pair = {
  peer_id: string;
  mac_key: string;
  peer_key: string;
  address: string;
  pairing: string;
  accepted_offline_since: string | null;
};

async function ask(hub: Hub, machine: string, unlock: UnlockAction): Promise<UnlockReply> {
  try {
    const result = await request<NodeActionResult>(hub, machine, { t: "node_action", action: MAC_UNLOCK, unlock }, 12_000);
    if (result.ok) {
      const reply = JSON.parse(result.message) as UnlockReply;
      switch (reply.state) {
        case "address": {
          if (unlock.act !== "address" || !Array.isArray(reply.addresses) || reply.addresses.length > 8) break;
          const addresses = reply.addresses.map(({ host, user, hostKey }) => ({ host, user, hostKey }));
          if (addresses.every(validAddress)) return { state: "address", addresses };
          break;
        }
        case "locked": case "retry":
          if (/^[A-Za-z0-9+/]{43}=$/.test(reply.key)) return { state: reply.state, key: reply.key };
          break;
        case "paired": case "expired": case "unverified": case "unreachable": case "setup": case "unsupported": case "unknown": case "accepted":
          return { state: reply.state };
      }
    }
  } catch {}
  return { state: unlock.act === "answer" ? "unknown" : "unreachable" };
}

export async function macUnlock(hub: Hub, caller: Caller, input: MacUnlockInput): Promise<MacUnlockOutput> {
  requireHuman(caller, MAC_UNLOCK);
  if (!allowsEverywhere(caller, "admin")) throw new ToolError("forbidden", "Only a workspace admin can set up or unlock the Mac.");
  const { machineId, act, peerId, key, sealed } = input;
  const machines = store(hub);
  const mac = machines.machineGet(machineId);
  if (!mac?.agentsMac) throw unknownMachine(machineId);
  const database = hub.db.conn;
  const paired = () => database.query<Pair, [string]>("SELECT * FROM mac_unlock WHERE machine_id = ?").get(machineId);
  const nodes = hub.auth.nodes;
  const macKey = nodes.nodePubKey(machineId);
  const online = () => machines.machineGet(machineId)?.status !== "offline";
  const peers = () => machines.machinesList().filter((machine) => !machine.runner && !machine.agentsMac && machine.status !== "offline" &&
    link(hub).can(machine.machineId, MAC_UNLOCK) && nodes.nodePubKey(machine.machineId)).map((machine) => machine.machineId);
  if (act === "unpair") database.query("DELETE FROM mac_unlock WHERE machine_id = ?").run(machineId);
  const pair = paired();
  if (act === "status" || act === "unpair") {
    if (online() && !link(hub).can(machineId, MAC_UNLOCK)) return { state: "unsupported" };
    const options = online() ? { peers: peers() } : {};
    if (!pair) return { state: "unpaired", ...options };
    const info = { peerId: pair.peer_id, ...options };
    if (macKey !== pair.mac_key || pair.peer_key !== nodes.nodePubKey(pair.peer_id)) return { state: "unverified", ...info };
    if (!online() && pair.accepted_offline_since === mac.lastSeenAt) return { state: "accepted", ...info };
    return { state: peers().includes(pair.peer_id) ? "paired" : "unreachable", ...info };
  }
  if (!peerId || !macKey || !peers().includes(peerId)) return { state: "unreachable" };
  const peerKey = nodes.nodePubKey(peerId)!;
  if (act === "pair") {
    if (!online() || !link(hub).can(machineId, MAC_UNLOCK)) return { state: "unsupported" };
    const target = await ask(hub, machineId, { act: "address" });
    if (target.state !== "address") return { state: target.state === "setup" || target.state === "unsupported" ? target.state : "unreachable" };
    const pairing = crypto.randomUUID();
    let unverified = false;
    for (const address of target.addresses) {
      const result = await ask(hub, peerId, { act, address, binding: pairing });
      if (!online() || nodes.nodePubKey(machineId) !== macKey || nodes.nodePubKey(peerId) !== peerKey || paired()?.pairing !== pair?.pairing) return { state: "expired" };
      if (result.state === "unverified") unverified = true;
      if (result.state !== "paired") continue;
      database.query(`INSERT OR REPLACE INTO mac_unlock (machine_id, peer_id, mac_key, peer_key, address, pairing) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(machineId, peerId, macKey, peerKey, JSON.stringify(address), pairing);
      return { state: "paired", peerId };
    }
    return { state: unverified ? "unverified" : "unreachable" };
  }
  if (!pair || online() || peerId !== pair.peer_id || macKey !== pair.mac_key || peerKey !== pair.peer_key) return { state: "unverified" };
  const binding = JSON.stringify([pair.pairing, caller.keyId, mac.lastSeenAt]);
  let action: UnlockAction;
  if (act === "begin") action = { act, address: JSON.parse(pair.address), binding };
  else if (act === "answer" && key && sealed && /^[A-Za-z0-9+/]{43}=$/.test(key) && /^[A-Za-z0-9+/]{64,1432}={0,2}$/.test(sealed)) {
    action = { act, key, sealed, binding };
  } else return { state: "expired" };
  const result = await ask(hub, peerId, action);
  if (result.state === "address" || paired()?.pairing !== pair.pairing || online()) return { state: "expired" };
  if (act === "answer" && result.state === "accepted") {
    database.query("UPDATE mac_unlock SET accepted_offline_since = ? WHERE machine_id = ?").run(mac.lastSeenAt, machineId);
  }
  return { ...result, peerId };
}
