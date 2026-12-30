// How ordinary fleetd carries on a failed turn in its own thread: the waits and the words. carried_on.test.ts holds the
// hub's own tasks to them.
import type { RunFailure } from "../src/shared/sessions.ts";

/** What each turn that is carried on did last. */
export const LAST = "bun test greeting";

const note = (cause: string, used: number) => `fleetd: your run was cut off (${cause}). The last thing it did: ${LAST}. Check that the files you need are still there, especially outside your working folder.
Check \`git status\` and what you last ran, then continue where you stopped. For the step that was cut off (a push, a comment, a PR), check whether it finished before running it again.
(Automatic recovery: ${used} of 3 recoveries used.)`;

/** A usage limit that names no reset, hit twice in a row. */
export const limited = {
  failure: { class: "rate_limit", message: "exceeded retry limit, last status: 429 Too Many Requests", apiStatus: 429 } satisfies RunFailure,
  minutes: [1, 2],
  text: "Continue where you left off; the usage limit has reset.",
};

type Recovered = { failure: RunFailure; minutes: number[]; texts: string[] };
/** The failures the hub's own recovery carries on: the minutes before each next turn, within a tenth, and its input. */
export const recovered = {
  "managed step interrupted": { failure: { class: "overloaded", message: "overloaded: unexpected status 502 Bad Gateway: Could not save this step or reach the model.", apiStatus: 502 },
    minutes: [1], texts: [note("fleetd couldn't save the step or reach the model", 0)] },
  "503 past the node's tries": { failure: { class: "overloaded", message: "unexpected status 503 Service Unavailable", apiStatus: 503, retries: 30 },
    minutes: [1, 2], texts: [note("OpenAI was overloaded", 0), note("OpenAI was overloaded", 0)] },
  "model at capacity": { failure: { class: "other", message: "Selected model is at capacity. Please try a different model." },
    minutes: [1, 2], texts: [note("OpenAI was overloaded", 0), note("OpenAI was overloaded", 0)] },
  "network failure past the node's tries": { failure: { class: "network", message: "stream disconnected before completion", retries: 30 },
    minutes: [1, 2], texts: [note("OpenAI couldn't be reached", 0), note("OpenAI couldn't be reached", 0)] },
  "content filter": { failure: { class: "content_safety", message: "The provider's content filter blocked the turn.", keptTurn: true },
    minutes: [0], texts: [note("The provider's content filter blocked the turn.", 1)] },
} satisfies Record<string, Recovered>;

/** Whether `ms` is the product's wait of `minutes`, which it spreads by a tenth either way; a test's clock moves in steps. */
export const waited = (ms: number, minutes: number) => ms >= minutes * 54_000 && ms <= minutes * 67_000 + 5_000;
