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
  /** From a node before these records: one text with the messages of all these runs (null: it didn't say whose), which
   * nobody can take a part of back. `from`: the run each tag came with. */
  runs?: string[] | null;
  from?: Record<string, string>;
  /** A first run's: the message at the end of its brief, and whether that is off it (`#briefOnly`). */
  bundled?: string;
  cut?: true;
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
/** Not one of the node's own notes. */
const isMessage = (i: Input) => i.runId !== undefined || i.runs !== undefined;

/** `text` without the last `part` of it. */
function without(text: string, part: string): string {
  const at = text.lastIndexOf(part);
  return at < 0 ? text : `${text.slice(0, at).trimEnd()}${text.slice(at + part.length)}`;
}

/** What these messages say to the agent, each marked where it may be there already. `stored`: the text a run was sent with. */
export const words = (inputs: Input[], stored: (runId: string) => string | undefined): string[] =>
  inputs.flatMap((i) => {
    const all = i.text ?? (i.runId === undefined ? undefined : stored(i.runId));
    const text = all && i.cut ? without(all, i.bundled!) : all;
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
    return this.held.some(isMessage);
  }

  #tell(i: Input, stage: SteerReceipt["stage"], more: Partial<SteerReceipt> = {}): void {
    for (const steerId of i.steers)
      this.emit({ sessionId: this.sessionId, runId: i.from?.[steerId] ?? i.runId!, steerId, stage, at: nowIso(), ...(i.seenAt ? { seenAt: i.seenAt } : {}), ...more });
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

  /** What came along with the brief of the first run `runId` goes no more, and who waited for that is told; the brief
   * itself stays. */
  #briefOnly(i: Input, runId: string, stage: SteerReceipt["stage"], reason?: string): void {
    this.#tell(i, stage, reason === undefined ? {} : { reason });
    i.steers = [];
    if (i.bundled !== undefined) i.cut = true;
    if (i.runs === undefined) return;
    i.runId = runId;
    for (const k of ["text", "runs", "from"] as const) delete i[k];
  }

  /** A message came for the agent, with `runId`. `bundled`: it is the end of a first run's brief. */
  accept(runId: string, steers: string[] = [], behind = false, bundled?: string): void {
    // Sent again under another run: what was held of it goes with this one.
    for (const i of this.all) {
      if (!i.steers.some((id) => steers.includes(id))) continue;
      i.steers = i.steers.filter((id) => !steers.includes(id));
      if (i.carrier !== null || i.steers.length || i.runs !== undefined) continue;
      if (i.bundled === undefined) i.state = "closed";
      else i.cut = true;
    }
    this.all = this.all.filter((i) => i.carrier !== null || open(i));
    this.all.push({ runId, steers, behind, state: "waiting", carrier: runId, ...(bundled ? { bundled } : {}) });
  }

  /** The node's own words to the agent, which go ahead of what it gets next. */
  note(text: string): void {
    this.all.unshift({ text, steers: [], behind: false, state: "waiting", carrier: null });
  }

  /** `runId` goes to the program now, and the held messages it brings with it: written before the program is called. */
  hand(runId: string, held: Input[]): void {
    for (const i of held) i.carrier = runId;
    for (const i of this.all) if (i.carrier === runId && i.state === "waiting") i.state = "handed";
  }

  /** The program had gone and wasn't given `runId`: what it was to bring for others is held again. `held`: what it was
   * handed just now, as `hand` had it; what it brought before, an earlier program may have. */
  refused(runId: string, held: Input[]): void {
    for (const i of this.all) {
      if (i.carrier !== runId || i.runId === runId || !open(i)) continue;
      if (held.some((h) => h.runId === i.runId && h.text === i.text)) Object.assign(i, { state: "waiting", carrier: null });
      else this.#hold(i);
    }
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
      this.#hold(i);
    }
  }

  #hold(i: Input): void {
    if (i.state === "handed") i.maybe = true;
    i.state = "waiting";
    i.carrier = null;
    for (const k of ["turn", "stopped", "delivered", "seenAt", "reply"] as const) delete i[k];
    this.#tell(i, "queued", { heldForRecovery: true });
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

  /** Whether the message of `runId` is in one text with others, and can't be taken back. */
  inOneText(runId: string): boolean {
    return this.all.some((i) => i.runs !== undefined && (i.carrier === runId || !!i.runs?.includes(runId)));
  }

  /** Taken back, by its sender or (`byStop`) by a stop that ends what waits too. Of what the run brought for others, a
   * sender takes back only its own. Whether it was there. */
  withdrawn(runId: string, byStop: boolean): boolean {
    const own = (i: Input) => (i.carrier === runId || i.carrier === null) && i.runId === runId;
    const taken = this.all.filter((i) => i.state !== "closed" && (own(i) || (byStop && i.carrier === runId)));
    for (const i of taken) {
      if (!byStop && i.carrier === null && i.bundled !== undefined) this.#briefOnly(i, runId, "withdrawn");
      else this.#close(i, "withdrawn", byStop ? "the turn it waited on was stopped before it took this in" : undefined);
    }
    this.all = this.all.filter((i) => i.carrier !== null || i.state !== "closed");
    this.hold(runId);
    return taken.length > 0;
  }

  /** Nothing that comes after may bring a held message. A note stays, and so does the brief of the first run `brief`. */
  closeHeld(reason: string, brief?: string): void {
    for (const i of this.held.filter(isMessage)) {
      if (brief !== undefined && (i.runId === brief || i.runs?.includes(brief))) this.#briefOnly(i, brief, "failed", reason);
      else this.#close(i, "failed", reason);
    }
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

/** Its records, made from that: one for what it held, and one for each run not over yet (`active`, with those whose
 * messages it brought along). That node didn't say how far a message got, so each that it doesn't show as read counts as
 * handed over and not known. */
export function fromBefore({ unsent, unsentRunIds = [], carriedInputs, steerTracks = [] }: Before, active: { runId: string; carried?: string[] | null }[], stored: (runId: string) => string | undefined): Input[] {
  const record = (carrier: string | null, brought: string[] | null, text?: string): Input => {
    const tags = steerTracks.filter((t) => (t.carrier === undefined ? t.runId : t.carrier) === carrier);
    const runs = [...new Set([...(brought ?? []), ...tags.map((t) => t.runId)])].filter((id) => id !== carrier);
    if (carrier !== null) runs.push(carrier);
    const whose: Partial<Input> = brought && runs.length === 1
      ? { runId: runs[0], ...(text === undefined ? {} : { text }) }
      : { runs: brought && runs, text: text ?? runs.map(stored).filter(Boolean).join("\n\n"), from: Object.fromEntries(tags.map((t) => [t.steerId, t.runId])) };
    const i: Input = { ...whose, steers: tags.map((t) => t.steerId), behind: tags.some((t) => t.behind), state: "handed", carrier };
    if (carrier === null) return { ...i, state: "waiting", maybe: true };
    for (const t of tags) {
      if (t.replyRun !== undefined) i.turn = t.replyRun;
      if (t.stopped) i.stopped = t.stopped;
      if (t.delivered) i.delivered = true;
      if (t.seenAt !== undefined) [i.seenAt, i.state] = [t.seenAt, "read"];
      if (t.reply) i.reply = t.reply;
    }
    return i;
  };
  const notes = unsentRunIds?.length === 0;
  const held = !unsent?.length ? [] : notes ? unsent.map((text): Input => ({ text, steers: [], behind: false, state: "waiting", carrier: null })) : [record(null, unsentRunIds, unsent.join("\n\n"))];
  return [...held, ...active.map(({ runId, carried = [] }) => record(runId, carried, carriedInputs?.find((i) => i.runId === runId)?.text))];
}
