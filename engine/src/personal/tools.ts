// Human-only MCP tools for managing personal computers (`personal_computer_{list,enable,disable,stop}`).
import { ToolError } from "fleetd/shared/errors";
import { type Caller, isHuman, outside, requireRole, type Tool, type Tx } from "../area.ts";
import { notifyPresenceChanged, personalLinks } from "./links.ts";
import {
  createPersonalComputer,
  getPersonalComputer,
  hasSignedInAccount,
  isOwnerActive,
  listEnabledForPerson,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE,
  revokePersonalComputer,
  toWireComputer,
} from "./store.ts";

async function requireActiveHuman(tx: Tx, caller: Caller, role: "read" | "operate"): Promise<string> {
  if (!isHuman(caller) || !caller.person) {
    throw new ToolError("forbidden", "Only a signed-in person can manage their personal computers.");
  }
  requireRole(caller, role);
  if (!(await isOwnerActive(tx, caller.person.personId))) {
    throw new ToolError("forbidden", "Your account is no longer active in this workspace.");
  }
  return caller.person.personId;
}

export const personalComputerList: Tool<"personal_computer_list"> = async ({ tx, caller }) => {
  const personId = await requireActiveHuman(tx, caller, "read");
  const rows = await listEnabledForPerson(tx, personId);
  return { computers: rows.map(toWireComputer) };
};

export const personalComputerEnable = outside<"personal_computer_enable">(async ({ service, team, clock, caller }, input) => {
  const { computer, becameFirst } = await service.db.transaction(team, async (tx) => {
    const personId = await requireActiveHuman(tx, caller, "operate");
    if (!(await hasSignedInAccount(tx, personId, caller.keyId))) {
      throw new ToolError("forbidden", PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE, PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX, PERSONAL_COMPUTER_NEEDS_ACCOUNT);
    }
    return createPersonalComputer(tx, clock, {
      personId,
      name: input.name,
      platform: input.platform,
      pubKey: input.pubKey,
    });
  });
  if (becameFirst) notifyPresenceChanged(service, team, true);
  return { computer: toWireComputer(computer) };
});

export const personalComputerDisable = outside<"personal_computer_disable">(async ({ service, team, clock, caller }, input) => {
  const res = await service.db.transaction(team, async (tx) => {
    const personId = await requireActiveHuman(tx, caller, "operate");
    const existing = await getPersonalComputer(tx, input.computerId, true);
    if (!existing) return { ok: true as const, found: false as const };
    if (existing.personId !== personId) {
      throw new ToolError("forbidden", "You can only turn off your own personal computer.");
    }
    const revoked = await revokePersonalComputer(tx, clock, input.computerId);
    return { ok: true as const, found: true as const, ...revoked };
  });
  if (res.found) {
    await personalLinks(service).disconnectRevoked(team, input.computerId, "personal computer switch turned off", res.holder);
  }
  return { ok: true };
});

export const personalComputerStop = outside<"personal_computer_stop">(async ({ service, team, caller }, input) => {
  await service.db.transaction(team, async (tx) => {
    const personId = await requireActiveHuman(tx, caller, "operate");
    const existing = await getPersonalComputer(tx, input.computerId);
    if (!existing || existing.revokedAt !== undefined) {
      throw new ToolError("not_found", "No active personal computer with that id.");
    }
    if (existing.personId !== personId) {
      throw new ToolError("forbidden", "You can only stop work on your own personal computer.");
    }
  });
  const stopped = await personalLinks(service).stopWork(team, input.computerId, input.runId, true);
  return { ok: true, stopped };
});
