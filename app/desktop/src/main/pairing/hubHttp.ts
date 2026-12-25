// The plain-HTTP requests the app makes outside the /app socket: GET /healthz to find a hub and POST /pair to
// trade a code for a key. Both run in main; the renderer has no network.
import { z } from "zod";
import { LOCAL_HUB, type PairFailure, type PairLook, type Probe } from "../../shared/pairing";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const PAIR_TIMEOUT_MS = 15_000;

const Paired = z.object({ key: z.string().min(1), hubUrl: z.string(), hubName: z.string() });
export type Paired = z.infer<typeof Paired>;

const Looked = z.union([
  z.object({
    kind: z.literal("invite"),
    state: z.enum(["open", "used", "expired", "revoked"]),
    person: z.string().min(1),
    role: z.string().min(1),
    own: z.boolean().default(false),
    invitedBy: z.string().min(1).optional(),
    workspace: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("code") }),
]);

const HubFailure = z.object({ code: z.string(), message: z.string().min(1), fix: z.string().optional() });

const Healthz = z.object({ ok: z.literal(true), version: z.string(), protocol: z.int() });

const CHECK_ADDRESS = `Check the address is your fleetd workspace's, e.g. ${LOCAL_HUB}.`;

/** Network-level failures in words, with what to check. */
const unreachable = (origin: string, error: unknown): PairFailure => {
  const timedOut = error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
  return {
    code: "",
    message: timedOut ? `${origin} didn't answer within ${PAIR_TIMEOUT_MS / 1000} s.` : `Can't reach ${origin}.`,
    fix: "Check the workspace is running (`fleetd doctor` on the workspace) and that this address is reachable from this computer.",
  };
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

/** Whether a fleetd hub answers at `origin`, and which version and protocol it runs. Never throws. */
export const probe = async (fetch: Fetch, origin: string, timeoutMs: number): Promise<Probe> => {
  try {
    const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    const health = Healthz.safeParse(await readJson(response));
    if (response.ok && health.success) {
      return { answers: true, hub: origin, version: health.data.version, protocol: health.data.protocol };
    }
  } catch {
    // Nothing there, or not a hub: both read as "no hub answers".
  }
  return { answers: false, hub: origin };
};

/** `POST <origin>/pair`. No auth header: the code is the credential. */
export const redeem = async (
  fetch: Fetch,
  origin: string,
  code: string,
  deviceName: string,
): Promise<{ ok: true; paired: Paired } | { ok: false; failure: PairFailure }> => {
  let response: Response;
  try {
    response = await fetch(`${origin}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName }),
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
      redirect: "error",
    });
  } catch (error) {
    return { ok: false, failure: unreachable(origin, error) };
  }
  const body = await readJson(response);
  if (response.ok) {
    const paired = Paired.safeParse(body);
    return paired.success
      ? { ok: true, paired: paired.data }
      : { ok: false, failure: { code: "", message: `${origin} answered, but not like a fleetd workspace.`, fix: CHECK_ADDRESS } };
  }
  const failure = HubFailure.safeParse(body);
  if (failure.success) {
    const { code: hubCode, message, fix } = failure.data;
    return { ok: false, failure: fix === undefined ? { code: hubCode, message } : { code: hubCode, message, fix } };
  }
  return {
    ok: false,
    failure:
      response.status === 404
        ? {
            code: "",
            message: `${origin} doesn't take pairing codes.`,
            fix: "If this is your workspace, update it (`fleetd update` on the workspace), or use a key instead.",
          }
        : { code: "", message: `${origin} answered HTTP ${response.status} to pairing.`, fix: CHECK_ADDRESS },
  };
};

/** `POST <origin>/pair/look`: what the code of an opened link leads to. It burns nothing. */
export const look = async (fetch: Fetch, origin: string, code: string): Promise<PairLook> => {
  let response: Response;
  try {
    response = await fetch(`${origin}/pair/look`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    const fix = `It should answer at ${new URL(origin).host}. Check this computer is on the same network as it, or ask whoever sent the link.`;
    return { kind: "failed", reached: false, failure: { code: "", message: "Can't reach this workspace", fix } };
  }
  const body = await readJson(response);
  if (response.ok) {
    const looked = Looked.safeParse(body);
    if (!looked.success || looked.data.kind === "code") return { kind: "code" };
    const { kind: _kind, ...invite } = looked.data;
    return { kind: "invite", invite };
  }
  // A workspace from before /pair/look, or anything else that isn't its word on the code: the form still pairs.
  const said = HubFailure.safeParse(body);
  if (!said.success || !said.data.code.startsWith("pair_")) return { kind: "code" };
  const { code: hubCode, message, fix } = said.data;
  return { kind: "failed", reached: true, failure: { code: hubCode, message, ...(fix === undefined ? {} : { fix }) } };
};
