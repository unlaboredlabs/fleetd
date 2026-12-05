// A stand-in node for the delivery property (delivery.test.ts): it speaks the session link to the hub's real executor
// as fleetd's node does, and keeps what the property checks against. No claude: a turn is a step the test takes.
//
// What it copies from the real node (src/node/sessions/index.ts):
// - a send is recorded by its run id before anything else, and a second send of a run it has answers as the first
//   did (`#beginRun`): the node dedupes on the run id, which the hub derives from the request id;
// - a send to a thread with no turn running starts one with it; one sent during a turn waits behind it (`queued`) and
//   joins it at a tool boundary or starts the next turn;
// - a steer's receipts (`delivered` when a turn takes its message, `acknowledged` when that turn ends, `unacknowledged`
//   when it was cut) are machine events, stored and replayed to a subscribe with a cursor; a subscribe without one
//   gets a snapshot, which carries none, after the receipts past its `receiptsAfter` (`#subscribe`);
// - what the node has is kept across a link drop and a hub restart: only the link goes.
import type { Executors, HubToNodeSession } from "../../src/hub/executor/index.ts";
import type { MachineEvent, SessionOutput } from "../../src/shared/sessions.ts";
import { Crashed } from "./crash-db.ts";

export type Run = {
  runId: string;
  threadId: string;
  text: string;
  steer?: string;
  /** Which turn took it in; undefined while it waits. */
  turn?: number;
};

type Thread = {
  /** Runs waiting for a turn, oldest first. */
  waiting: string[];
  /** The turn running now and the runs it took in. */
  turn?: { n: number; runs: string[] };
};

type Link = { id: number; ex: Executors; subscribed: boolean; alive: boolean };

const AT = (ms: number) => new Date(ms).toISOString();

export class StandInNode {
  /** Every run the node took, by run id, in the order it took them. */
  readonly runs = new Map<string, Run>();
  /** Run ids in the order turns took them in, per thread. */
  readonly took = new Map<string, string[]>();
  private readonly threads = new Map<string, Thread>();
  private readonly events: { seq: number; at: string; event: MachineEvent }[] = [];
  private turns = 0;
  private links = 0;
  private link: Link | undefined;
  /** While slow, frames from the hub wait here (in order) until it is fast again or the link drops. */
  slow = false;
  private held: { linkId: number; frame: HubToNodeSession }[] = [];

  constructor(
    readonly machineId: string,
    readonly projectId: string,
    threadIds: string[],
    private readonly now: () => number,
  ) {
    for (const t of threadIds) {
      this.threads.set(t, { waiting: [] });
      this.took.set(t, []);
    }
  }

  get linked(): boolean {
    return this.link?.alive === true;
  }

  /** Links to a hub's executor, as a node's link does once the hub welcomed it; the link server marks it ready. */
  connect(ex: Executors): void {
    this.drop();
    const link: Link = { id: ++this.links, ex, subscribed: false, alive: true };
    this.link = link;
    ex.attach(this.machineId, { linkId: link.id, send: (frame) => this.receive(link, frame) });
    void ex.awaitLive(this.machineId).then(() => {
      if (link.alive) ex.setRunnerReady(this.machineId, true);
    });
  }

  /** The link drops (the socket closed): frames in transit are lost, the hub's executor lets it go. */
  drop(): void {
    const link = this.link;
    if (!link) return;
    link.alive = false;
    this.link = undefined;
    this.held = this.held.filter((h) => h.linkId !== link.id);
    link.ex.detachLink(this.machineId, link.id);
  }

  /** Back to answering at once: what waited is taken now, in order. */
  fast(): void {
    this.slow = false;
    const held = this.held;
    this.held = [];
    for (const h of held) if (this.link?.id === h.linkId) this.take(this.link, h.frame);
  }

  private receive(link: Link, frame: HubToNodeSession): boolean {
    if (!link.alive) return false;
    if (this.slow) this.held.push({ linkId: link.id, frame });
    else queueMicrotask(() => this.take(link, frame));
    return true;
  }

  private reply(link: Link, id: string, ok: SessionOutput): void {
    if (link.alive) this.hand(link, { t: "session_reply", id, result: { ok } });
  }

  /** A frame to the hub: once on the wire it is the hub's, so a hub that dies taking it doesn't stop the node. */
  private hand(link: Link, frame: Parameters<Executors["handleFrame"]>[1]): void {
    try {
      link.ex.handleFrame(this.machineId, frame);
    } catch (error) {
      if (!(error instanceof Crashed)) throw error;
    }
  }

  private take(link: Link, frame: HubToNodeSession): void {
    if (!link.alive) return;
    const call = frame.call as { op: string; after?: number; receiptsAfter?: number; sessionId?: string; runId?: string; text?: string; steer?: { id: string } };
    switch (call.op) {
      case "subscribe": {
        link.subscribed = true;
        const latest = this.events.at(-1)?.seq ?? 0;
        const replay = call.after === undefined ? undefined : this.events.filter((e) => e.seq > call.after!);
        if (replay) for (const e of replay) this.out(link, e);
        else {
          if (call.receiptsAfter !== undefined) for (const e of this.events.filter((e) => e.seq > call.receiptsAfter! && e.event.type === "steer")) this.out(link, e);
          this.out(link, { seq: latest, at: AT(this.now()), event: { type: "snapshot", projects: [this.project()], sessions: this.summaries() } as never });
        }
        this.out(link, { seq: latest, at: AT(this.now()), event: { type: "caught_up" } as never });
        return this.reply(link, frame.id, { kind: "done" });
      }
      case "send": {
        const queued = this.accept(call.sessionId!, call.runId!, call.text!, call.steer?.id);
        return this.reply(link, frame.id, { kind: "sent", runId: call.runId!, queued } as SessionOutput);
      }
      default:
        return this.reply(link, frame.id, { kind: "done" });
    }
  }

  /** `#beginRun`: a known run answers as it stands; a new one waits behind a running turn or starts one. */
  private accept(threadId: string, runId: string, text: string, steer: string | undefined): boolean {
    const t = this.threads.get(threadId);
    if (!t) throw new Error(`the hub sent to an unknown thread ${threadId}`);
    const known = this.runs.get(runId);
    if (known) return known.turn === undefined;
    this.runs.set(runId, { runId, threadId, text, ...(steer ? { steer } : {}) });
    t.waiting.push(runId);
    if (t.turn) return true;
    this.startTurn(threadId);
    return false;
  }

  private project() {
    return { projectId: this.projectId, title: "Shop", workspaceRoot: "/srv/shop", updatedAt: AT(0) };
  }

  private summary(threadId: string) {
    const running = this.threads.get(threadId)?.turn !== undefined;
    return {
      sessionId: threadId,
      projectId: this.projectId,
      title: threadId,
      status: running ? "running" : "idle",
      model: "claude-opus-5-5",
      effort: "medium",
      runtimeMode: "full-access",
      createdAt: AT(0),
      updatedAt: AT(this.now()),
    };
  }

  private summaries() {
    return [...this.threads.keys()].map((t) => this.summary(t));
  }

  private out(link: Link, e: { seq: number; at: string; event: MachineEvent }): void {
    if (link.alive) this.hand(link, { t: "machine_event", ...e });
  }

  /** A machine event, stored and sent to a subscribed hub. */
  private emit(event: MachineEvent): void {
    const e = { seq: (this.events.at(-1)?.seq ?? 0) + 1, at: AT(this.now()), event };
    this.events.push(e);
    if (this.link?.subscribed) this.out(this.link, e);
  }

  private receipt(run: Run, stage: "delivered" | "acknowledged" | "unacknowledged", how?: string): void {
    if (!run.steer) return;
    this.emit({ type: "steer", sessionId: run.threadId, runId: run.runId, steerId: run.steer, stage, at: AT(this.now()), ...(how ? { how } : {}) } as never);
  }

  private takeIn(threadId: string, runId: string, n: number, how: string): void {
    const run = this.runs.get(runId)!;
    run.turn = n;
    this.took.get(threadId)!.push(runId);
    this.receipt(run, "delivered", how);
  }

  /** The next turn starts with the oldest waiting message; a Monitor's starts with none. */
  private startTurn(threadId: string, monitor = false): void {
    const t = this.threads.get(threadId)!;
    const n = ++this.turns;
    t.turn = { n, runs: [] };
    if (!monitor) {
      const first = t.waiting.shift();
      if (first) {
        t.turn.runs.push(first);
        this.takeIn(threadId, first, n, "turn");
      }
    }
    this.emit({ type: "session_updated", ...this.summary(threadId) } as never);
  }

  /** A tool boundary of the running turn: every waiting message joins it. */
  boundary(threadId: string): void {
    const t = this.threads.get(threadId)!;
    if (!t.turn) return;
    for (const runId of t.waiting.splice(0)) {
      t.turn.runs.push(runId);
      this.takeIn(threadId, runId, t.turn.n, "boundary");
    }
  }

  /** The turn ends (answered, or `cut` short: its box moved); a waiting message starts the next. */
  endTurn(threadId: string, cut = false): void {
    const t = this.threads.get(threadId)!;
    if (!t.turn) return;
    for (const runId of t.turn.runs) this.receipt(this.runs.get(runId)!, cut ? "unacknowledged" : "acknowledged");
    t.turn = undefined;
    if (t.waiting.length > 0) this.startTurn(threadId);
    else this.emit({ type: "session_updated", ...this.summary(threadId) } as never);
  }

  /** The agent's own Monitor fired: a turn with no message from the hub, when none runs. */
  monitor(threadId: string): void {
    if (!this.threads.get(threadId)!.turn) this.startTurn(threadId, true);
  }

  /** Whether anything still waits on the node: a message no turn took, a turn running, a frame held. */
  get busy(): boolean {
    return this.held.length > 0 || [...this.threads.values()].some((t) => t.turn !== undefined || t.waiting.length > 0);
  }
}
