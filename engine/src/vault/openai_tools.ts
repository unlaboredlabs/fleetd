// The team's OpenAI API key (the hub's claude_accounts/openai.ts): openai_key_set, openai_key_test and
// openai_key_remove, for an owner's or admin's device, and openai_status, where a key is, for anyone who reads. It is
// kept as the team's Gemini key is (./gemini_tools.ts). The app seals the key to each machine's box key; the service
// relays each box to its node (`openai_key`) and records the fingerprint it answers in `claude_accounts`' `openai`
// row, never the key. fleetd's computers keep it sealed under the team's key and only the session host's
// relay gets the key, never Codex, its tools or the agent's environment. openai_key_test asks the first machine online that holds it whether OpenAI takes it (one model
// list and a short Responses probe), kept as the key's `lastTest`.
import type { ClaudeSeal, ClaudeTest, OpenaiKey, Person } from "fleetd/contracts";
import { checkSeals } from "fleetd/hub/claude_accounts/setup";
import { offline } from "fleetd/hub/link/node_errors";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { endpointProblem } from "fleetd/shared/model_endpoint";
import { CAP_CODEX, CAP_OPENAI_KEY, CAP_OPENAI_KEY_TEST, CAP_XAI_KEY, CAP_XAI_KEY_TEST } from "fleetd/shared/node_link";
import { resumeLater } from "../projects/intro.ts";
import { signinsChanged } from "../tasks/signed_out.ts";
import { invalidateServed } from "../projects/models.ts";
import { sessionCall } from "./node.ts";
import { type Area, type Caller, eventsFirst, outside, type Tx } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { machineLink } from "../link/area.ts";
import { refOf } from "../people/store.ts";
import { administrator } from "../people/tools.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { tested } from "./account_stop.ts";
import * as accounts from "./claude_accounts.ts";
import { spreadSecrets } from "./secret_spread.ts";
import { missingOn, type Out, reconcileEndpoint, relaySaved, within, withProblems } from "./claude_tools.ts";

/** A provider's key: its words, where it is kept, and what a node says to keep (`cap`) and to test it (`testCaps`). */
type KeyOf = {
  provider: "openai" | "xai" | "google";
  name: string;
  platform: string;
  op: "openai_key" | "xai_key" | "gemini_key";
  /** Its row in `claude_accounts`. */
  row: string;
  cap: string;
  testCaps: string[];
  read: (tx: Tx, lock?: boolean) => Promise<OpenaiKey | undefined>;
  put: (tx: Tx, key: OpenaiKey) => Promise<void>;
  remove: (tx: Tx) => Promise<void>;
  saved: string;
  removed: string;
};

export function keyTools({ provider, name, platform, op, row, cap, testCaps, read, put, remove, saved, removed }: KeyOf) {
  const what = `the workspace's ${name} key`;
  const secret: accounts.NodeSecret = {
    call: (set) => ({ op, ...(set === undefined ? {} : { set }) }),
    ready: async (tx, m) => {
      const link = await machineLink(tx, m);
      if (!link?.linked) throw offline(m);
      if (!link.capabilities.includes(cap)) {
        throw new ToolError("invalid", `${m}'s node is too old to keep ${what}.`, `Update fleetd on ${m} and restart its node.`);
      }
    },
  };

  async function admin(tx: Tx, caller: Caller): Promise<Person> {
    const by = await administrator(tx, caller);
    if (!by) {
      throw new ToolError("forbidden", `Only the workspace's owners and admins set ${what}.`, "Ask an owner or admin; they set it on the Providers page of the app's Settings.");
    }
    return by;
  }

  async function save(out: Out, input: { endpoint?: string; sealed?: ClaudeSeal[] }) {
    const endpoint = input.endpoint;
    const { by, seals, seen } = await within(out, async (tx) => {
      const by = await admin(tx, out.caller);
      const seals = checkSeals(input.sealed ?? []);
      const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
      if (problem !== undefined) throw new ToolError("invalid", `The endpoint ${problem}.`);
      const seen = await accounts.seen(tx, row);
      if (seals.length === 0 && !seen.version) throw new ToolError("invalid", `The workspace has no ${name} key to keep.`, "Paste the key: the app seals it to each machine.");
      return { by, seals, seen };
    });
    const look = async (tx: Tx) => (await eventsFirst(tx), await accounts.seen(tx, row, true));
    const wrote = await relaySaved(out, { secret, seals, endpoint, what, seen, look }, async (tx, { held, problems, before, moved }) => {
      if (seals.length === 0) {
        const now = await read(tx, true);
        if (!now) throw new ToolError("invalid", `The workspace has no ${name} key to keep.`, "Paste the key: the app seals it to each machine.");
        const sameBefore = before.some((b) => now.sealedOn.some((s) => s.fingerprint === b.fingerprint));
        const allCurrent = held.every((h) => now.sealedOn.some((s) => s.fingerprint === h.fingerprint));
        if (!sameBefore || !allCurrent) {
          const beforeIds = new Set(before.map((s) => s.machineId));
          const machines = now.sealedOn.filter((s) => beforeIds.has(s.machineId)).map((s) => s.machineId);
          return { stale: { endpoint: now.endpoint, machines } };
        }
      }
      if (moved) return undefined;
      const key = { ...(endpoint !== undefined ? { endpoint } : {}), sealedOn: held, updatedAt: isoMs(out.clock.now()), updatedBy: refOf(by) };
      await put(tx, key);
      // A task waiting for a sign-in or the key goes on (src/tasks/signed_out.ts).
      await signinsChanged(tx);
      return { key, missing: await missingOn(tx, held), problems };
    });
    if (wrote.stale) {
      await reconcileEndpoint(out, secret, read, put, wrote.stale.machines, wrote.stale.endpoint, () => void spreadSecrets(out));
      throw new ToolError("invalid", `The workspace's ${name} key changed while saving the endpoint.`, "Save the endpoint again.");
    }
    const { key, missing, problems } = wrote;
    // A machine the app didn't seal to (one joined since its list was read) gets it from one that holds it.
    void spreadSecrets(out).finally(() => signedInAgain(out));
    return {
      key,
      ...(missing.length > 0 ? { missingOn: missing } : {}),
      next: withProblems(saved, problems),
    };
  }

  async function test(out: Out) {
    const { key, machineId } = await within(out, async (tx) => {
      await admin(tx, out.caller);
      const key = await read(tx);
      if (!key) throw new ToolError("not_found", `The workspace has no ${name} key.`, `Paste one from ${platform} first.`);
      let on: string | undefined;
      for (const s of key.sealedOn) {
        const link = await machineLink(tx, s.machineId);
        if (!link?.linked) continue;
        on ??= s.machineId;
        if (testCaps.every((c) => link.capabilities.includes(c))) return { key, machineId: s.machineId };
      }
      throw on === undefined
        ? new ToolError("machine_offline", `No machine holding the ${name} key is online to test it on.`, "Start a node, then test again.")
        : new ToolError("invalid", `${on}'s node is too old to test the ${name} key.`, `Update fleetd on ${on} and restart its node.`);
    });
    const answer = await sessionCall(out, machineId, { op: `${op}_test` });
    invalidateServed(out.service, out.team, provider);
    const ok = answer.ok === true;
    const tried: ClaudeTest = { at: isoMs(out.clock.now()), machineId, ok, ...(!ok && typeof answer.error === "string" ? { error: answer.error } : {}) };
    await within(out, async (tx) => {
      // Kept on the key as it is now: one replaced meanwhile keeps its own.
      await tested(tx, `${provider}:hub`, tried, key.updatedAt);
      // A new bot's intro held for want of a working model starts now (src/projects/intro.ts).
      if (ok) await resumeLater(tx);
    });
    // What it refused before goes on (./account_stop.ts).
    if (ok) void signedInAgain(out);
    return { test: tried, ...(ok ? {} : { next: `Copy the key again from ${platform} and save it.` }) };
  }

  async function clear(out: Out) {
    const before = await within(out, async (tx) => {
      await admin(tx, out.caller);
      const before = await read(tx, true);
      if (before) await remove(tx);
      return before;
    });
    if (before) {
      await accounts.forgetSecret(
        out,
        secret,
        before.sealedOn.map((x) => x.machineId),
        what,
      );
      void signedInAgain(out);
    }
    return { ok: true as const, next: removed };
  }

  async function status({ tx }: { tx: Tx }) {
    const teamKey = await read(tx);
    return { keyIn: [], ...(teamKey ? { teamKey } : {}) };
  }
  return { save, test, clear, status };
}

const openai = keyTools({
  provider: "openai",
  name: "OpenAI",
  platform: "OpenAI's platform",
  op: "openai_key",
  row: accounts.OPENAI,
  cap: CAP_OPENAI_KEY,
  testCaps: [CAP_OPENAI_KEY_TEST, CAP_CODEX],
  read: accounts.openaiKey,
  put: accounts.putOpenaiKey,
  remove: accounts.removeOpenaiKey,
  saved: "Agents on OpenAI started from now on that run on the workspace's key use it; a running agent keeps what it started on.",
  removed: "Agents on OpenAI run on their person's ChatGPT sign-in from their next start.",
});
const xai = keyTools({
  provider: "xai",
  name: "xAI",
  platform: "the xAI console",
  op: "xai_key",
  row: accounts.XAI,
  cap: CAP_XAI_KEY,
  testCaps: [CAP_XAI_KEY_TEST],
  read: accounts.xaiKey,
  put: accounts.putXaiKey,
  remove: accounts.removeXaiKey,
  saved: "New Grok Build agents can use this workspace key.",
  removed: "Grok Build agents now need a Grok subscription or a new xAI key.",
});
export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["openai_key_remove", "xai_key_remove"], {
  openai_key_set: outside<"openai_key_set">(async (out, input) => {
    const { key, ...result } = await openai.save(out, input);
    return { openaiKey: key, ...result };
  }),
  openai_key_test: outside<"openai_key_test">(openai.test),
  openai_key_remove: outside<"openai_key_remove">(openai.clear),
  openai_status: openai.status,
  xai_key_set: outside<"xai_key_set">(async (out, input) => {
    const { key, ...result } = await xai.save(out, input);
    return { xaiKey: key, ...result };
  }),
  xai_key_test: outside<"xai_key_test">(xai.test),
  xai_key_remove: outside<"xai_key_remove">(xai.clear),
  xai_status: xai.status,
});
