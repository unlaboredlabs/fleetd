// One session's open steer receipts. Keep them with the session, not the node process: the same host
// can take a queued message and finish its answer while another node is adopting it.
import { headUtf16, nowIso } from "../util.ts";
import type { SteerReceipt } from "./types.ts";

const EXCERPT = 200;
type DeliveredHow = NonNullable<SteerReceipt["how"]>;

export type Track = {
  sessionId: string;
  runId: string;
  steerId: string;
  behind: boolean;
  /** A never-started input is held (null) then carried by another run. Receipts keep its original runId. */
  carrier?: string | null;
  /** The run whose assistant text can acknowledge this input (the original run for a join). */
  replyRun?: string;
  stopped?: { tool?: string };
  delivered: boolean;
  seenAt?: string;
  /** OpenAI without Seen: a streamed error is assistant text too, so require a successful end. */
  reply?: { messageId: string; excerpt: string };
};

const carrier = (t: Track) => t.carrier === undefined ? t.runId : t.carrier;
const clip = (text: string) => headUtf16(text.trim(), EXCERPT);

export class Steers {
  constructor(readonly emit: (receipt: SteerReceipt) => void, public tracks: Track[] = []) {}

  #receipt(t: Track, stage: SteerReceipt["stage"]): SteerReceipt {
    return { sessionId: t.sessionId, runId: t.runId, steerId: t.steerId, stage, at: nowIso(), ...(t.seenAt ? { seenAt: t.seenAt } : {}) };
  }

  track(sessionId: string, runId: string, steerId: string, behind: boolean): void {
    this.tracks = this.tracks.filter((t) => t.steerId !== steerId);
    this.tracks.push({ sessionId, runId, steerId, behind, delivered: false });
  }

  hold(runId: string): void {
    for (const t of this.tracks) {
      if (carrier(t) !== runId) continue;
      t.carrier = null;
      delete t.replyRun;
      delete t.reply;
      // One said to be delivered stays so: a turn began for it, and nothing shows that the agent read it.
      if (!t.delivered) this.emit({ ...this.#receipt(t, "queued"), heldForRecovery: true });
    }
  }

  carry(runId: string): void {
    for (const t of this.tracks) if (t.carrier === null) t.carrier = runId;
  }

  /** The session is over for good: the inputs still held for a next run fail. The runs they were sent with. */
  lost(reason: string): string[] {
    const held = this.tracks.filter((t) => t.carrier === null);
    this.tracks = this.tracks.filter((t) => t.carrier !== null);
    for (const t of held) this.emit({ ...this.#receipt(t, "failed"), reason });
    return held.map((t) => t.runId);
  }

  #takeRun(runId: string): Track[] {
    const taken = this.tracks.filter((t) => carrier(t) === runId);
    if (taken.length) this.tracks = this.tracks.filter((t) => carrier(t) !== runId);
    return taken;
  }

  #delivered(t: Track): void {
    if (t.delivered) return;
    t.delivered = true;
    const how: DeliveredHow = t.replyRun !== t.runId ? "joined" : t.stopped ? "stopped" : t.behind ? "boundary" : "turn";
    this.emit({ ...this.#receipt(t, "delivered"), how, ...(t.stopped?.tool ? { stoppedTool: clip(t.stopped.tool) } : {}) });
  }

  /** OpenAI's RunStarted can precede even the prompt RPC. Wait for the matching user input or a confirmed reply. */
  started(runId: string, replyRun: string, waitForInput: boolean): void {
    for (const t of this.tracks) {
      if (carrier(t) !== runId) continue;
      t.replyRun = replyRun;
      delete t.reply;
      if (!waitForInput) this.#delivered(t);
    }
  }

  seen(runIds: string[]): void {
    for (const t of this.tracks) {
      if (!t.replyRun || !runIds.some((id) => id === carrier(t))) continue;
      t.seenAt ??= nowIso();
      this.#delivered(t);
    }
  }

  sendNow(runId: string, outcome: string, stoppedTool: string | undefined): void {
    if (outcome !== "stopped") return;
    for (const t of this.tracks) if (carrier(t) === runId) t.stopped = stoppedTool ? { tool: stoppedTool } : {};
  }

  withdrawn(runId: string, cancelled: boolean, byStop: boolean): void {
    if (!cancelled) return;
    // Held for a next run, it is taken back by the run it was sent with.
    for (const t of this.tracks) if (t.carrier === null && t.runId === runId) t.carrier = runId;
    for (const t of this.#takeRun(runId))
      this.emit({ ...this.#receipt(t, "withdrawn"), ...(byStop ? { reason: "the turn it waited on was stopped before it took this in" } : {}) });
  }

  /** An unrelated turn in this session cannot acknowledge an earlier send. */
  text(runId: string | undefined, messageId: string, text: string): void {
    if (!runId || !text.trim()) return;
    this.tracks = this.tracks.filter((t) => {
      if (t.replyRun !== runId) return true;
      const reply = { messageId, excerpt: clip(text) };
      if (!t.delivered) {
        t.reply = reply;
        return true;
      }
      this.emit({ ...this.#receipt(t, "acknowledged"), ...reply });
      return false;
    });
  }

  /** Settle the attempt carrying these inputs. A generic continuation cannot confirm them. */
  ended(runId: string, completed: boolean, failedWith?: string): void {
    for (const t of this.#takeRun(runId)) {
      if (completed && t.reply) {
        this.#delivered(t);
        this.emit({ ...this.#receipt(t, "acknowledged"), ...t.reply });
      } else if (t.delivered) this.emit(this.#receipt(t, "unacknowledged"));
      else this.emit({ ...this.#receipt(t, "failed"), reason: headUtf16(failedWith ?? "the run ended before the agent confirmed receipt", 400) });
    }
  }
}
