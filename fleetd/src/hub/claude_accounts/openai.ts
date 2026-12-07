// The workspace's OpenAI API key: openai_key_set, openai_key_test and openai_key_remove, for an owner's or admin's device,
// kept the way the team's Gemini key is (./gemini.ts). The app seals the key to each machine's box key; the hub relays
// each box to its node (`openai_key`) and records the fingerprint it answers, never the key. Agents on OpenAI that run on
// the workspace's key (a lead, unrequested work, or a person who chose it) take it unless their bot has an
// OPENAI_API_KEY of its own (node/sessions `#fx`). openai_status says where it is held, for the Providers page.
import type { ClaudeSealedOn, ClaudeTest, OpenaiKey } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_OPENAI_KEY, CAP_OPENAI_KEY_TEST } from "../../shared/node_link.ts";
import { readable } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import { resumeAllIntros } from "../projects/intro.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { vault } from "../vault/index.ts";
import { administrator, refOf } from "./people.ts";
import { checkSeals } from "./setup.ts";
import { spread } from "./spread.ts";
import { accounts, forgetSecret, relaySecret, type NodeSecret } from "./tools.ts";

const OPENAI: NodeSecret = {
  call: (set) => ({ op: "openai_key", ...(set === undefined ? {} : { set }) }),
  ready: (hub, m) => {
    if (!linked(hub, m)) throw offline(m);
    if (!nodeCan(hub, m, CAP_OPENAI_KEY)) {
      throw new ToolError("invalid", `${m}'s node is too old to keep the workspace's OpenAI key.`, `Update fleetd on ${m} and restart its node.`);
    }
  },
};

/** The Vault variable a bot's agents on OpenAI run on before the workspace's key (node/runner/fx.ts). */
const KEY_VAR = "OPENAI_API_KEY";

/** An endpoint fx is sent the key to: https, or http only on this machine (a local proxy), so the key never crosses a
 * network in the clear. The node checks the same before each start. */
const endpointOk = (endpoint: string) =>
  /^https:\/\/[^\s]{1,492}$/.test(endpoint) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[^\s]{0,400})?$/.test(endpoint);

export function register(tools: Registry): void {
  tools.add("openai_key_set", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const seals = checkSeals(input.sealed ?? []);
    const endpoint = input.endpoint;
    if (endpoint !== undefined && !endpointOk(endpoint)) {
      throw new ToolError("invalid", "The endpoint must start with https:// (http:// only for localhost), at most 500 characters, no spaces.");
    }
    const s = accounts(hub);
    const before = s.openaiKey();
    if (seals.length === 0 && !before) throw new ToolError("invalid", "The workspace has no OpenAI key to keep.", "Paste the key: the app seals it to each machine.");
    const [held, problems] = await relaySecret(hub, OPENAI, seals, endpoint, before?.sealedOn ?? []);
    if (held.length === 0) {
      throw new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Seal it to the machines while they are online, then save again.");
    }
    const key = { ...(endpoint !== undefined ? { endpoint } : {}), sealedOn: held, updatedAt: isoMs(hub.clock.now()), updatedBy: refOf(by) };
    s.putOpenaiKey(key);
    // A lead refused for the account it ran on carries on with this one.
    signedInAgain(hub);
    // A machine the app didn't seal to (one joined since its list was read) gets it from one that holds it.
    void spread(hub);
    const missing = missingOn(hub, held);
    return {
      openaiKey: key,
      ...(missing.length > 0 ? { missingOn: missing } : {}),
      next: [
        "Agents on OpenAI that run on the workspace's key use it from their next start, unless their bot has an OPENAI_API_KEY of its own; a running agent keeps what it started on.",
        ...problems,
      ].join(" "),
    };
  });

  tools.add("openai_key_test", async (hub, caller) => {
    admin(hub, caller);
    const key = accounts(hub).openaiKey();
    if (!key) throw new ToolError("not_found", "The workspace has no OpenAI key.", "Paste one from platform.openai.com first.");
    const test = await testOpenaiKey(hub, key);
    return { test, ...(test.ok ? {} : { next: "Copy the key again from platform.openai.com and save it." }) };
  });

  tools.add("openai_key_remove", async (hub, caller) => {
    admin(hub, caller);
    const s = accounts(hub);
    const before = s.openaiKey();
    if (before) {
      s.removeOpenaiKey();
      await forgetSecret(hub, OPENAI, before.sealedOn.map((x) => x.machineId), "the workspace's OpenAI key");
      signedInAgain(hub);
    }
    return { ok: true, next: "Agents on OpenAI run on their bot's own OPENAI_API_KEY, else their person's ChatGPT subscription, from their next start." };
  });

  // Where an OpenAI key is, for the Providers page and the model pickers: the bots whose Vault holds an OPENAI_API_KEY,
  // and the workspace's key. A person's own ChatGPT sign-in is model_accounts_get's.
  tools.add("openai_status", async (hub, caller) => {
    const keyIn = vault(hub)
      .store.select("kind = 'env' AND scope = 'project' AND env_name = ?", [KEY_VAR])
      .flatMap((row) => (row.machineId !== undefined && row.projectId !== undefined && readable(caller, row.machineId) ? [{ machineId: row.machineId, projectId: row.projectId }] : []));
    const teamKey = accounts(hub).openaiKey();
    return { keyIn, ...(teamKey ? { teamKey } : {}) };
  });
}

function admin(hub: Hub, caller: Caller) {
  const by = administrator(hub, caller);
  if (!by) {
    throw new ToolError("forbidden", "Only the workspace's owners and admins set the workspace's OpenAI key.", "Ask an owner or admin; they set it on the Providers page of the app's Settings.");
  }
  return by;
}

/** Machines that run agents and don't hold the key. */
const missingOn = (hub: Hub, held: ClaudeSealedOn[]) =>
  store(hub)
    .machinesList()
    .map((m) => m.machineId)
    .filter((m) => !held.some((s) => s.machineId === m));

/**
 * Asks the first machine online that holds `key` whether OpenAI takes it (one model list at its endpoint), and keeps the
 * answer as the key's lastTest (on the key as it is now: one replaced meanwhile keeps its own). Throws a ToolError when
 * no such machine is online.
 */
export async function testOpenaiKey(hub: Hub, key: OpenaiKey): Promise<ClaudeTest> {
  const on = key.sealedOn.map((x) => x.machineId).filter((m) => linked(hub, m));
  const machineId = on.find((m) => nodeCan(hub, m, CAP_OPENAI_KEY_TEST));
  if (machineId === undefined) {
    throw on.length === 0
      ? new ToolError("machine_offline", "No machine holding the OpenAI key is online to test it on.", "Start a node, then test again.")
      : new ToolError("invalid", `${on[0]}'s node is too old to test the OpenAI key.`, `Update fleetd on ${on[0]} and restart its node.`);
  }
  const out = await sessionCall(hub, machineId, { op: "openai_key_test" });
  const ok = out.ok === true;
  const tried: ClaudeTest = { at: isoMs(hub.clock.now()), machineId, ok, ...(!ok && typeof out.error === "string" ? { error: out.error } : {}) };
  const s = accounts(hub);
  const now = s.openaiKey();
  if (now && now.updatedAt === key.updatedAt) s.putOpenaiKey({ ...now, lastTest: tried });
  if (ok) void resumeAllIntros(hub).catch((error) => console.warn("intros: not started:", error));
  return tried;
}
