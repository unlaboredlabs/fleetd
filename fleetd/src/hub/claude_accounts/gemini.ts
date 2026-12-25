// The team's Gemini API key (W809): gemini_key_set and gemini_key_remove, for an owner's or admin's device, kept the way
// the hub's Claude API key is. The app seals the key to each machine's box key; the hub relays each box to its node
// (`gemini_key`) and records the fingerprint it answers, never the key. Agents on Google run on it (node/sessions
// `#antigravity`); antigravity_status says where it is.
// gemini_key_test asks a machine holding it whether Google takes it (one model list), kept as the key's lastTest:
// Get started's model step ticks a Gemini key only once one worked.
import type { ClaudeSealedOn, ClaudeTest, GeminiKey } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_GEMINI_KEY, CAP_GEMINI_KEY_TEST } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import { resumeAllIntros } from "../projects/intro.ts";
import { invalidateServed } from "../projects/served.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import type { Usage } from "../usage/service.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { administrator, refOf } from "./people.ts";
import { checkSeals } from "./setup.ts";
import { spread } from "./spread.ts";
import { accounts, forgetSecret, relaySecret, type NodeSecret } from "./tools.ts";
import { endpointProblem } from "../../shared/model_endpoint.ts";

const GEMINI: NodeSecret = {
  call: (set) => ({ op: "gemini_key", ...(set === undefined ? {} : { set }) }),
  ready: (hub, m) => {
    if (!linked(hub, m)) throw offline(m);
    if (!nodeCan(hub, m, CAP_GEMINI_KEY)) {
      throw new ToolError("invalid", `fleetd on ${m} is too old to keep the team's Gemini key.`, `Update fleetd on ${m}, then try again.`);
    }
  },
};

export function register(tools: Registry): void {
  tools.add("gemini_key_set", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const seals = checkSeals(input.sealed ?? []);
    const endpoint = input.endpoint;
    const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
    if (problem !== undefined) throw new ToolError("invalid", `The endpoint ${problem}.`);
    const s = accounts(hub);
    const before = s.geminiKey();
    if (seals.length === 0 && !before) throw new ToolError("invalid", "The team has no Gemini key to keep.", "Paste the key: the app seals it to each machine.");
    const [held, problems] = await relaySecret(hub, GEMINI, seals, endpoint, before?.sealedOn ?? []);
    if (held.length === 0) {
      throw new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Seal it to the machines while they are online, then save again.");
    }
    const key = { ...(endpoint !== undefined ? { endpoint } : {}), sealedOn: held, updatedAt: isoMs(hub.clock.now()), updatedBy: refOf(by) };
    s.putGeminiKey(key);
    // A lead refused for the account it ran on carries on with this one.
    signedInAgain(hub);
    // A machine the app didn't seal to (one joined since its list was read) gets it from one that holds it.
    void spread(hub);
    const missing = missingOn(hub, held);
    return {
      geminiKey: key,
      ...(missing.length > 0 ? { missingOn: missing } : {}),
      next: [
        "Agents on Google started from now on run on it; a running agent keeps what it started on.",
        ...problems,
      ].join(" "),
    };
  });

  tools.add("gemini_key_test", async (hub, caller) => {
    admin(hub, caller);
    const key = accounts(hub).geminiKey();
    if (!key) throw new ToolError("not_found", "The workspace has no Gemini key.", "Paste one from Google AI Studio first.");
    const test = await testGeminiKey(hub, key);
    return { test, ...(test.ok ? {} : { next: "Copy the key again from Google AI Studio and save it." }) };
  });

  tools.add("gemini_key_remove", async (hub, caller) => {
    admin(hub, caller);
    const s = accounts(hub);
    const before = s.geminiKey();
    if (before) {
      s.removeGeminiKey();
      await forgetSecret(hub, GEMINI, before.sealedOn.map((x) => x.machineId), "the team's Gemini key");
      signedInAgain(hub);
    }
    return { ok: true, next: "Agents on Google run on a person's or the machine's Google sign-in from their next start." };
  });
}

function admin(hub: Hub, caller: Caller) {
  const by = administrator(hub, caller);
  if (!by) {
    throw new ToolError("forbidden", "Only the workspace's owners and admins set the team's Gemini key.", "Ask an owner or admin; they set it on the Providers page of the app's Settings.");
  }
  return by;
}

/** Machines that run agents and don't hold the key: agents on Google there run on their bot's key or the sign-in. */
const missingOn = (hub: Hub, held: ClaudeSealedOn[]) =>
  store(hub)
    .machinesList()
    .map((m) => m.machineId)
    .filter((m) => !held.some((s) => s.machineId === m));

/**
 * Asks the first machine online that holds `key` whether Google takes it, and keeps the answer as the key's lastTest
 * (on the key as it is now: one replaced meanwhile keeps its own). Throws a ToolError when no such machine is online.
 */
export async function testGeminiKey(hub: Hub, key: GeminiKey): Promise<ClaudeTest> {
  const on = key.sealedOn.map((x) => x.machineId).filter((m) => linked(hub, m));
  const machineId = on.find((m) => nodeCan(hub, m, CAP_GEMINI_KEY_TEST));
  if (machineId === undefined) {
    throw on.length === 0
      ? new ToolError("machine_offline", "No machine that has the Gemini key is online to test it.", "Bring one online, then test again.")
      : new ToolError("invalid", `fleetd on ${on[0]} is too old to test the Gemini key.`, `Update fleetd on ${on[0]}, then try again.`);
  }
  const out = await sessionCall(hub, machineId, { op: "gemini_key_test" });
  invalidateServed(hub, "google");
  const ok = out.ok === true;
  const tried: ClaudeTest = { at: isoMs(hub.clock.now()), machineId, ok, ...(!ok && typeof out.error === "string" ? { error: out.error } : {}) };
  const s = accounts(hub);
  const now = s.geminiKey();
  if (now && now.updatedAt === key.updatedAt) s.putGeminiKey({ ...now, lastTest: tried });
  // What the account's refusal stopped goes on now, not at its next try.
  if (ok) void hub.peek<Usage>("usage")?.stopsAgain().catch((error) => console.warn("usage: stopped work wasn't tried again:", error));
  // A new bot's intro held for want of a working model starts now.
  if (ok) void resumeAllIntros(hub).catch((error) => console.warn("intros: not started:", error));
  return tried;
}
