// The 1Password tools (the hub's onepassword/tools.ts): onepassword_get, onepassword_set, onepassword_remove,
// onepassword_test and onepassword_cards (the Credit Card items a token reads, for a project's card picker), a
// person's own, from their own devices.
//
// As with a Claude account (./claude_tools.ts), the token comes sealed to each machine's box key and is only
// relayed, and a tool that asks a node holds no transaction while it waits.
import type { ClaudeSealedOn, OnePasswordCard, OnePasswordTest, OnePasswordToken, Person, ProjectRef } from "fleetd/contracts";
import { checkSeals } from "fleetd/hub/claude_accounts/setup";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { type Area, type Caller, eventsFirst, isHuman, outside, requireRole, together, type Tx } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { announce } from "../people/events.ts";
import { refOf } from "../people/store.ts";
import { missingOn, person, relay, withProblems, within } from "./claude_tools.ts";
import { sessionCall } from "./node.ts";
import { CAP_ONEPASSWORD, CAP_ONEPASSWORD_CARDS, forgetOn, nodeCan, nodeReady, putLastTest, putToken, removeToken, token, tokenRow, tokenSecret } from "./onepassword.ts";
import { saving } from "./passes.ts";
import { projectTokenUse } from "./ports.ts";
import { spreadSecrets } from "./secret_spread.ts";
import { botSettingsPath } from "../settings_path.ts";

async function me(tx: Tx, caller: Caller): Promise<Person> {
  const p = await person(tx, caller);
  if (!p) {
    throw new ToolError(
      "forbidden",
      "Only a person keeps a 1Password token, from one of their own devices.",
      "Pair the app as yourself, then open Settings › Account › 1Password.",
    );
  }
  return p;
}

const readyOk = async (tx: Tx, m: string) => (await nodeCan(tx, m, CAP_ONEPASSWORD)) === "yes";

/** The machine a person's token is tested or read on: the one asked for, which must hold it, else the first online. */
async function holding(tx: Tx, held: ClaudeSealedOn[], asked: string | undefined): Promise<string> {
  let m: string | undefined;
  if (asked !== undefined) {
    if (!held.some((s) => s.machineId === asked)) {
      throw new ToolError("invalid", `${asked} doesn't hold it.`, `Save it again while ${asked} is online.`);
    }
    m = asked;
  } else {
    for (const s of held) {
      if (await readyOk(tx, s.machineId)) {
        m = s.machineId;
        break;
      }
    }
    if (m === undefined) throw new ToolError("machine_offline", "No machine holding it is online to read it on.", "Start a node, then try again.");
  }
  await nodeReady(tx, m);
  return m;
}

export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["onepassword_remove"], {
  onepassword_get: async ({ tx, caller }) => {
    if (!isHuman(caller) || !caller.person) {
      throw new ToolError(
        "forbidden",
        "Only a person keeps a 1Password token, from one of their own devices.",
        "Pair the app as yourself, then open Settings › Account › 1Password.",
      );
    }
    const [p, t] = await together(person(tx, caller), token(tx, caller.person.personId));
    if (!p) {
      throw new ToolError(
        "forbidden",
        "Only a person keeps a 1Password token, from one of their own devices.",
        "Pair the app as yourself, then open Settings › Account › 1Password.",
      );
    }
    return (t ? { token: t } : {}) as never;
  },

  onepassword_set: outside(async (out, input) => {
    const id = (await within(out, (tx) => me(tx, out.caller))).personId;
    const seals = checkSeals(input.sealed);
    const { saved, missing, problems } = await saving(out, tokenRow(id), async () => {
      const before = (await within(out, (tx) => token(tx, id)))?.sealedOn ?? [];
      const [held, problems] = await relay(out, tokenSecret(id), seals, undefined, before, `1Password token of ${id}`);
      if (held.length === 0) {
        throw new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Save it again while the machines are online.");
      }
      const saved: OnePasswordToken = { sealedOn: held, savedAt: isoMs(out.clock.now()) };
      const missing = await within(out, async (tx) => {
        await putToken(tx, id, saved);
        return await missingOn(tx, held);
      });
      return { saved, missing, problems };
    });
    void spreadSecrets(out);
    const next =
      "Agents started from now on in your orders fill logins with it, unless their bot has its own " +
      "OP_SERVICE_ACCOUNT_TOKEN. Press Test to list the vaults it reads.";
    return { token: saved, missingOn: missing, next: withProblems(next, problems) } as never;
  }),

  onepassword_remove: outside(async (out) => {
    // The row and its `people.changed` go together; the nodes drop the token after.
    const p = await within(out, (tx) => me(tx, out.caller));
    await saving(out, tokenRow(p.personId), async () => {
      const before = await within(out, async (tx) => {
        await eventsFirst(tx);
        const before = await token(tx, p.personId, true);
        await removeToken(tx, p.personId);
        await announce(tx, out.clock.now(), { change: "account_removed", person: refOf(p), by: refOf(p) }, `${p.name} removed their 1Password token`);
        return before;
      });
      if (before) {
        await forgetOn(
          out,
          p.personId,
          before.sealedOn.map((s) => s.machineId),
        );
      }
    });
    return {
      ok: true,
      next: "Each machine forgot it. Agents started from now on fill logins only with their bot's own OP_SERVICE_ACCOUNT_TOKEN.",
    } as never;
  }),

  // Lists the vaults the caller's own token reads, on a machine holding it, and keeps the result as that token's
  // last Test.
  onepassword_test: outside(async (out, input) => {
    const { id, machineId } = await within(out, async (tx) => {
      const id = (await me(tx, out.caller)).personId;
      const held = await token(tx, id);
      if (!held) throw new ToolError("not_found", "You have no 1Password token saved.", "Paste a service account token, then test it.");
      return { id, machineId: await holding(tx, held.sealedOn, input.machineId) };
    });
    const answer = await sessionCall(out, machineId, { op: "onepassword_test", personId: id });
    const error = typeof answer.error === "string" ? answer.error : undefined;
    const vaults = Array.isArray(answer.vaults) ? (answer.vaults as string[]) : [];
    const tried: OnePasswordTest = {
      at: isoMs(out.clock.now()),
      machineId,
      ok: error === undefined,
      ...(error !== undefined ? { error } : {}),
      ...(error === undefined && vaults.length > 0 ? { vaults } : {}),
    };
    await within(out, (tx) => putLastTest(tx, id, tried));
    return {
      test: tried,
      ...(!tried.ok ? { next: "Check the token in 1Password (Developer › Service accounts), then paste it again." } : {}),
    } as never;
  }),

  onepassword_cards: outside(async (out, input) => {
    const project: ProjectRef | undefined = input.project;
    const { id, machineId } = await within(out, async (tx) => {
      const id = (await me(tx, out.caller)).personId;
      let machineId: string;
      if (project) {
        // Its own token is its project's secret: listed with operate on its machine, for any project.
        requireRole(out.caller, "operate", project.machineId);
        const use = await projectTokenUse(tx, project);
        if (!use) {
          throw new ToolError(
            "not_found",
            `${project.projectId} on ${project.machineId} is no bot here, or it is archived.`,
            "project_get shows the bots and their ids.",
          );
        }
        // A project's lead fills with its own token only: a member's own token's cards are never offered.
        if (!use.ownToken) {
          throw new ToolError(
            "invalid",
            "A bot pays only with a 1Password token of its own: your own token's cards can't fill at its checkout.",
            `Add OP_SERVICE_ACCOUNT_TOKEN as a secret in ${botSettingsPath(undefined, "Environment variables")}, then pick a card.`,
          );
        }
        await nodeReady(tx, project.machineId);
        machineId = project.machineId;
      } else {
        const held = await token(tx, id);
        if (!held) {
          throw new ToolError(
            "not_found",
            "You have no 1Password token saved.",
            "Paste a service account token in Settings › Account › 1Password first.",
          );
        }
        machineId = await holding(tx, held.sealedOn, input.machineId);
      }
      if ((await nodeCan(tx, machineId, CAP_ONEPASSWORD_CARDS)) !== "yes") {
        throw new ToolError(
          "invalid",
          `${machineId}'s node is too old to list 1Password cards.`,
          `Update fleetd on ${machineId} and restart its node.`,
        );
      }
      return { id, machineId };
    });
    const answer = await sessionCall(out, machineId, {
      op: "onepassword_cards",
      personId: id,
      ...(project ? { projectId: project.projectId } : {}),
    });
    const error = typeof answer.error === "string" ? answer.error : undefined;
    const cards = error === undefined && Array.isArray(answer.cards) ? (answer.cards as OnePasswordCard[]) : [];
    const next =
      error !== undefined
        ? "Check the token in Settings › Account › 1Password, then try again."
        : cards.length === 0
          ? "This token reads no Credit Card item: add the card to a vault it reads in 1Password, then try again."
          : undefined;
    return { machineId, cards, ...(error !== undefined ? { error } : {}), ...(next !== undefined ? { next } : {}) } as never;
  }),
});
