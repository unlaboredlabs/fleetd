// One session's messages on their way to its agent's program: one stored record each, and the only place that knows how
// far one got. Every end of a run asks it what goes again and in which words, and the sender's receipt follows from it.
// Kept with the session, not the node process: the same host can take a queued message and finish its answer while
// another node is adopting it.
import { headUtf16, nowIso } from "../util.ts";
import type { SteerReceipt } from "./types.ts";

const EXCERPT = 200;
type DeliveredHow = NonNullable<SteerReceipt["how"]>;

/** Ahead of a message its agent's program was handed and never said it took in. */
const MAYBE_GOT = "fleetd: This was sent to you just before you were stopped, and it isn't known whether you got it. Check first what of it is done, never do a step twice, and work on the rest:\n\n";

export type Input = {
  /** The run it was sent with, whose stored message has its words. None: the node's own note to the agent. */
  runId?: string;
  /** Its words, where they aren't that message's. */
  text?: string;
  /** From a node before these records, which didn't say whose message it is. */
  unknown?: true;
  /** Who waits for its receipt: its own tag, after those of the messages that ride with it. */
  steers: string[];
  behind: boolean;
  /**
   * `waiting`: no program was given it. `handed`: one was, or was about to be, and never showed that it has it. `read`:
   * the turn it was in showed that. `closed`: it never goes in, and who waited for it was told why. It goes only
   * forward, and a `read` or `closed` one is gone once its run has ended.
   */
  state: "waiting" | "handed" | "read" | "closed";
  /** It was `handed` with an earlier run: its next words say that it may be there already. */
  maybe?: true;
  /** The run that brings it, its own or a later one; null while it is held for the session's next. */
  carrier: string | null;
  /** The run whose text answers it: its carrier, or the turn that took it in. Set as that turn has it. */
  turn?: string;
  stopped?: { tool?: string };
  delivered?: true;
  seenAt?: string;
  /** OpenAI without Seen, and Antigravity: a streamed error is assistant text too, so require a successful end. */
  reply?: { messageId: string; excerpt: string };
};

const clip = (text: string) => headUtf16(text.trim(), EXCERPT);
const open = (i: Input) => i.state === "waiting" || i.state === "handed";

/** What these messages say to the agent, each marked where it may be there already. `stored`: the text a run was sent with. */
export const words = (inputs: Input[], stored: (runId: string) => string | undefined): string[] =>
  inputs.flatMap((i) => {
    const text = i.text ?? (i.runId === undefined ? undefined : stored(i.runId));
    return text ? [i.maybe ? `${MAYBE_GOT}${text}` : text] : [];
  });

export class Inputs {
  constructor(readonly sessionId: string, readonly emit: (receipt: SteerReceipt) => void, public all: Input[] = []) {}

  /** Those held for the session's next run, in the order they came. */
  get held(): Input[] {
    return this.all.filter((i) => i.carrier === null);
  }

  /** Whether a message is held: the node's own notes wait for one, and start nothing. */
  get holdsMessage(): boolean {
    return this.held.some((i) => i.runId !== undefined || i.unknown);
  }

  #tell(i: Input, stage: SteerReceipt["stage"], more: Partial<SteerReceipt> = {}): void {
    for (const steerId of i.steers)
      this.emit({ sessionId: this.sessionId, runId: i.runId!, steerId, stage, at: nowIso(), ...(i.seenAt ? { seenAt: i.seenAt } : {}), ...more });
  }

  #delivered(i: Input): void {
    if (i.delivered) return;
    i.delivered = true;
    const how: DeliveredHow = i.turn !== i.runId ? "joined" : i.stopped ? "stopped" : i.behind ? "boundary" : "turn";
    this.#tell(i, "delivered", { how, ...(i.stopped?.tool ? { stoppedTool: clip(i.stopped.tool) } : {}) });
  }

  #acknowledged(i: Input, reply: { messageId: string; excerpt: string }): void {
    this.#tell(i, "acknowledged", reply);
    i.state = "read";
    i.steers = [];
  }

  #close(i: Input, stage: SteerReceipt["stage"], reason?: string): void {
    this.#tell(i, stage, reason === undefined ? {} : { reason });
    i.state = "closed";
    i.steers = [];
  }

  /** A message came for the agent, with `runId`. */
  accept(runId: string, steers: string[] = [], behind = false): void {
    // Sent again under another run: what was held of it goes with this one.
    for (const i of this.all) {
      if (!i.steers.some((id) => steers.includes(id))) continue;
      i.steers = i.steers.filter((id) => !steers.includes(id));
      if (i.carrier === null && !i.steers.length) i.state = "closed";
    }
    this.all = this.all.filter((i) => i.carrier !== null || open(i));
    this.all.push({ runId, steers, behind, state: "waiting", carrier: runId });
  }

  /** The node's own words to the agent, which go ahead of what it gets next. */
  note(text: string): void {
    this.all.unshift({ text, steers: [], behind: false, state: "waiting", carrier: null });
  }

  /** `runId` goes to the program now, and the held messages it brings with it: written before the program is called.
   * Undoes the latter for a program that had gone. */
  hand(runId: string, held: Input[]): () => void {
    const before = held.map((i) => ({ i, state: i.state }));
    for (const i of held) i.carrier = runId;
    for (const i of this.all) if (i.carrier === runId && i.state === "waiting") i.state = "handed";
    return () => {
      for (const { i, state } of before) Object.assign(i, { state, carrier: null });
    };
  }

  /** OpenAI's RunStarted can precede even the prompt RPC. Wait for the matching user input or a confirmed reply. */
  started(runId: string, turn: string, waitForInput: boolean): void {
    for (const i of this.all) {
      if (i.carrier !== runId || i.state === "closed") continue;
      i.turn = turn;
      delete i.reply;
      if (!waitForInput) this.#delivered(i);
    }
  }

  /** The model was asked with these runs' messages. */
  seen(runIds: string[]): void {
    for (const i of this.all) {
      if (i.carrier === null || !runIds.includes(i.carrier) || i.state === "closed") continue;
      if (i.turn !== undefined) {
        i.seenAt ??= nowIso();
        this.#delivered(i);
      }
      i.state = "read";
    }
  }

  /** The turn `runId` did a step of its own: it has what it began with. What joined it later shows by `seen` or `text`. */
  worked(runId: string | undefined): void {
    for (const i of this.all) if (i.carrier === runId && open(i)) i.state = "read";
  }

  /** Text of the turn `runId`. An unrelated turn in this session cannot acknowledge an earlier send. `proof`: it is the
   * model's; else it may be the program's own, and counts only once the turn ended well. */
  text(runId: string | undefined, messageId: string, text: string, proof = true): void {
    if (!runId || !text.trim()) return;
    const reply = { messageId, excerpt: clip(text) };
    for (const i of this.all) {
      if (i.carrier === null || i.turn !== runId || i.state === "closed") continue;
      if (i.delivered && (proof || i.state === "read")) this.#acknowledged(i, reply);
      else i.reply = reply;
    }
  }

  sendNow(runId: string, outcome: string, stoppedTool: string | undefined): void {
    if (outcome !== "stopped") return;
    for (const i of this.all) if (i.carrier === runId) i.stopped = stoppedTool ? { tool: stoppedTool } : {};
  }

  /** `runId` ends and the session goes on: what of it isn't known to be read is held for the next run. `text`: its own
   * words from now on, where its start made them others. */
  hold(runId: string, text?: string): void {
    for (const i of this.all) {
      if (i.carrier !== runId || !open(i)) continue;
      if (text !== undefined && i.runId === runId) i.text = text;
      if (i.state === "handed") i.maybe = true;
      i.state = "waiting";
      i.carrier = null;
      for (const k of ["turn", "stopped", "delivered", "seenAt", "reply"] as const) delete i[k];
      this.#tell(i, "queued", { heldForRecovery: true });
    }
  }

  /** The program goes on with the turn in other words than the message's, which nothing will confirm any more: who waits
   * for it is told now, so it never goes in later. */
  continued(runId: string): void {
    for (const i of this.all) {
      if (i.carrier !== runId || !i.steers.length) continue;
      if (i.delivered) this.#close(i, "unacknowledged");
      else this.#close(i, "failed", "the run ended before the agent confirmed receipt");
    }
  }

  /** Taken back, by its sender or (`byStop`) by a stop that ends what waits too. Of what the run brought for others, a
   * sender takes back only its own. Whether it was there. */
  withdrawn(runId: string, byStop: boolean): boolean {
    const own = (i: Input) => (i.carrier === runId || i.carrier === null) && i.runId === runId;
    const taken = this.all.filter((i) => i.state !== "closed" && (own(i) || (byStop && i.carrier === runId)));
    for (const i of taken) this.#close(i, "withdrawn", byStop ? "the turn it waited on was stopped before it took this in" : undefined);
    this.all = this.all.filter((i) => i.carrier !== null || i.state !== "closed");
    this.hold(runId);
    return taken.length > 0;
  }

  /** Nothing that comes after may bring a held message. A note stays, and so does what `keep` names. */
  closeHeld(reason: string, keep?: string): void {
    for (const i of this.held) if ((i.runId !== undefined || i.unknown) && i.runId !== keep) this.#close(i, "failed", reason);
    this.all = this.all.filter((i) => i.carrier !== null || i.state !== "closed");
  }

  /** The run `runId` is over, and nothing of it goes again. */
  ended(runId: string, completed: boolean, failedWith?: string): void {
    for (const i of this.all) {
      if (i.carrier !== runId) continue;
      if (completed && i.reply) {
        this.#delivered(i);
        this.#acknowledged(i, i.reply);
      } else if (i.delivered) this.#close(i, "unacknowledged");
      else this.#close(i, "failed", headUtf16(failedWith ?? "the run ended before the agent confirmed receipt", 400));
    }
    this.all = this.all.filter((i) => i.carrier !== runId);
  }
}

/** What a node before these records kept of a session's messages. */
export type Before = {
  unsent?: string[];
  unsentRunIds?: string[] | null;
  carriedInputs?: { runId: string; text: string }[];
  steerTracks?: { runId: string; steerId: string; behind: boolean; carrier?: string | null; replyRun?: string; stopped?: { tool?: string }; delivered: boolean; seenAt?: string; reply?: Input["reply"] }[];
};

/** Its records, made from that. `active`: the runs not over yet that brought a message, and whether a program may have
 * been given it; that node didn't say how far it got, so it isn't known. */
export function fromBefore(before: Before, active: { runId: string; given: boolean }[], stored: (runId: string) => string | undefined): Input[] {
  const ids = [...(before.unsentRunIds ?? [])];
  const held = (before.unsent ?? []).map((text): Input => {
    const at = ids.findIndex((id) => stored(id) === text);
    const runId = at < 0 ? undefined : ids.splice(at, 1)[0];
    return { ...(runId === undefined ? { text, ...(before.unsentRunIds === null ? { unknown: true as const } : {}) } : { runId }), steers: [], behind: false, state: "waiting", carrier: null };
  });
  // One whose words are in another's goes with them.
  const within = (runId: string, carrier: string | null): Input => ({ runId, text: "", steers: [], behind: false, state: "waiting", carrier });
  const all = [...held, ...ids.map((id) => within(id, null))];
  for (const { runId, given } of active) {
    const text = before.carriedInputs?.find((i) => i.runId === runId)?.text;
    all.push({ runId, ...(text === undefined ? {} : { text }), steers: [], behind: false, state: given ? "handed" : "waiting", carrier: runId });
  }
  for (const t of before.steerTracks ?? []) {
    let i = all.find((i) => i.runId === t.runId);
    if (!i) all.push((i = within(t.runId, t.carrier === undefined ? t.runId : t.carrier)));
    i.steers.push(t.steerId);
    i.behind = t.behind;
    if (t.replyRun !== undefined) i.turn = t.replyRun;
    if (t.stopped) i.stopped = t.stopped;
    if (t.delivered) i.delivered = true;
    if (t.seenAt !== undefined) [i.seenAt, i.state] = [t.seenAt, "read"];
    if (t.reply) i.reply = t.reply;
  }
  return all;
}
