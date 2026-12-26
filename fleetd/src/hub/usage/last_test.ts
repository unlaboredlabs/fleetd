// What runs say of an account, kept as its last Test, so its row in Settings › AI & models tells the same as the bot's
// chat: refused for something only a person can end (./stop.ts), or taken again. An added endpoint's row keeps its own
// (hub/connections/follow.ts), and a machine's own login has none.
import type { ClaudeTest, HubEvent } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { ModelAccountStore, providerFor } from "../model_accounts/index.ts";
import { events } from "../store/events.ts";
import { runningLogin } from "../leads/usage.ts";
import { stopIn } from "./classify.ts";
import { heldOn, ranOn } from "./ran_on.ts";
import { accountOfData } from "./state.ts";
import { stopTest } from "./stop.ts";

type Data = Record<string, unknown>;

/** The account `event` says something of (by key), and what: a stop's words, or none when a turn on it went through. */
function saidOf(hub: Hub, event: HubEvent): { key: string; error?: string } | undefined {
  const data = event.data as Data | undefined;
  if (!data) return undefined;
  if (event.type === "thread.completed") {
    const { machineId, threadId } = event;
    if (typeof data.usageAccount !== "string" || machineId === undefined || threadId === undefined) return undefined;
    const key = ranOn(data.usageAccount, runningLogin(hub, { machineId, threadId }).account, (named) => heldOn(hub, named, machineId));
    return key === undefined ? undefined : { key };
  }
  const key = accountOfData(data);
  if (key === undefined) return undefined;
  if (event.type === "usage.breaker") {
    const stop = stopIn(data);
    return stop && { key, error: stopTest(stop) };
  }
  // Lifted because a turn on it is through, not for a reset or a new sign-in, which a turn has yet to try.
  return event.type === "usage.resumed" && data.breakerCleared === true && (data.by === "turn" || data.by === "check") ? { key } : undefined;
}

export function noteRun(hub: Hub, event: HubEvent): void {
  const said = saidOf(hub, event);
  if (!said || event.machineId === undefined) return;
  const [name, person] = said.key.split(":");
  const provider = person === undefined || person === "hub" ? undefined : providerFor(name);
  if (person !== undefined && person !== "hub" && !provider) return;
  const kept = provider ? new ModelAccountStore(hub.db, provider) : new ClaudeAccountStore(hub.db);
  const id = provider ? (person as string) : said.key;
  const before = provider ? (kept as ModelAccountStore).subscription(id)?.lastTest : (kept as ClaudeAccountStore).lastTest(id);
  const ok = said.error === undefined;
  // A key that was fine, or never tried, stays as it is: only a refusal, and its end, are news.
  if (ok ? before?.ok !== false : before?.ok === false && before.error === said.error) return;
  const test: ClaudeTest = { at: event.at, machineId: event.machineId, ok, ...(ok ? {} : { error: said.error as string }) };
  kept.noteTest(id, test);
}

export function start(hub: Hub): void {
  const stop = events(hub).subscribe((event) => {
    try {
      noteRun(hub, event);
    } catch (error) {
      console.warn("usage: an account's last run wasn't kept:", error);
    }
  });
  hub.shutdown.signal.addEventListener("abort", stop, { once: true });
}
