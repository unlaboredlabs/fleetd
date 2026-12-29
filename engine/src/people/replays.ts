// A person's own answer to the apps' question about masked replays (fleetd's app/desktop/src/renderer/src/replay), kept
// with their place in the workspace, so it holds on every device of theirs. The recording itself never comes here: the
// apps send it directly to the configured analytics service.
import type { ReplayAnswer, ReplayAnswerSetInput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import type { Caller, Tx } from "../area.ts";
import { me } from "./tools.ts";

const REFUSAL = {
  message: "Only a person answers for themselves, from one of their own devices.",
  fix: "Change it in the app, in Settings › General.",
};

export async function replayAnswerGet(tx: Tx, caller: Caller): Promise<ReplayAnswer> {
  const { personId } = await me(tx, caller, REFUSAL);
  const [row] = await tx<{ replays: "no" | "yes" | null }[]>`select replays from people where person_id = ${personId}`;
  return row?.replays == null ? {} : { answer: row.replays };
}

export async function replayAnswerSet(tx: Tx, caller: Caller, { answer }: ReplayAnswerSetInput): Promise<ReplayAnswer> {
  const { personId } = await me(tx, caller, REFUSAL);
  // The answer is checked here too, whichever client sent it.
  if (answer !== "no" && answer !== "yes") throw new ToolError("invalid", "The answer is yes or no.", "Give answer: yes or no.");
  await tx`update people set replays = ${answer} where person_id = ${personId}`;
  return { answer };
}
