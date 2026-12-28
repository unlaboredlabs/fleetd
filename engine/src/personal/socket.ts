// Dedicated WebSocket link for personal computers (`GET /personal/link`), separate from `/node/link`.
//
// Auth uses Ed25519 upgrade proof (optional, to skip the waiting queue) plus a challenge/hello signature bound to a
// random nonce (`!isPcUpgradeProofMessage(nonce)`). Revoked computers and removed owners always get `PC_CLOSE.REVOKED`
// (4002) — including when they were offline when turned off or removed and reconnect later — so the app wipes its key.
import { randomBytes } from "node:crypto";
import { Masker } from "fleetd/box/mask";
import { isoMs } from "fleetd/hub/store/time";
import { closeReason } from "fleetd/shared/node_link";
import { isPersonalComputerId, type PcActiveWork } from "fleetd/shared/personal_computer";
import {
  isPcUpgradeProofMessage,
  PC_CLOSE,
  PC_HEARTBEAT_TIMEOUT_SECS,
  PC_LINK_PATH,
  PC_PROTOCOL,
  type PcClientFrame,
  type PcHubFrame,
  readPcUpgradeProof,
  verifyPcUpgradeProof,
} from "fleetd/shared/personal_computer_link";
import { verifyEd25519 } from "fleetd/shared/upgrade_proof";
import { type AreaSocket, type Asked, type Channel, failure, perInstance, refusal, sendText, type Service } from "../area.ts";
import { PROOF_SKEW_MS, Proofs, type Proven } from "../link/proof.ts";
import { Refused } from "../link/socket.ts";
import { bucket } from "../pair/limiter.ts";
import { reconcileLateStoppedRun } from "./call.ts";
import { type PcReplyFrame, personalLinks } from "./links.ts";
import {
  getPersonalComputer,
  hasSignedInAccount,
  heartbeatLink,
  revokePersonalComputer,
  unlink,
  updateLinkActive,
  welcomeLink,
} from "./store.ts";

const INTERNAL_ERROR = 1011;
const TRY_LATER = 1013;

/** The personal computers' own counts and places, beside the machines'. */
const pcProofs = perInstance((service) => new Proofs(service));

async function checkUpgradeProof(asked: Asked, service: Service): Promise<Proven | undefined> {
  const proof = readPcUpgradeProof(asked.request.headers);
  if (!proof || !isPersonalComputerId(proof.computerId) || proof.pubKey.length !== 44 || proof.sig.length !== 88 || proof.host.length > 253) {
    return undefined;
  }
  const host = asked.request.headers.get("host") ?? "";
  const now = service.clock.now();
  if (proof.path !== PC_LINK_PATH || proof.host.toLowerCase() !== host.toLowerCase() || Math.abs(proof.at - now) > PROOF_SKEW_MS) {
    return undefined;
  }
  const store = pcProofs(service);
  const key = `${asked.team}/${proof.computerId}`;
  if (store.full(key) || !store.check(bucket(asked.remote))) return undefined;
  try {
    const stored = await service.db.transaction(asked.team, async (tx) => {
      const pc = await getPersonalComputer(tx, proof.computerId);
      if (!pc || pc.revokedAt !== undefined || !(await hasSignedInAccount(tx, pc.personId))) return undefined;
      return pc.pubKey;
    });
    if (!stored) return undefined;
    const checked = verifyPcUpgradeProof(proof, { host, path: PC_LINK_PATH, now, skewMs: PROOF_SKEW_MS, pubKey: stored });
    if (!checked.ok) return undefined;
    return store.take(key);
  } catch {
    return undefined;
  }
}

type State = {
  nonce: string;
  phase: "hello" | "linked" | "closed";
  computerId?: string;
  personId?: string;
  linkId?: number;
  lastFrameMs: number;
  helloTimer?: Timer;
  heartbeat?: Timer;
  silence?: Timer;
  detach?: () => void;
  ended?: Promise<void>;
  proven?: Proven;
};

const stateOf = (ws: AreaSocket) => ws.data.state as State;

function unprove(state: State, service: Service): void {
  if (state.proven) pcProofs(service).give(state.proven);
  state.proven = undefined;
}

function write(ws: AreaSocket, frame: PcHubFrame): boolean {
  const state = stateOf(ws);
  if (state.phase === "closed") return false;
  return sendText(ws, JSON.stringify(frame)) >= 0;
}

function close(ws: AreaSocket, service: Service, code: number, reason: string): Promise<void> {
  const state = stateOf(ws);
  if (state.phase === "closed") return state.ended ?? Promise.resolve();
  ws.close(code, closeReason(reason));
  return ended(ws, service);
}

function ended(ws: AreaSocket, service: Service): Promise<void> {
  const state = stateOf(ws);
  if (state.ended) return state.ended;
  state.ended = (async () => {
    const linked = state.phase === "linked";
    unprove(state, service);
    state.phase = "closed";
    clearTimeout(state.helloTimer);
    clearInterval(state.heartbeat);
    clearTimeout(state.silence);
    if (!linked) return;
    state.detach?.();
    const { computerId, lastFrameMs } = state;
    if (!computerId) return;
    try {
      await service.db.transaction(ws.data.team, (tx) =>
        unlink(tx, service.clock, computerId, ws.data.connection, lastFrameMs),
      );
    } catch (error) {
      console.error(`personal link: link end wasn't written: ${failure(error)}`);
    }
  })();
  personalLinks(service).ending(state.ended);
  return state.ended;
}

function touch(ws: AreaSocket, service: Service): void {
  const state = stateOf(ws);
  state.lastFrameMs = service.clock.now();
  clearTimeout(state.silence);
  state.silence = setTimeout(() => {
    void close(ws, service, PC_CLOSE.HEARTBEAT_TIMEOUT, `no frame for ${PC_HEARTBEAT_TIMEOUT_SECS} s`);
  }, personalLinks(service).timings.silenceMs);
}

type HelloFrame = Extract<PcClientFrame, { t: "hello" }>;

function readHello(raw: Record<string, unknown>): HelloFrame | undefined {
  if (
    raw.t !== "hello" ||
    !isPersonalComputerId(raw.computerId) ||
    typeof raw.pubKey !== "string" ||
    raw.pubKey === "" ||
    typeof raw.sig !== "string" ||
    raw.sig === "" ||
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    (raw.platform !== "macos" && raw.platform !== "linux") ||
    typeof raw.protocol !== "number"
  ) {
    return undefined;
  }
  return raw as unknown as HelloFrame;
}

const mask = new Masker();

function readActiveWork(raw: unknown): PcActiveWork | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.runId !== "string" ||
    typeof o.botTitle !== "string" ||
    typeof o.summary !== "string" ||
    typeof o.startedAt !== "string" ||
    (o.count !== undefined && (typeof o.count !== "number" || !Number.isInteger(o.count) || o.count < 0))
  ) {
    return undefined;
  }
  return {
    runId: o.runId,
    botTitle: o.botTitle,
    summary: mask.text(o.summary),
    startedAt: o.startedAt,
    ...(o.count !== undefined ? { count: o.count } : {}),
    // How the bot is using the computer: the app's sign says so when it has the pointer and keys.
    ...(o.inputMode === "command" || o.inputMode === "screen" || o.inputMode === "pointer_keys" ? { inputMode: o.inputMode } : {}),
  };
}

async function handleHello(ws: AreaSocket, service: Service, text: string): Promise<void> {
  const state = stateOf(ws);
  const { team, connection } = ws.data;
  clearTimeout(state.helloTimer);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Refused(PC_CLOSE.BAD_FRAME, "expected a hello frame");
  }
  const said = parsed && typeof parsed === "object" ? readHello(parsed as Record<string, unknown>) : undefined;
  if (!said) throw new Refused(PC_CLOSE.BAD_FRAME, "expected a hello frame");
  if (said.protocol !== PC_PROTOCOL) {
    throw new Refused(PC_CLOSE.PROTOCOL_MISMATCH, `protocol ${said.protocol} does not match ${PC_PROTOCOL}`);
  }
  if (isPcUpgradeProofMessage(state.nonce) || !verifyEd25519(said.pubKey, state.nonce, said.sig)) {
    throw new Refused(PC_CLOSE.UNAUTHORIZED, "signature does not verify against the hello's key");
  }
  const hub = personalLinks(service);
  if (hub.stopping) throw new Refused(PC_CLOSE.RESTART, "workspace restarting");

  let hubId: string;
  let welcomed: Extract<Awaited<ReturnType<typeof welcomeLink>>, { ok: true }>;
  try {
    hubId = `fleetd-${new URL(await service.hubUrl(team)).host}`;
    welcomed = await service.db.transaction(team, async (tx) => {
      const existing = await getPersonalComputer(tx, said.computerId, true);
      if (!existing) throw new Refused(PC_CLOSE.UNAUTHORIZED, "unknown personal computer");
      if (existing.revokedAt !== undefined || !(await hasSignedInAccount(tx, existing.personId))) {
        throw new Refused(PC_CLOSE.REVOKED, "personal computer switch is off or owner has no signed-in account");
      }
      if (existing.pubKey !== said.pubKey) {
        throw new Refused(PC_CLOSE.UNAUTHORIZED, "public key does not match registered personal computer");
      }
      const limited = refusal(service, team, { kind: "request", path: PC_LINK_PATH, socket: true, signed: true });
      if (limited) throw new Refused(TRY_LATER, limited.message);
      const res = await welcomeLink(tx, service.clock, service.instance.id, connection, said.computerId, said.name);
      if (!res.ok) {
        throw new Refused(res.reason === "revoked" ? PC_CLOSE.REVOKED : PC_CLOSE.UNAUTHORIZED, "personal computer unavailable");
      }
      return res;
    });
  } catch (error) {
    if (error instanceof Refused) throw error;
    console.error(`personal link: welcome wasn't written: ${failure(error)}`);
    throw new Refused(
      hub.stopping ? PC_CLOSE.RESTART : INTERNAL_ERROR,
      hub.stopping ? "workspace restarting" : "fleetd could not write the link; dial again",
    );
  }

  if (state.phase === "closed") {
    await service.db.transaction(team, (tx) => unlink(tx, service.clock, said.computerId, connection, service.clock.now()));
    return;
  }

  const { linkId, computer, replaced } = welcomed;
  state.phase = "linked";
  unprove(state, service);
  state.computerId = computer.computerId;
  state.personId = computer.personId;
  state.linkId = linkId;

  write(ws, {
    t: "welcome",
    computerId: computer.computerId,
    name: computer.name,
    hubId,
    protocol: PC_PROTOCOL,
  });

  state.detach = hub.attach({
    team,
    computerId: computer.computerId,
    personId: computer.personId,
    linkId,
    write: (frame) => write(ws, frame),
    close: (code, reason) => close(ws, service, code, reason),
  });
  state.heartbeat = setInterval(() => write(ws, { t: "hb", at: isoMs(service.clock.now()) }), hub.timings.heartbeatMs);
  touch(ws, service);

  if (replaced && replaced.instanceId !== service.instance.id) {
    void service.peer(replaced.address, "/personal/replaced", { team, computerId: computer.computerId, linkId });
  }
}

async function handleLinkedFrame(ws: AreaSocket, service: Service, text: string): Promise<void> {
  const state = stateOf(ws);
  const { team } = ws.data;
  const computerId = state.computerId!;
  const linkId = state.linkId!;
  touch(ws, service);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    await close(ws, service, PC_CLOSE.BAD_FRAME, "invalid JSON frame");
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    await close(ws, service, PC_CLOSE.BAD_FRAME, "invalid frame");
    return;
  }
  const frame = parsed as Record<string, unknown>;
  switch (frame.t) {
    case "hb": {
      const status = await service.db.transaction(team, (tx) => heartbeatLink(tx, service.clock, computerId, linkId));
      if (status === "revoked") {
        await close(ws, service, PC_CLOSE.REVOKED, "personal computer switch is off or owner left the workspace");
      }
      return;
    }
    case "bye": {
      if (frame.revoke === true) {
        await service.db.transaction(team, (tx) => revokePersonalComputer(tx, service.clock, computerId));
      }
      await close(ws, service, 1000, "goodbye");
      return;
    }
    case "pc_status": {
      const active = readActiveWork(frame.active);
      if (active === undefined) {
        await close(ws, service, PC_CLOSE.BAD_FRAME, "invalid pc_status frame");
        return;
      }
      await service.db.transaction(team, (tx) => updateLinkActive(tx, service.clock, computerId, linkId, active));
      return;
    }
    case "pc_run_result":
    case "pc_read_file_result":
    case "pc_write_file_result":
    case "pc_fetch_file_result":
    case "pc_stop_result":
    case "pc_screenshot_result":
    case "pc_screen_tree_result":
    case "pc_screen_act_result":
    case "pc_screen_input_result": {
      if (typeof frame.id !== "string" || !frame.id) {
        await close(ws, service, PC_CLOSE.BAD_FRAME, "reply frame missing id");
        return;
      }
      const matched = personalLinks(service).onClientReply(team, computerId, linkId, frame as unknown as PcReplyFrame);
      if (!matched && frame.t === "pc_run_result" && frame.stoppedByPerson === true && typeof frame.runId === "string" && frame.runId) {
        await reconcileLateStoppedRun(service, team, computerId, frame.runId);
      }
      return;
    }
    default: {
      await close(ws, service, PC_CLOSE.BAD_FRAME, "unexpected frame type");
    }
  }
}

export const socket: Channel = {
  drainCode: PC_CLOSE.RESTART,
  goneCode: PC_CLOSE.REVOKED,
  counts: (ws) => stateOf(ws)?.phase === "linked",
  signed: (state) => Boolean((state as { proven?: Proven } | undefined)?.proven),

  async upgrade(asked, service) {
    const proven = await checkUpgradeProof(asked, service);
    return { proven };
  },

  open(ws, service) {
    const initial = ws.data.state as { proven?: Proven } | undefined;
    const proven = initial?.proven;
    if (proven) proven.opened = true;
    const nonce = randomBytes(32).toString("base64url");
    const state: State = {
      nonce,
      phase: "hello",
      lastFrameMs: service.clock.now(),
      ...(proven ? { proven } : {}),
    };
    ws.data.state = state;
    write(ws, { t: "challenge", nonce });
    state.helloTimer = setTimeout(() => {
      void close(ws, service, PC_CLOSE.BAD_FRAME, "timed out waiting for hello");
    }, personalLinks(service).timings.helloMs);
  },

  async message(ws, raw, service) {
    const state = stateOf(ws);
    if (state.phase === "closed") return;
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    if (state.phase === "hello") {
      try {
        await handleHello(ws, service, text);
      } catch (error) {
        if (error instanceof Refused) {
          await close(ws, service, error.code, error.reason);
        } else {
          console.error(`personal link: handshake failed: ${failure(error)}`);
          await close(ws, service, INTERNAL_ERROR, "internal error");
        }
      }
      return;
    }
    await handleLinkedFrame(ws, service, text);
  },

  close(ws, _code, _reason, service) {
    void ended(ws, service);
  },
};
