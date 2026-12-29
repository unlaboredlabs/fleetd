// `vault.account_look`: whether a workspace key its provider refused (./account_stop.ts) answers again, so what stopped
// on it goes on without anyone pressing Test. One look per key, however many bots and agents wait on it, at the times
// `lookIn` gives. It is the key's own Test: one HTTPS request asked where the key is held, fleetd's computers' service
// first, and it starts no computer. A refused one costs nothing; the one that passes costs a word or so of the cheapest
// model. The wakes go in the transaction that ends the stop, so a pass wakes each lead once, on any instance.
import type { ClaudeSealedOn, ClaudeTest } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_GEMINI_KEY_TEST, CAP_OPENAI_KEY_TEST, CAP_XAI_KEY_TEST } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, outsideJob, type Tx } from "../area.ts";
import { wakeSignedOut } from "../leads/signed_in.ts";
import { machineLink } from "../link/area.ts";
import { invalidateServed } from "../projects/models.ts";
import { type Look, lookedAgain, lookWanted, plainRefusal, type RowStop, tested } from "./account_stop.ts";
import { geminiKey, hubApi, openaiKey, xaiKey } from "./claude_accounts.ts";
import { sessionCall } from "./node.ts";

type Key = { sealedOn: ClaudeSealedOn[]; updatedAt: string };
type Way = { provider: "claude" | "openai" | "google" | "xai"; read: (tx: Tx) => Promise<Key | undefined>; caps: string[]; call: { op: string } & Record<string, unknown> };
const WAYS: Record<string, Way> = {
  hub: { provider: "claude", read: hubApi, caps: [CAP_CLAUDE_ACCOUNTS], call: { op: "claude_account_test", account: { kind: "hub" } } },
  "openai:hub": { provider: "openai", read: openaiKey, caps: [CAP_OPENAI_KEY_TEST, CAP_CODEX], call: { op: "openai_key_test" } },
  "google:hub": { provider: "google", read: geminiKey, caps: [CAP_GEMINI_KEY_TEST], call: { op: "gemini_key_test" } },
  "xai:hub": { provider: "xai", read: xaiKey, caps: [CAP_XAI_KEY_TEST], call: { op: "xai_key_test" } },
};

/** The machine to ask: fleetd's computers' service when it holds the key, else a computer of the team's that is online.
 * A computer's own Test of an xAI key only lists models, which passes without credit too: that one isn't asked. */
async function asked(tx: Tx, way: Way, key: Key, stop: RowStop): Promise<string | undefined> {
  for (const { machineId } of [...key.sealedOn].sort((a, b) => Number(b.machineId === RUNNER_ID) - Number(a.machineId === RUNNER_ID))) {
    if (way.provider === "xai" && stop.why === "credit" && machineId !== RUNNER_ID) continue;
    const link = await machineLink(tx, machineId);
    if (link?.linked && way.caps.every((cap) => link.capabilities.includes(cap))) return machineId;
  }
  return undefined;
}

export const look = outsideJob(
  async ({ service, team, clock }, job) => {
    const data = job.data as Look;
    const way = WAYS[data.account];
    if (!way) return;
    const { db } = service;
    const now = await db.transaction(team, async (tx) => {
      const stop = await lookWanted(tx, data);
      const key = stop && (await way.read(tx));
      return key && { key, on: await asked(tx, way, key, stop) };
    });
    if (!now) return;
    let test: ClaudeTest | undefined;
    if (now.on !== undefined) {
      try {
        const answer = await sessionCall({ service, team }, now.on, way.call);
        const ok = answer.ok === true;
        test = { at: isoMs(clock.now()), machineId: now.on, ok, ...(!ok && typeof answer.error === "string" ? { error: plainRefusal(answer.error) } : {}) };
      } catch (error) {
        // Nobody answered: nothing is known of the key, and what its row says stands.
        console.warn(`vault: ${team}: a stopped key was not looked at: ${failure(error)}`);
      }
    }
    await db.transaction(team, async (tx) => {
      if (!test?.ok) return lookedAgain(tx, clock, data, test);
      // Over meanwhile (a new key, a person's Test): whoever ended it woke what waited.
      if (!(await tested(tx, data.account, test, now.key.updatedAt))) return;
      await wakeSignedOut(tx, clock, data.account);
    });
    if (test?.ok) invalidateServed(service, team, way.provider);
  },
  { key: (job) => (job.data as Look).account },
);
