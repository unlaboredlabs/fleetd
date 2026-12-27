// POST /pair (the hub's pair/http.ts): a device trades a pairing code for a human key. No bearer: the code is the
// credential, so wrong codes are counted per remote address and per team (src/pair/limiter.ts). A short code from an
// address that has been guessing is refused unread; an invite's long code is always checked, and a right one pairs.
// The team is the one in the address, as for every request; a code is looked up inside that team, where another
// team's codes don't exist.
//
// The check, the burn, the key and its events are one transaction: a wrong code's failure commits with the answer,
// and a code is never burned without its key.
import { isoMs } from "fleetd/hub/store/time";
import { append, type Db, type Tx } from "../area.ts";
import { createKey } from "../keys/index.ts";
import { eventLine } from "../audit/events.ts";
import { announce, change } from "../people/events.ts";
import { body } from "../web/request.ts";
import { isLong, look, normalize, RedeemError, redeem } from "./codes.ts";
import { blocked, failed, teamFailed } from "./limiter.ts";

const MAX_DEVICE_NAME = 64;
/** The most of a request's body read, as sign-in's (src/login/http.ts). */
const MAX_BODY = 4 * 1024;
const NEW_CODE_FIX = "Ask whoever invited you for a new invite, or pair again from Settings › Account in the app.";
const ALREADY_JOINED_FIX = "Sign in with your own account, pair from a device you already use, or be invited by email.";

export type PairErrorCode = "pair_code_invalid" | "pair_code_expired" | "pair_rate_limited" | "invalid" | "forbidden";

export const pairError = (status: number, code: PairErrorCode, message: string, fix: string) => Response.json({ code, message, fix }, { status });

function deviceName(sent: string | undefined, minted: string | undefined): string {
  const trimmed = sent?.trim();
  const name = trimmed !== undefined && trimmed !== "" ? trimmed : (minted ?? "device");
  return [...name.replace(/\p{Cc}/gu, "")].slice(0, MAX_DEVICE_NAME).join("");
}

/** The body as `{ code }` with, when sent, the one other text it may hold (`also`), or why it isn't (serde's wording, as the hub answers). */
export function pairBody<Also extends string>(text: string, also: Also): ({ code: string } & { [key in Also]?: string }) | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return text.trim() === "" ? "EOF while parsing a value at line 1 column 0" : String((error as Error).message);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return `invalid type: ${value === null ? "null" : Array.isArray(value) ? "sequence" : typeof value}, expected a struct`;
  }
  const obj = value as Record<string, unknown>;
  if (obj.code === undefined) return "missing field `code`";
  if (typeof obj.code !== "string") return `invalid type: ${obj.code === null ? "null" : typeof obj.code}, expected a string`;
  const other = obj[also];
  if (other !== undefined && other !== null && typeof other !== "string") return `invalid type: ${typeof other}, expected a string`;
  return { code: obj.code, ...(typeof other === "string" ? { [also]: other } : {}) } as { code: string } & { [key in Also]?: string };
}

/** What a device sent (`pairBody`), or why it isn't that. */
async function sentIn(request: Request): Promise<ReturnType<typeof pairBody<"deviceName">>> {
  const raw = await body(request, MAX_BODY);
  return raw === undefined ? `the body is over ${MAX_BODY} bytes` : pairBody(new TextDecoder().decode(raw), "deviceName");
}

export type PairContext = {
  team: string;
  /** The team's address and name, as the app keeps them: `https://<team>.<base>`, `<team>`. */
  hubUrl: string;
  hubName: string;
  /** Who sent it, for the limiter. */
  address: string | undefined;
  now: number;
};

const addressLimited = () => pairError(429, "pair_rate_limited", "too many wrong pairing codes from this address", "Wait a minute, then try again.");

/** A wrong code counted, for its address and the team: `refused`, or that there were too many. */
async function wrong(tx: Tx, code: string, address: string | undefined, now: number, fromBlocked: boolean, refused: Response): Promise<Response> {
  // What can't be a code guesses nothing, and counts nowhere.
  if (normalize(code) === undefined) return refused;
  await failed(tx, address, now);
  if (await teamFailed(tx, now)) {
    return pairError(429, "pair_rate_limited", "too many wrong pairing codes reached this workspace in the last hour", "Wait a while, then try again: a right code still pairs.");
  }
  return fromBlocked ? addressLimited() : refused;
}

/**
 * `POST /pair/look` (the hub's `pairLook`): what an invite's code invites to, for the app to show before Join. It burns
 * nothing; a wrong code counts as one at POST /pair does.
 */
export async function pairLook(db: Db, request: Request, at: Pick<PairContext, "team" | "hubName" | "address" | "now">): Promise<Response> {
  const sent = await sentIn(request);
  const { now, address } = at;
  return await db.transaction(at.team, async (tx) => {
    const fromBlocked = await blocked(tx, address, now);
    if (fromBlocked && (typeof sent === "string" || !isLong(sent.code))) return addressLimited();
    if (typeof sent === "string") return pairError(400, "invalid", `expected {"code": "XXXX-XXXX"}: ${sent}`, "Send the invite's code as JSON.");
    const found = await look(tx, sent.code, now);
    if (found === undefined) {
      const refused = pairError(401, "pair_code_invalid", "This link no longer works.", "It was used or has expired. Ask whoever sent it for a new one.");
      return await wrong(tx, sent.code, address, now, fromBlocked, refused);
    }
    return Response.json(found === "code" ? { kind: "code" } : { kind: "invite", ...found, workspace: at.hubName });
  });
}

export async function pair(db: Db, request: Request, at: PairContext): Promise<Response> {
  const { now, address } = at;
  const sent = await sentIn(request);
  const long = typeof sent !== "string" && isLong(sent.code);
  return await db.transaction(at.team, async (tx) => {
    const fromBlocked = await blocked(tx, address, now);
    if (fromBlocked && !long) return addressLimited();
    if (typeof sent === "string") {
      return pairError(400, "invalid", `expected {"code": "XXXX-XXXX", "deviceName": "…"}: ${sent}`, "Send the pairing code from `fleetd pair` as JSON.");
    }
    let redeemed: Awaited<ReturnType<typeof redeem>>;
    try {
      redeemed = await redeem(tx, sent.code, now);
    } catch (error) {
      if (!(error instanceof RedeemError)) throw error;
      if (error.kind === "already_joined") {
        return pairError(403, "forbidden", error.message, ALREADY_JOINED_FIX);
      }
      const refused = pairError(401, error.kind === "expired" ? "pair_code_expired" : "pair_code_invalid", error.message, NEW_CODE_FIX);
      return await wrong(tx, sent.code, address, now, fromBlocked, refused);
    }
    const name = deviceName(sent.deviceName, redeemed.name);
    const { key, info } = await createKey(tx, now, { name, grants: [{ role: redeemed.role, machines: "*" }], kind: "human", ...(redeemed.personId === undefined ? {} : { person: redeemed.personId }) });
    if (redeemed.inviteId !== undefined && info.person !== undefined) {
      await announce(tx, now, { ...change("joined", info.person, undefined), inviteId: redeemed.inviteId, keyId: info.keyId }, `${info.person.name} joined the workspace on ${name}`);
    }
    const paired = {
      at: isoMs(now),
      type: "key.paired",
      summary: `${name} paired with the workspace`,
      data: { keyId: info.keyId, deviceName: name, personId: info.person?.personId ?? null, inviteId: redeemed.inviteId ?? null },
    };
    await append(tx, { now: () => now }, paired);
    await eventLine(tx, { now: () => now }, paired);
    return Response.json({ key, hubUrl: at.hubUrl, hubName: at.hubName });
  });
}
