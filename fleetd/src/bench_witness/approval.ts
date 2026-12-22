import { isDeepStrictEqual as same } from "node:util";
import type { PrivateAssignment, PrivateWrite } from "../bench_git/index.ts";
import type { BenchSeal } from "../hub/train/bench.ts";
import { privateHash } from "../bench_git/contract.ts";
import { PromptSet } from "../hub/prompts/set.ts";
import { requireBench } from "../hub/train/bench_store.ts";
import type { Change } from "../shared/contracts.ts";
import { RETRY_MESSAGE } from "../shared/sessions.ts";
import type { Ledger } from "./ledger.ts";
import type { Payload } from "./store.ts";

/** The digest of a turn's input that is just `text`. */
export const textInput = (text: string) => privateHash([{ type: "text", text, text_elements: [] }]);
/** What a turn that carries a failed one on is sent: the node's own words, or the hub's once a usage limit is over.
 * A recovery's note (`recovers`) is the hub's too, but says what happened. */
const goingOn = [RETRY_MESSAGE, PromptSet.defaults().render("usage.continue", {})].map(textInput);
type Pin = { dispatch: Payload; input?: string; note?: string; joined?: boolean; continues?: string; over?: boolean; continued?: boolean };
type Link = { revision: number; head: string; dispatch: string; reportIds: number[] };
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

export class Approval {
  private phase: "initial" | "ready" | "push" | "open" | "merge" | "landed" = "initial";
  private readonly chain: Link[] = [];
  private readonly pins = new Map<string, Pin>();
  private patchId?: string;
  private blocked = false;
  private grant?: Payload;
  private verified?: BenchSeal;
  readonly seals: BenchSeal[] = [];
  changeId?: string;

  constructor(readonly number: number, readonly base: string, private readonly identity: PrivateAssignment,
    private readonly ledger: Ledger, private readonly reports: Set<number>, private readonly changes: Set<string>) {}

  verify(seal: BenchSeal) {
    requireBench(!this.grant && !this.verified && this.phase === "ready" && this.identity.branch === `fleetd/${seal.taskId}-bench` &&
      seal.revision === this.seals.length + 1 && seal.previous === (this.seals.at(-1)?.head ?? null) &&
      ["passed", "not-configured"].includes(seal.checks) && (!this.seals.length || this.blocked));
    this.verified = seal;
  }

  private join(turn: Payload, role: "review" | "writer", head: string) {
    const pin = this.pins.get(String(turn.dispatchId));
    requireBench(pin && !pin.joined && pin.input && pin.input === turn.inputSha256 &&
      pin.dispatch[role] === true && pin.dispatch.head === head && pin.dispatch.dispatchId === turn.dispatchId &&
      pin.dispatch.generation === turn.generation);
    pin.joined = true;
  }

  /** Only a dispatch that was sent and is over goes on, once, as the same turn: in its session, on its head. */
  private carryOn(id: string, dispatch: Payload) {
    const prior = this.pins.get(id);
    requireBench(prior?.over && !prior.joined && !prior.continued);
    const { dispatchId, runId, alias, ...turn } = dispatch;
    const { dispatchId: _, runId: priorRun, alias: priorAlias, ...failed } = prior.dispatch;
    requireBench(same(turn, failed) && (runId === priorRun ? uuid(alias) && alias !== priorAlias : uuid(runId) && alias === null));
    prior.continued = true;
  }

  /** The failed dispatch that `dispatchId` carries on. */
  continues(dispatchId: string) {
    return this.pins.get(dispatchId)?.continues;
  }

  /** The failed `dispatchId` goes on with the hub's recovery note, in the product's words around `fields`. */
  recovers(dispatchId: unknown, fields: unknown) {
    const pin = this.pins.get(String(dispatchId));
    const { cause, doing, used, ...rest } = fields as Record<string, string>;
    requireBench(pin?.input && !pin.joined && !pin.continued && !pin.note && same(rest, {}) &&
      [cause, doing, used].every(value => typeof value === "string" && value && value.length <= 201));
    pin.note = textInput(PromptSet.defaults().render("task.recover", { cause: cause!, doing: doing!, used: used! }));
  }

  reconciled(dispatchId: string) {
    const pin = this.pins.get(dispatchId);
    if (pin) pin.over = true;
  }

  accept(event: string, data: Payload) {
    requireBench(!this.grant && this.phase !== "landed");
    const { branch } = this.identity;
    const seal = this.seals.at(-1);
    const number = this.number;
    if (this.phase === "initial") {
      requireBench(event === "mirrorVerified" && same(data, {}));
      this.phase = "ready";
      return;
    }
    if (event === "launchIntent" || event === "sendIntent") {
      const dispatch = data.dispatch as Payload;
      const id = dispatch.dispatchId;
      requireBench(this.phase === "ready" && typeof id === "string" && id && dispatch.trialId === this.identity.trialId &&
        dispatch.projectId === this.identity.project.projectId && uuid(dispatch.generation));
      const pin = this.pins.get(id);
      if (event === "launchIntent") {
        const { continues } = data;
        requireBench(!pin && [data.argsSha256, data.configSha256, data.nodeConfigSha256].every(digest) && Number.isSafeInteger(data.listenerPort));
        if (continues === undefined) {
          requireBench([...this.pins.values()].every(({ dispatch: other }) => other.generation !== dispatch.generation));
          this.pins.set(id, { dispatch });
        } else {
          this.carryOn(String(continues), dispatch);
          this.pins.set(id, { dispatch, continues: String(continues) });
        }
      } else {
        const { continues } = pin ?? {};
        const note = continues && this.pins.get(continues)?.note;
        requireBench(pin && !pin.input && same(dispatch, pin.dispatch) && digest(data.inputSha256) &&
          (note ? data.inputSha256 === note : goingOn.includes(data.inputSha256) === (continues !== undefined)));
        pin.input = data.inputSha256;
      }
      return;
    }
    if (event === "revisionIntent") {
      const current = this.verified;
      const turn = data.turn as Payload;
      requireBench(this.phase === "ready" && current && current.dispatch && same(data.seal, current) &&
        data.branch === branch && data.number === (seal ? number : 0) && turn.dispatchId === current.dispatch && turn.generation === current.generation);
      this.join(turn, "writer", seal?.head ?? this.base);
      this.verified = undefined;
      this.patchId = undefined;
      this.seals.push(current);
      this.blocked = false;
      const { revision, head, tree, treeDigest, metadataSha256, dispatch } = current;
      this.chain.push({ revision, head, dispatch, reportIds: [] });
      this.grant = { op: "push", branch, old: this.ledger.refs[`refs/heads/${branch}`] ?? null,
        revision: { head, tree, treeDigest, metadataSha256 } };
      this.phase = "push";
      return;
    }
    requireBench(seal);
    const { revision, head, tree, treeDigest, metadataSha256 } = seal;
    const published = { number, branch, head, tree, treeDigest, metadataSha256 };
    if (event === "pullIntent") {
      requireBench(this.phase === "push" && revision === 1 && !this.ledger.pr && same(data, { revision, head, branch }));
      this.grant = { op: "open", branch, head };
      this.phase = "open";
    } else if (event === "revisionVerified") {
      requireBench(this.phase === (revision === 1 ? "open" : "push") && this.ledger.pr?.head === head &&
        this.ledger.pr.state === "open" && same(data, { revision, ...published }));
      this.phase = "ready";
    } else if (event === "reviewAccepted") {
      const { reportId, disposition, changeId, patchId } = data;
      requireBench(this.phase === "ready" && data.head === head && data.revision === revision && data.number === number &&
        typeof changeId === "string" && changeId && (this.changeId ? this.changeId === changeId : !this.changes.has(changeId)) &&
        typeof patchId === "string" && patchId && (!this.patchId || patchId === this.patchId) &&
        digest(data.argsSha256) && digest(data.verdictSha256) &&
        typeof data.callId === "string" && data.callId && Number.isSafeInteger(data.round) &&
        typeof reportId === "number" && Number.isSafeInteger(reportId) && reportId > 0 && !this.reports.has(reportId) &&
        (disposition === "blocked" || disposition === "approved"));
      this.join(data.turn as Payload, "review", head);
      this.patchId = patchId;
      this.changeId = changeId;
      this.changes.add(changeId);
      this.reports.add(reportId);
      this.chain.at(-1)!.reportIds.push(reportId);
      this.blocked ||= disposition === "blocked";
    } else {
      const merge = { ...published, method: "squash", chain: this.chain };
      if (event === "mergeIntent") {
        requireBench(this.phase === "ready" && !this.blocked && this.chain.every(link => link.reportIds.length) && same(data, merge));
        this.grant = { op: "merge", number, base: this.base, head, tree, method: "squash" };
        this.phase = "merge";
      } else {
        const merged = this.ledger.pr?.merged;
        requireBench(this.phase === "merge" && event === "mergeVerified" && merged && same(data, { ...merge, merged, parents: [this.base] }));
        this.phase = "landed";
      }
    }
  }

  consume(operation: PrivateWrite) {
    const { submission, ...request } = operation;
    requireBench(submission === this.number && this.grant);
    const expected = this.grant;
    this.grant = undefined;
    if (operation.op === "push") {
      requireBench(operation.pack instanceof Uint8Array && same(request, { ...expected, pack: operation.pack }));
      const { branch, old, revision } = operation;
      return { branch, old, revision: this.seals.length, head: revision.head };
    }
    requireBench(same(request, expected));
    if (operation.op === "open") return { branch: operation.branch, head: operation.head };
    const { number, head, base, method } = operation;
    return { number, head, base, method };
  }

  landed(change: Change) {
    const seal = this.seals.at(-1);
    const { branch, slug, project, order, endpoint } = this.identity;
    const merged = this.ledger.pr?.merged;
    requireBench(this.phase === "landed" && seal && merged && change.state === "merged" && !change.byHand &&
      change.changeId === this.changeId && change.patchId === this.patchId && change.prNumber === this.number && change.mergedSha === merged &&
      change.headSha === seal.head && change.branch === branch && change.repo === slug && same(change.projectRef, project) &&
      change.workstreamId === order && change.prUrl === `${endpoint}/${slug}/pull/${this.number}`);
    return { merged, seals: this.seals };
  }
}
