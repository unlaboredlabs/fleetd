// Pairing with a hub: the pure rules shared by main (which talks to the hub) and the renderer (which shows it).
// The contract is `POST <hub>/pair {code, deviceName}` → `{key, hubUrl, hubName}` or the hub's `{code, message, fix}`.
import { PROTOCOL_VERSION } from "./contracts";
import type { HubId, PairTarget } from "./hubs";

/** Where `fleetd init` puts the hub unless told otherwise. */
export const LOCAL_HUB = "http://127.0.0.1:4790";

/** What went wrong and how to fix it, worded by the hub when it answered and by the app when it didn't. */
export interface PairFailure {
  /** The hub's code (`pair_code_invalid`, `pair_code_expired`, `pair_rate_limited`) or "" for the app's own. */
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
}

export type PairOutcome =
  /** `hub`: the workspace it paired, as this app lists it. */
  | { readonly ok: true; readonly hubName: string; readonly hub?: HubId | undefined }
  | { readonly ok: false; readonly failure: PairFailure };

/** An invite as its workspace tells it before anyone joins (`POST <hub>/pair/look`, which burns nothing). */
export interface InviteLook {
  readonly state: "open" | "used" | "expired" | "revoked";
  /** Whom it is for. */
  readonly person: string;
  readonly role: string;
  /** One more device of the person who made it. */
  readonly own: boolean;
  /** Absent for one made on the workspace's machine. */
  readonly invitedBy?: string | undefined;
  /** What the inviter's app calls the workspace; absent when it had no name for it. */
  readonly workspace?: string | undefined;
}

const asRole = (role: string): string => `as ${role === "admin" || role === "owner" ? "an" : "a"} ${role}`;

/** "Ada invited you to Lantern Workshop as a member", or why the invite no longer lets anyone in. */
export const inviteTitle = (i: InviteLook): string => {
  if (i.state === "used") return "This invite was already used";
  if (i.state === "expired") return "This invite has expired";
  if (i.state === "revoked") return "This invite was taken back";
  if (i.own) return `Add this device to ${i.workspace ?? "your workspace"}`;
  return i.invitedBy === undefined
    ? `You're invited to ${i.workspace ?? "a workspace"} ${asRole(i.role)}`
    : `${i.invitedBy} invited you to ${i.workspace ?? "their workspace"} ${asRole(i.role)}`;
};

/** The one line under it. */
export const inviteLine = (i: InviteLook): string => {
  if (i.state !== "open") return i.own ? "Make a new one in Settings › People." : `Ask ${i.invitedBy ?? "whoever sent it"} for a new one.`;
  return i.own ? `It joins as you, ${i.person}.` : `You join as ${i.person}. Join only if you know who sent it.`;
};

/**
 * What an invite calls the workspace, from the inviter's own name for it; undefined for one that names nothing to
 * someone else: the app's stand-in, or an address.
 */
export const inviteWorkspace = (label: string): string | undefined =>
  /^(?:workspace|localhost|\[.*|\d+\.\d+\.\d+\.\d+)$/iu.test(label.trim()) ? undefined : label.trim() || undefined;

/** What an opened link leads to. */
export type PairLook =
  | { readonly kind: "invite"; readonly invite: InviteLook; /** This app is in that workspace already. */ readonly here?: { readonly id: HubId; readonly label: string } | undefined }
  /** A code from `fleetd pair`, or a workspace too old to say: the connect form. */
  | { readonly kind: "code" }
  /** `reached`: the workspace answered, and doesn't know the code. */
  | { readonly kind: "failed"; readonly reached: boolean; readonly failure: PairFailure };

/** A hub's `/healthz`, as found. */
export type Probe =
  | { readonly answers: true; readonly hub: string; readonly version: string; readonly protocol: number }
  | { readonly answers: false; readonly hub: string };

/** The `app-pair.json` that `fleetd init` / `fleetd pair` leave on the hub machine, as main reads it. */
export interface AppPair {
  readonly hub: string;
  readonly code: string;
  readonly expired: boolean;
}

/**
 * What the connect screen starts from. The file's code stays in main: the screen learns only which hub it names
 * and whether it is still fresh, and asks main to pair from it (`pair:auto`).
 */
export interface PairStart {
  readonly appPair: { readonly hub: string; readonly expired: boolean } | null;
  /** app-pair.json was there but not trusted (wrong owner or mode, a symlink, a public hub…), and why. */
  readonly problem: PairFailure | null;
  readonly probe: Probe;
}

/**
 * A fleetd command opened in the system terminal: `fleetd init` ("Set up fleetd on this Mac") or `fleetd update`
 * (the hub on this computer). `terminal` says which, for the line after; or why it couldn't be, with the command to
 * run instead.
 */
export type SetupOutcome =
  | { readonly ok: true; readonly terminal: string }
  | { readonly ok: false; readonly message: string; readonly command: string };

/** Where this app keeps its hub key, so the screens never claim more than is true. */
export type KeyStore =
  | { readonly kind: "os"; readonly where: string }
  /** A 0600 file: `why` the OS store isn't used, and `fix`, how to get the key into it. */
  | { readonly kind: "file"; readonly path: string; readonly why: string; readonly fix: string }
  /** FLEETD_HUB_URL and FLEETD_AGENT_KEY: used for this run, saved nowhere. */
  | { readonly kind: "env" };

/** One line for the connect form and Settings. */
export const keyStoreLine = (store: KeyStore): string =>
  store.kind === "os"
    ? `The key is kept encrypted in ${store.where}.`
    : store.kind === "env"
      ? "The key comes from FLEETD_AGENT_KEY for this run and is saved nowhere."
      : `The key is kept in a file only you can read (${store.path}), not encrypted. ${store.why} ${store.fix}`;

/** A whole `fleetd://pair?hub=…&code=…` link as pasted; null when it isn't one, or is damaged. */
export const readPairLink = (text: string): { readonly hub: string; readonly code: string } | null => {
  const query = /^fleetd:\/\/pair\/?\?([^#\s]*)/iu.exec(text.trim())?.[1];
  if (query === undefined) return null;
  const params = new URLSearchParams(query);
  const origin = hubOrigin(params.get("hub") ?? "");
  const code = normalizeCode(params.get("code") ?? "");
  return origin.ok && code !== null ? { hub: origin.origin, code } : null;
};

/** What the renderer sends to redeem a code; shared/ipc.ts validates it in main. */
export interface PairRequest {
  readonly hub: string;
  readonly code: string;
  /** Which of the app's hubs takes the key; absent: the first, as with one hub. */
  readonly target?: PairTarget | undefined;
}

/**
 * Crockford base32 without I L O U, as `fleetd pair` mints them: 8 characters, or up to 32 in whole groups of four for
 * the long invite codes fleetd cloud sends by link or email.
 */
const CODE_CHARS = /^(?:[0-9A-HJKMNP-TV-Z]{4}){2,8}$/u;

/** What both apps say when a code can't be one, whatever its length. */
export const CODE_SHAPE = "A pairing code is letters and digits in two or more groups of four, like ABCD-2345.";

/**
 * A code as typed → `XXXX-XXXX` (`XXXX-XXXX-XXXX-XXXX` and so on for a long one), or null if it can't be one. Any
 * case, spaces and hyphens anywhere, and the look-alikes Crockford reads as digits (I and L as 1, O as 0), as the
 * hub's own `pair::normalize` accepts.
 */
export const normalizeCode = (input: string): string | null => {
  const raw = input
    .replace(/[\s-]/gu, "")
    .toUpperCase()
    .replace(/[IL]/gu, "1")
    .replace(/O/gu, "0");
  return CODE_CHARS.test(raw) ? (raw.match(/.{4}/gu) ?? []).join("-") : null;
};

/**
 * The hub's HTTP origin from what someone typed: `hub:4790`, `http://…`, or the `ws(s)://…/app` URL a key was
 * saved with. Paths are dropped: /pair and /healthz sit at the root.
 */
export const hubOrigin = (input: string): { ok: true; origin: string } | { ok: false; failure: PairFailure } => {
  const fail = (message: string) =>
    ({ ok: false, failure: { code: "", message, fix: `Use the workspace's address, e.g. ${LOCAL_HUB}.` } }) as const;
  const trimmed = input.trim();
  if (trimmed === "") return fail("Enter your workspace's address.");
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(trimmed)?.[1]?.toLowerCase();
  const web = scheme === undefined ? "http" : { http: "http", ws: "http", https: "https", wss: "https" }[scheme];
  if (web === undefined) return fail("Use an http:// or https:// address.");
  let url: URL;
  try {
    url = new URL(scheme === undefined ? `http://${trimmed}` : `${web}${trimmed.slice(scheme.length)}`);
  } catch {
    return fail(`"${trimmed}" isn't an address.`);
  }
  if (url.hostname === "") return fail("The address needs a host.");
  return { ok: true, origin: url.origin };
};

/** Reads app-pair.json's text; null unless it names a hub and a code. `nowMs` decides `expired`. */
export const readAppPair = (text: string, nowMs: number): AppPair | null => {
  const json = safeJson(text);
  if (typeof json !== "object" || json === null) return null;
  const { hub, code, expiresAt } = json as Record<string, unknown>;
  if (typeof hub !== "string" || hub === "" || typeof code !== "string" || code === "" || typeof expiresAt !== "string") return null;
  const at = Date.parse(expiresAt);
  return { hub, code, expired: Number.isNaN(at) || at <= nowMs };
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

export type ProtocolFit = "ok" | "hub-older" | "app-older";

/** A hub on another protocol can't serve this app: one of them needs an update. */
export const protocolFit = (hubProtocol: number): ProtocolFit =>
  hubProtocol === PROTOCOL_VERSION ? "ok" : hubProtocol < PROTOCOL_VERSION ? "hub-older" : "app-older";

/** An Edge build: `-edge.<stamp>`, or `-nightly.<stamp>`, Edge's name until D203. */
export const isEdge = (version: string): boolean => /-(?:edge|nightly)\./u.test(version);

/**
 * Orders versions as semver does: dotted numbers (`0.10.0` after `0.9.3`), a pre-release before its release, and
 * pre-releases by their dot-separated parts, numbers numerically, so a later Edge build (`-edge.202610221030`) is
 * newer. A nightly build is an Edge build from before the rename, ordered with them by its stamp alone. Build metadata
 * (`+abc1234`) doesn't count. Null when either isn't a version, so nothing is flagged on a guess.
 */
export const compareVersions = (a: string, b: string): number | null => {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]*)?$/u.exec(v.trim());
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return null;
  for (const i of [1, 2, 3]) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  const series = (pre: string | undefined) => pre?.replace(/^nightly(?=\.|$)/u, "edge");
  const [px, py] = [series(x[4]), series(y[4])];
  if (px === py) return 0;
  if (px === undefined) return 1;
  if (py === undefined) return -1;
  const xs = px.split(".");
  const ys = py.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const [p, q] = [xs[i], ys[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const [np, nq] = [/^\d+$/u.test(p), /^\d+$/u.test(q)];
    const d = np && nq ? Math.sign(Number(p) - Number(q)) : np ? -1 : nq ? 1 : p < q ? -1 : p > q ? 1 : 0;
    if (d !== 0) return d;
  }
  return 0;
};

const older = (nodeVersion: string, hubVersion: string) =>
  compareVersions(nodeVersion, "0.0.0") !== 0 && compareVersions(nodeVersion, hubVersion) === -1;

type Linked = { readonly name: string; readonly nodeVersion: string; readonly status: string; readonly linkedSince?: string | undefined };

/**
 * How long after its link comes up a machine's node may still run an older build than the hub: the hub updates
 * itself first, then its nodes, and each waits up to its drain for what its restart would cut off (2 minutes by
 * default; 10 minutes is the most this counts on), then relinks on the new build. Automatic updates also bring a
 * machine an update left behind.
 */
export const NODE_CATCH_UP_MS = 12 * 60_000;

/**
 * Machines whose node still runs an older fleetd than the hub `NODE_CATCH_UP_MS` after their link came up, by name,
 * for `fleetd update` on each: one whose update is on its way isn't stuck, and an offline one is updated as it links
 * again. A node reporting 0.0.0 hasn't said its version.
 */
export const olderNodes = (machines: ReadonlyArray<Linked>, hubVersion: string, nowMs: number): ReadonlyArray<string> =>
  machines
    .filter((m) => m.status !== "offline" && m.linkedSince !== undefined && nowMs - Date.parse(m.linkedSince) >= NODE_CATCH_UP_MS)
    .filter((m) => older(m.nodeVersion, hubVersion))
    .map((m) => m.name);

/** "Everyone in Lantern Workshop", for a workspace of more than one person. */
export const everyoneIn = (label: string, people: number | undefined): string | undefined =>
  people === undefined || people < 2 ? undefined : `Everyone in ${inviteWorkspace(label) ?? "this workspace"}`;
