// Local sockets and cross-instance routing for personal computers (`/personal/link`).
//
// Any instance can take a lead's `personal_computer` call or a person's `personal_computer_stop`/`disable` while
// another instance holds the personal computer's WebSocket. Requests are relayed over the peer server and never
// retried automatically: a deploy or instance death mid-command loses at most that result and reports it cleanly.
import {
  PC_CLOSE,
  PC_HEARTBEAT_INTERVAL_SECS,
  PC_HEARTBEAT_TIMEOUT_SECS,
  type PcClientFrame,
  type PcHubFrame,
} from "fleetd/shared/personal_computer_link";
import { closeDelayMs, failure, perInstance, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { links as machineLinks } from "../link/links.ts";
import { machineIds, machineLink } from "../link/rows.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import type { ScreenReplyFrame, ScreenRequestFrame } from "./screen.ts";
import { getPersonalComputer, hasPersonalComputers, holder, isOwnerActive } from "./store.ts";

export type PersonalLinkErrorReason = "offline" | "lost" | "no_reply" | "revoked";

export class PersonalLinkError extends Error {
  constructor(
    readonly computerId: string,
    readonly reason: PersonalLinkErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "PersonalLinkError";
  }
}

export type LivePersonalLink = {
  readonly team: string;
  readonly computerId: string;
  readonly personId: string;
  readonly linkId: number;
  write(frame: PcHubFrame): boolean;
  close(code: number, reason: string): Promise<void>;
};

export type PcRequestFrame =
  | Extract<PcHubFrame, { t: "pc_run" | "pc_read_file" | "pc_write_file" | "pc_fetch_file" | "pc_stop" }>
  | ScreenRequestFrame;

export type PcReplyFrame =
  | Extract<
      PcClientFrame,
      { t: "pc_run_result" | "pc_read_file_result" | "pc_write_file_result" | "pc_fetch_file_result" | "pc_stop_result" }
    >
  | ScreenReplyFrame;

const EXPECTED_REPLY: Record<PcRequestFrame["t"], PcReplyFrame["t"]> = {
  pc_run: "pc_run_result",
  pc_read_file: "pc_read_file_result",
  pc_write_file: "pc_write_file_result",
  pc_fetch_file: "pc_fetch_file_result",
  pc_stop: "pc_stop_result",
  pc_screenshot: "pc_screenshot_result",
  pc_screen_tree: "pc_screen_tree_result",
  pc_screen_act: "pc_screen_act_result",
  pc_screen_input: "pc_screen_input_result",
};

type Failure = { reason: PersonalLinkErrorReason; message: string };

type LocalWaiter = {
  key: string;
  linkId: number;
  computerId: string;
  expected: PcReplyFrame["t"];
  timer: Timer;
  resolve(frame: PcReplyFrame): void;
  reject(error: PersonalLinkError): void;
};

type PeerWaiter = {
  computerId: string;
  address: string;
  timer: Timer;
  resolve(frame: PcReplyFrame): void;
  reject(error: PersonalLinkError): void;
};

const RELAY_GRACE_SEC = 5;
const REPLACED_REASON = "a newer connection for this computer took over";

const offline = (computerId: string): Failure => ({
  reason: "offline",
  message: `${computerId} is not linked to the workspace`,
});

const lost = (computerId: string): Failure => ({
  reason: "lost",
  message: `the connection to ${computerId} dropped before the call finished`,
});

export class PersonalLinks {
  readonly timings = {
    heartbeatMs: PC_HEARTBEAT_INTERVAL_SECS * 1000,
    silenceMs: PC_HEARTBEAT_TIMEOUT_SECS * 1000,
    helloMs: 10_000,
  };
  stopping = false;
  private readonly live = new Map<string, LivePersonalLink>();
  private readonly localPending = new Map<string, LocalWaiter>();
  private readonly asked = new Map<string, PeerWaiter>();
  private readonly ends = new Set<Promise<void>>();

  constructor(private readonly service: Service) {}

  local(team: string, computerId: string): LivePersonalLink | undefined {
    return this.live.get(`${team}/${computerId}`);
  }

  attach(link: LivePersonalLink): () => void {
    const key = `${link.team}/${link.computerId}`;
    const previous = this.live.get(key);
    this.live.set(key, link);
    if (previous) void previous.close(PC_CLOSE.REPLACED, REPLACED_REASON);
    return () => {
      if (this.live.get(key) === link) this.live.delete(key);
      // Fail every in-flight request bound to this socket as lost — never retry.
      for (const [id, waiter] of this.localPending) {
        if (waiter.key === key && waiter.linkId === link.linkId) {
          this.localPending.delete(id);
          clearTimeout(waiter.timer);
          waiter.reject(new PersonalLinkError(link.computerId, "lost", lost(link.computerId).message));
        }
      }
    };
  }

  ending(end: Promise<void>): void {
    this.ends.add(end);
    void end.finally(() => this.ends.delete(end));
  }

  /** Delivers a `pc_*_result` frame from a local personal computer socket to its waiting caller. */
  onClientReply(team: string, computerId: string, linkId: number, frame: PcReplyFrame): boolean {
    const waiter = this.localPending.get(frame.id);
    if (!waiter) return false;
    if (waiter.key !== `${team}/${computerId}` || waiter.linkId !== linkId || waiter.expected !== frame.t) return false;
    this.localPending.delete(frame.id);
    clearTimeout(waiter.timer);
    waiter.resolve(frame);
    return true;
  }

  /**
   * Sends a request frame to a personal computer wherever its link lives. Never retries.
   * Rejects with `PersonalLinkError`.
   */
  request(
    team: string,
    computerId: string,
    frame: PcRequestFrame,
    options: { linkId?: number; waitSec: number; tx?: Tx },
  ): Promise<PcReplyFrame> {
    const local = this.local(team, computerId);
    if (local) {
      if (options.linkId !== undefined && options.linkId !== local.linkId) {
        return Promise.reject(new PersonalLinkError(computerId, "offline", REPLACED_REASON));
      }
      return this.requestHere(local, frame, options.waitSec);
    }
    const id = crypto.randomUUID();
    return new Promise<PcReplyFrame>((resolve, reject) => {
      const fail = (err: Failure) => this.failAsked(id, err);
      const timer = setTimeout(
        () => fail({ reason: "no_reply", message: `${computerId} did not answer within ${options.waitSec} s` }),
        (options.waitSec + RELAY_GRACE_SEC) * 1000,
      );
      this.asked.set(id, { computerId, address: "", timer, resolve, reject });
      void this.relay(
        team,
        computerId,
        "/personal/request",
        { id, frame, linkId: options.linkId, waitSec: options.waitSec, from: this.service.instance.peerAddress },
        options.tx,
        id,
      ).then(
        (err) => err && fail(err),
        (error) => {
          fail(offline(computerId));
          console.error(`personal link: reading computer holder failed: ${failure(error)}`);
        },
      );
    });
  }

  private requestHere(link: LivePersonalLink, frame: PcRequestFrame, waitSec: number): Promise<PcReplyFrame> {
    const id = frame.id || crypto.randomUUID();
    const stamped = { ...frame, id } as PcRequestFrame;
    const expected = EXPECTED_REPLY[frame.t];
    return new Promise<PcReplyFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.localPending.delete(id);
        reject(new PersonalLinkError(link.computerId, "no_reply", `${link.computerId} did not answer within ${waitSec} s`));
      }, waitSec * 1000);
      this.localPending.set(id, {
        key: `${link.team}/${link.computerId}`,
        linkId: link.linkId,
        computerId: link.computerId,
        expected,
        timer,
        resolve,
        reject,
      });
      if (!link.write(stamped)) {
        this.localPending.delete(id);
        clearTimeout(timer);
        reject(new PersonalLinkError(link.computerId, "lost", lost(link.computerId).message));
      }
    });
  }

  private async relay(
    team: string,
    computerId: string,
    path: string,
    body: Record<string, unknown>,
    tx?: Tx,
    askedId?: string,
  ): Promise<Failure | undefined> {
    const { db, instance, peer } = this.service;
    let at: Awaited<ReturnType<typeof holder>>;
    if (tx) at = await holder(tx, computerId);
    else {
      try {
        at = await db.transaction(team, (own) => holder(own, computerId));
      } catch (error) {
        console.error(`personal link: reading computer holder failed: ${failure(error)}`);
        return offline(computerId);
      }
    }
    if (!at || at.instanceId === instance.id) return offline(computerId);
    const waiting = askedId === undefined ? undefined : this.asked.get(askedId);
    if (waiting) waiting.address = at.address;
    const answer = await peer(at.address, path, { ...body, team, computerId });
    if (!answer?.ok) return lost(computerId);
    return ((await answer.json()) as { error?: Failure }).error;
  }

  private failAsked(id: string, err: Failure): void {
    const waiting = this.asked.get(id);
    if (!waiting) return;
    this.asked.delete(id);
    clearTimeout(waiting.timer);
    waiting.reject(new PersonalLinkError(waiting.computerId, err.reason, err.message));
  }

  /** Marks active run(s) stopped in DB and tells the linked computer to stop them, wherever its link lives. */
  async stopWork(team: string, computerId: string, runId?: string, byPerson = true): Promise<boolean> {
    await this.service.db.transaction(team, async (tx) => {
      if (byPerson) {
        if (runId !== undefined) {
          await forEveryBot(tx, "its person stops whatever runs on it", () => tx`update personal_computer_runs set stopped = true, stopped_by_person = true where computer_id = ${computerId} and handle = ${runId} and result is null`.execute());
        } else {
          await forEveryBot(tx, "its person stops whatever runs on it", () => tx`update personal_computer_runs set stopped = true, stopped_by_person = true where computer_id = ${computerId} and result is null`.execute());
        }
      } else {
        if (runId !== undefined) {
          await tx`update personal_computer_runs set stopped = true where computer_id = ${computerId} and handle = ${runId} and result is null`;
        } else {
          await forEveryBot(tx, "everything on the computer is stopped", () => tx`update personal_computer_runs set stopped = true where computer_id = ${computerId} and result is null`.execute());
        }
      }
    });
    try {
      const reply = await this.request(
        team,
        computerId,
        { t: "pc_stop", id: "", ...(runId !== undefined ? { runId } : {}), byPerson },
        { waitSec: 10 },
      );
      return reply.t === "pc_stop_result" && reply.stopped === true;
    } catch (error) {
      if (error instanceof PersonalLinkError) return false;
      throw error;
    }
  }

  /** Immediately closes a revoked computer's socket with `PC_CLOSE.REVOKED` (4002), wherever its link lives. */
  async disconnectRevoked(
    team: string,
    computerId: string,
    reason: string,
    hint?: { instanceId: string; address: string },
  ): Promise<void> {
    const local = this.local(team, computerId);
    if (local) {
      await local.close(PC_CLOSE.REVOKED, reason);
      return;
    }
    try {
      const at = hint ?? (await this.service.db.transaction(team, (tx) => holder(tx, computerId)));
      if (!at) return;
      if (at.instanceId === this.service.instance.id) {
        await this.local(team, computerId)?.close(PC_CLOSE.REVOKED, reason);
      } else {
        await this.service.peer(at.address, "/personal/revoked", { team, computerId, reason });
      }
    } catch (error) {
      console.error(`personal link: revoked computer wasn't told: ${failure(error)}`);
    }
  }

  /** POST /personal/request, on the holder. */
  async onRequest(request: Request): Promise<Response> {
    const { id, team, computerId, frame, waitSec, from, linkId } = (await request.json()) as {
      id: string;
      team: string;
      computerId: string;
      frame: PcRequestFrame;
      waitSec: number;
      from: string;
      linkId?: number;
    };
    const link = this.local(team, computerId);
    if (!link || (linkId !== undefined && link.linkId !== linkId)) {
      return Response.json({ error: offline(computerId) });
    }
    const answer = async (body: Record<string, unknown>) => {
      if (!(await this.service.peer(from, "/personal/reply", { id, ...body }))?.ok) {
        await this.service.peer(from, "/personal/reply", { id, ...body });
      }
    };
    void this.requestHere(link, frame, waitSec).then(
      (reply) => answer({ frame: reply }),
      (error) =>
        answer({
          error:
            error instanceof PersonalLinkError
              ? { reason: error.reason, message: error.message }
              : lost(computerId),
        }),
    );
    return Response.json({});
  }

  /** POST /personal/reply, on the asker. */
  async onReply(request: Request): Promise<Response> {
    const { id, frame, error } = (await request.json()) as { id: string; frame?: PcReplyFrame; error?: Failure };
    const waiting = this.asked.get(id);
    if (waiting && frame) {
      this.asked.delete(id);
      clearTimeout(waiting.timer);
      waiting.resolve(frame);
    } else if (error) {
      this.failAsked(id, error);
    }
    return Response.json({});
  }

  /** POST /personal/replaced, on an instance that held an older socket for the same computerId. */
  async onReplaced(request: Request): Promise<Response> {
    const { team, computerId, linkId } = (await request.json()) as { team: string; computerId: string; linkId: number };
    const link = this.local(team, computerId);
    if (link && link.linkId < linkId) void link.close(PC_CLOSE.REPLACED, REPLACED_REASON);
    return Response.json({});
  }

  /** POST /personal/revoked, on an instance holding a revoked computer's socket. */
  async onRevoked(request: Request): Promise<Response> {
    const { team, computerId, reason } = (await request.json()) as { team: string; computerId: string; reason: string };
    const link = this.local(team, computerId);
    if (link) await link.close(PC_CLOSE.REVOKED, reason || "personal computer revoked");
    return Response.json({});
  }

  /** Checks all local sockets of `team` (or all teams when undefined) and drops any revoked or removed-owner links. */
  async recheck(team?: string, options?: { notifyAbsence?: boolean }): Promise<void> {
    const targets = [...this.live.values()].filter((link) => team === undefined || link.team === team);
    for (const link of targets) {
      try {
        const active = await this.service.db.transaction(link.team, async (tx) => {
          const pc = await getPersonalComputer(tx, link.computerId);
          return Boolean(pc && pc.revokedAt === undefined && (await isOwnerActive(tx, pc.personId)));
        });
        if (!active) await link.close(PC_CLOSE.REVOKED, "personal computer revoked or owner removed");
      } catch (error) {
        console.warn(`personal link: recheck failed for ${link.computerId}: ${failure(error)}`);
      }
    }
    if (team !== undefined && options?.notifyAbsence) {
      try {
        const hasAny = await this.service.db.transaction(team, hasPersonalComputers);
        if (!hasAny) notifyPresenceChanged(this.service, team, false);
      } catch {
        // Best-effort presence update after people.changed.
      }
    }
  }

  /** With the instance's beat: fail peer waiters whose holder died, and drop any locally-held revoked sockets. */
  async beat(): Promise<void> {
    if (this.asked.size > 0) {
      const rows = await this.service.db.sql<{ address: string }[]>`
        select address from instances where seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
      const alive = new Set(rows.map((row) => row.address));
      for (const [id, waiting] of this.asked) {
        if (waiting.address !== "" && !alive.has(waiting.address)) {
          this.failAsked(id, lost(waiting.computerId));
        }
      }
    }
    if (this.live.size > 0) await this.recheck();
  }

  /** Instance stopping: close every local personal-computer socket with 1012 and fail in-flight waiters as lost. */
  async drain(): Promise<void> {
    this.stopping = true;
    const all = [...this.live.values()];
    await Promise.all(
      all.map((link, i) =>
        Bun.sleep(closeDelayMs(i, all.length)).then(() => link.close(PC_CLOSE.RESTART, "workspace restarting")),
      ),
    );
    for (const id of [...this.asked.keys()]) {
      const waiting = this.asked.get(id);
      if (waiting) this.failAsked(id, lost(waiting.computerId));
    }
    await Promise.all(this.ends);
  }
}

export const personalLinks = perInstance((service) => new PersonalLinks(service));

/**
 * Tells every online machine in `team` (linked machines and hosted runner alike) whether anyone in the team has had a
 * personal computer (`hasPersonalComputers`), so leads dynamically gain or lose the `personal_computer` tool.
 */
export function notifyPresenceChanged(service: Service, team: string, enabled: boolean): void {
  void (async () => {
    const online = await service.db.transaction(team, async (tx) => {
      const out: string[] = [];
      for (const id of await machineIds(tx)) {
        const link = await machineLink(tx, id);
        if (link?.linked) out.push(id);
      }
      return out;
    });
    await Promise.all(
      online.map((machineId) =>
        machineLinks(service)
          .request(team, machineId, { t: "node_action", id: "", action: "personal_computers", enabled }, { waitSec: 15 })
          .catch((error: unknown) => console.warn(`personal: ${team}: presence not told to ${machineId}: ${failure(error)}`)),
      ),
    );
  })().catch((error: unknown) => console.warn(`personal: ${team}: machines were not told of presence change: ${failure(error)}`));
}
