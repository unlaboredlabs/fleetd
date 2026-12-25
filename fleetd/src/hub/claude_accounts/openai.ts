import type { ClaudeSealedOn, ClaudeTest, OpenaiKey } from "../../shared/contracts.ts";
import type { Usage } from "../usage/service.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_CODEX, CAP_OPENAI_KEY, CAP_OPENAI_KEY_TEST, CAP_XAI_KEY, CAP_XAI_KEY_TEST } from "../../shared/node_link.ts";
import { endpointProblem } from "../../shared/model_endpoint.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import { resumeAllIntros } from "../projects/intro.ts";
import { invalidateServed } from "../projects/served.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { administrator, refOf } from "./people.ts";
import { checkSeals } from "./setup.ts";
import { spread } from "./spread.ts";
import { accounts, forgetSecret, relaySecret, type NodeSecret } from "./tools.ts";

type Provider = "openai" | "xai";
const label = (provider: Provider) => provider === "xai" ? "xAI" : "OpenAI";

export function register(tools: Registry): void {
  registerKey(tools, "openai");
  registerKey(tools, "xai");
}

function registerKey(tools: Registry, provider: Provider): void {
  const name = label(provider);
  const platform = provider === "xai" ? "console.x.ai" : "platform.openai.com";
  const secret: NodeSecret = {
    call: (set) => ({ op: provider === "xai" ? "xai_key" : "openai_key", ...(set === undefined ? {} : { set }) }),
    ready: (hub, m) => {
      if (!linked(hub, m)) throw offline(m);
      if (!nodeCan(hub, m, provider === "xai" ? CAP_XAI_KEY : CAP_OPENAI_KEY)) {
        throw new ToolError("invalid", `${m}'s node is too old to keep the workspace's ${name} key.`, `Update fleetd on ${m} and restart its node.`);
      }
    },
  };
  tools.add(`${provider}_key_set`, async (hub, caller, input) => {
    const by = admin(hub, caller, name);
    const seals = checkSeals(input.sealed ?? []);
    const endpoint = input.endpoint;
    // https, or http only on the person's own network: the node checks the same before each start.
    const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
    if (problem) throw new ToolError("invalid", `The endpoint ${problem}.`);
    const s = accounts(hub);
    const before = s[`${provider}Key`]();
    if (seals.length === 0 && !before) throw new ToolError("invalid", `The workspace has no ${name} key to keep.`, "Paste the key: the app seals it to each machine.");
    const [held, problems] = await relaySecret(hub, secret, seals, endpoint, before?.sealedOn ?? []);
    if (held.length === 0) {
      throw new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Seal it to the machines while they are online, then save again.");
    }
    const key = { ...(endpoint !== undefined ? { endpoint } : {}), sealedOn: held, updatedAt: isoMs(hub.clock.now()), updatedBy: refOf(by) };
    s[provider === "xai" ? "putXaiKey" : "putOpenaiKey"](key);
    // A lead refused for the account it ran on carries on with this one.
    signedInAgain(hub);
    // A machine the app didn't seal to (one joined since its list was read) gets it from one that holds it.
    void spread(hub);
    const missing = missingOn(hub, held);
    return {
      ...(provider === "xai" ? { xaiKey: key } : { openaiKey: key }),
      ...(missing.length > 0 ? { missingOn: missing } : {}),
      next: [
        `Agents on ${name} that run on the workspace's key use it from their next start; a running agent keeps what it started on.`,
        ...problems,
      ].join(" "),
    };
  });

  tools.add(`${provider}_key_test`, async (hub, caller) => {
    admin(hub, caller, name);
    const key = accounts(hub)[`${provider}Key`]();
    if (!key) throw new ToolError("not_found", `The workspace has no ${name} key.`, `Paste one from ${platform} first.`);
    const test = await testKey(hub, key, provider);
    return { test, ...(test.ok ? {} : { next: `Copy the key again from ${platform} and save it.` }) };
  });

  tools.add(`${provider}_key_remove`, async (hub, caller) => {
    admin(hub, caller, name);
    const s = accounts(hub);
    const before = s[`${provider}Key`]();
    if (before) {
      s[provider === "xai" ? "removeXaiKey" : "removeOpenaiKey"]();
      await forgetSecret(hub, secret, before.sealedOn.map((x) => x.machineId), `the workspace's ${name} key`);
      signedInAgain(hub);
    }
    return { ok: true, next: provider === "xai" ? "Grok Build agents now need a Grok subscription or a new xAI key." : "Agents on OpenAI run on their person's ChatGPT subscription from their next start." };
  });

  // Where an OpenAI key is, for the Providers page and the model pickers: the workspace's key. A person's own ChatGPT
  // sign-in is model_accounts_get's. `keyIn` stays empty: a bot's OPENAI_API_KEY reaches its shell commands only.
  tools.add(`${provider}_status`, async (hub) => {
    const teamKey = accounts(hub)[`${provider}Key`]();
    return { keyIn: [], ...(teamKey ? { teamKey } : {}) };
  });
}

function admin(hub: Hub, caller: Caller, name: string) {
  const by = administrator(hub, caller);
  if (!by) {
    throw new ToolError("forbidden", `Only the workspace's owners and admins set the workspace's ${name} key.`, "Ask an owner or admin; they set it on the Providers page of the app's Settings.");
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
 * Asks the first machine online that holds `key` whether OpenAI takes it (a model list and short Responses probe at its endpoint), and keeps the
 * answer as the key's lastTest (on the key as it is now: one replaced meanwhile keeps its own). Throws a ToolError when
 * no such machine is online.
 */
async function testKey(hub: Hub, key: OpenaiKey, provider: Provider): Promise<ClaudeTest> {
  const name = label(provider);
  const on = key.sealedOn.map((x) => x.machineId).filter((m) => linked(hub, m));
  const machineId = on.find((m) => provider === "xai" ? nodeCan(hub, m, CAP_XAI_KEY_TEST) : nodeCan(hub, m, CAP_OPENAI_KEY_TEST) && nodeCan(hub, m, CAP_CODEX));
  if (machineId === undefined) {
    throw on.length === 0
      ? new ToolError("machine_offline", `No machine holding the ${name} key is online to test it on.`, "Start a node, then test again.")
      : new ToolError("invalid", `${on[0]}'s node is too old to test the ${name} key.`, `Update fleetd on ${on[0]} and restart its node.`);
  }
  const out = await sessionCall(hub, machineId, { op: provider === "xai" ? "xai_key_test" : "openai_key_test" });
  invalidateServed(hub, provider);
  const ok = out.ok === true;
  const tried: ClaudeTest = { at: isoMs(hub.clock.now()), machineId, ok, ...(!ok && typeof out.error === "string" ? { error: out.error } : {}) };
  const s = accounts(hub);
  const now = s[`${provider}Key`]();
  if (now && now.updatedAt === key.updatedAt) s[provider === "xai" ? "putXaiKey" : "putOpenaiKey"]({ ...now, lastTest: tried });
  // What the account's refusal stopped goes on now, not at its next try.
  if (ok) void hub.peek<Usage>("usage")?.stopsAgain().catch((error) => console.warn("usage: stopped work wasn't tried again:", error));
  if (ok) void resumeAllIntros(hub).catch((error) => console.warn("intros: not started:", error));
  return tried;
}
