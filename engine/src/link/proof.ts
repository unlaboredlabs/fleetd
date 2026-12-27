// A machine's proof in its upgrade (fleetd/shared/upgrade_proof): an enrolled node signs the host and path
// it dials and the time with its link key, in the upgrade's headers. A proof that holds lets the socket skip the
// instance's waiting places (src/waiting.ts), so no flood of sockets with no key can keep a team's machines out. The
// challenge and the hello stay as they are: a proof only says where the socket waits, never what it may do.
//
// Nothing here ever refuses an upgrade. A proof that is missing, malformed, stale, for another host, of a machine
// the team doesn't have (removed, or another team's), or past a cap below, is no proof: the socket waits as any other
// does, so a machine with a wrong clock, or a first join with its code, still gets in.
//
// What it costs is bounded before any read: the headers' shape, the host, path and time are checked first; then
// MAX_CHECKS_PER_ADDRESS a minute per address (an IPv6 /64) on this instance; then one read of the team's node key
// by its primary key, with no lock. A proof holds for PROOF_SKEW_MS and names no socket: however often it is sent, it
// holds at most MAX_PROVEN_PER_MACHINE sockets per machine on an instance outside the waiting places until they are
// welcomed or closed, and every one of them must still sign the instance's nonce to link. Never log a proof's headers.
import { readUpgradeProof, type UpgradeProof, verifyUpgradeProof } from "fleetd/shared/upgrade_proof";
import { type Asked, failure, perInstance, type Service } from "../area.ts";
import { bucket } from "../pair/limiter.ts";
import { nodeKey } from "./enrol.ts";

export const LINK_PATH = "/node/link";
/** How far a proof's time may be from the service's clock, either way. */
export const PROOF_SKEW_MS = 60_000;
/** Proofs looked up from one address on one instance in a minute; past it, a proof is no proof until the next. */
export const MAX_CHECKS_PER_ADDRESS = 30;
/** Addresses whose checks one instance counts in a minute; past it, no more proofs are looked up that minute. */
const MAX_ADDRESSES = 4096;
/** Proven sockets of one machine on one instance not yet welcomed: one dialling and one redialling. */
export const MAX_PROVEN_PER_MACHINE = 2;
/** A proven place whose socket never opened (its upgrade failed) is given back after this. */
const UNOPENED_MS = 5_000;

/** A proven socket's place: given back once it is welcomed or closed, or when it never opened. */
export type Proven = { readonly key: string; readonly at: number; opened: boolean };

/** An instance's checks and proven places of the machines, or of the personal computers (../personal/socket.ts). */
export class Proofs {
  private minute = -1;
  private readonly checks = new Map<string, number>();
  private readonly proven = new Map<string, Set<Proven>>();

  constructor(private readonly service: Service) {}

  /** One more lookup from `address` this minute, or false past the caps. */
  check(address: string): boolean {
    const minute = Math.floor(this.service.clock.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.checks.clear();
    }
    const n = this.checks.get(address) ?? 0;
    if (n >= MAX_CHECKS_PER_ADDRESS || (n === 0 && this.checks.size >= MAX_ADDRESSES)) return false;
    this.checks.set(address, n + 1);
    return true;
  }

  /** The machine's places in use: open sockets, and ones still opening. */
  private held(key: string): Set<Proven> {
    const now = this.service.clock.now();
    const places = this.proven.get(key) ?? new Set<Proven>();
    for (const place of places) if (!place.opened && now - place.at > UNOPENED_MS) places.delete(place);
    return places;
  }

  full(key: string): boolean {
    return this.held(key).size >= MAX_PROVEN_PER_MACHINE;
  }

  take(key: string): Proven | undefined {
    const places = this.held(key);
    if (places.size >= MAX_PROVEN_PER_MACHINE) return undefined;
    const place: Proven = { key, at: this.service.clock.now(), opened: false };
    this.proven.set(key, places.add(place));
    return place;
  }

  give(place: Proven): void {
    const places = this.proven.get(place.key);
    places?.delete(place);
    if (places?.size === 0) this.proven.delete(place.key);
  }
}

const proofs = perInstance((service) => new Proofs(service));

/** A proof's parts as a node writes them: anything else is no proof, before it costs a read. */
function wellFormed(proof: UpgradeProof): boolean {
  return /^[a-z0-9-]{1,32}$/.test(proof.machineId) && proof.pubKey.length === 44 && proof.sig.length === 88 && proof.host.length <= 253;
}

/**
 * The upgrade's proof, checked: the socket's place outside the waiting ones, or undefined for no proof (it waits).
 * Never throws.
 */
export async function proven(asked: Asked, service: Service): Promise<Proven | undefined> {
  const proof = readUpgradeProof(asked.request.headers);
  if (!proof || !wellFormed(proof)) return undefined;
  const host = asked.request.headers.get("host") ?? "";
  const now = service.clock.now();
  if (proof.path !== LINK_PATH || proof.host.toLowerCase() !== host.toLowerCase() || Math.abs(proof.at - now) > PROOF_SKEW_MS) return undefined;
  const state = proofs(service);
  const key = `${asked.team}/${proof.machineId}`;
  if (state.full(key) || !state.check(bucket(asked.remote, 64))) return undefined;
  let enrolled: string | undefined;
  try {
    enrolled = (await service.db.transaction(asked.team, (tx) => nodeKey(tx, proof.machineId)))?.pubKey;
  } catch (error) {
    console.error(`node link: an upgrade's proof wasn't checked: ${failure(error)}`);
    return undefined;
  }
  if (enrolled === undefined) return undefined;
  const checked = verifyUpgradeProof(proof, { machineId: proof.machineId, pubKey: enrolled, host, path: LINK_PATH, now: service.clock.now(), skewMs: PROOF_SKEW_MS });
  return checked.ok ? state.take(key) : undefined;
}

/** The socket opened: its place is held until `release`. */
export function opened(place: Proven): void {
  place.opened = true;
}

export function release(service: Service, place: Proven): void {
  proofs(service).give(place);
}
