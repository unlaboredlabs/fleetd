// A pairing QR code's link (D232): `fleetd://pair?hub=<url-encoded hub URL>&code=<one-time code>`, which the desktop
// app and `fleetd pair` show. The app's scanner reads it, and so does iOS's Camera, which opens the app with it. Parsed
// by hand: React Native's URL has no searchParams. It imports the desktop's pairing module itself, not the ../desktop
// barrel, so it loads outside the phone too (the package's `fleetd/apps/pair_link`), with no React.
import { CLOUD_TEAM_LINK, inDomain } from "../../../desktop/src/shared/accounts";
import { CODE_SHAPE, hubOrigin, normalizeCode, type PairFailure } from "../../../desktop/src/shared/pairing";

export type PairLink = { readonly ok: true; readonly hub: string; readonly code: string } | { readonly ok: false; readonly failure: PairFailure };

/** fleetd cloud's one way in, said wherever the phone asks for a self-hosted workspace's code. */
export const CLOUD_CODE = "On fleetd cloud, choose Open on your phone in the web app's menu, and scan that instead.";

/** Open on your phone's code met by an app built without fleetd cloud's values (your own build): why it can't use it, and what can. */
export const noCloud = (ios: boolean): { readonly title: string; readonly message: string } => ({
  title: "This app can't open fleetd cloud",
  message: `It was built without fleetd cloud, so it pairs only with a workspace you run yourself.${ios ? " For fleetd cloud, get fleetd from the App Store." : ""}`,
});

const SCAN_AGAIN = `Show a new pairing code from your workspace (\`fleetd pair\`, or the desktop app) and scan it again, or enter the code by hand. ${CLOUD_CODE}`;

const bad = (message: string): PairLink => ({ ok: false, failure: { code: "", message, fix: SCAN_AGAIN } });

/** Whether the text is a fleetd pairing link at all, valid or not. */
export const isPairLink = (text: string): boolean => /^fleetd:\/\/pair(?:[/?#]|$)/iu.test(text.trim());

/** The link's hub (its origin) and code, or what's wrong with it; null when it isn't a fleetd pairing link. */
export const parsePairLink = (text: string): PairLink | null => {
  if (!isPairLink(text)) return null;
  const query = text.trim().split("#")[0]?.split("?").slice(1).join("?") ?? "";
  const params = new Map<string, string>();
  for (const part of query.split("&")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    try {
      params.set(decodeURIComponent(part.slice(0, at)), decodeURIComponent(part.slice(at + 1).replace(/\+/gu, " ")));
    } catch {
      return bad("This pairing QR code is damaged.");
    }
  }
  const hub = params.get("hub")?.trim() ?? "";
  const code = params.get("code")?.trim() ?? "";
  if (hub === "" || code === "") return bad("This pairing QR code has no workspace address or no code.");
  const origin = hubOrigin(hub);
  if (!origin.ok) return { ok: false, failure: origin.failure };
  const normal = normalizeCode(code);
  if (normal === null) return bad("This pairing QR code's code isn't a pairing code.");
  return { ok: true, hub: origin.origin, code: normal };
};

/** What the clipboard holds for pairing: a whole pairing link, or a code, alone or in the line it's printed in. */
export type Pasted = { readonly ok: true; readonly hub?: string; readonly code: string } | { readonly ok: false; readonly note: string };

/**
 * The clipboard's pairing link or code. The code is the first run of letters and digits joined by dashes whose length
 * could be a code's (8 to 32 in groups of four), taken whole: one that isn't a code is refused, never cut down to a
 * shorter code the hub would refuse.
 */
export const pastedPair = (text: string): Pasted => {
  const link = parsePairLink(text);
  if (link?.ok === true) return { ok: true, hub: link.hub, code: link.code };
  const run = (text.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/gu) ?? []).find((r) => {
    const length = r.replace(/-/gu, "").length;
    return length >= 8 && length <= 32 && length % 4 === 0;
  });
  if (run === undefined) return { ok: false, note: "No pairing code on the clipboard." };
  const code = normalizeCode(run);
  return code === null ? { ok: false, note: CODE_SHAPE } : { ok: true, code };
};

/** The refused key's question and Settings' row: "Pair This Phone Again", "Pair This iPad Again". */
export const pairAgainTitle = (device: string): string => `Pair This ${device === "iPad" ? "iPad" : "Phone"} Again`;

/** Why, in the person's words: the workspace's own reason names keys by their ids ("agent key fld_… was revoked"). */
export const refusedWords = (device: string, hubName: string): string => `${hubName} no longer accepts this ${device}'s key. Pair it again with a new code from the workspace.`;

/** The same for a workspace of the fleetd account signed in here, whose key ran out or was ended: signing in brings a new one. */
export const signInAgain = (device: string, hubName: string): { title: string; words: string } => ({
  title: `Sign In to ${hubName} Again`,
  words: `Its sign-in on this ${device} has ended. Your chats and drafts are where you left them.`,
});

/** One hub's address however it ends (devices.ts sameHub, kept here: the package's pair_link imports nothing else). */
const sameHub = (a: string, b: string): boolean => a.replace(/\/+$/u, "") === b.replace(/\/+$/u, "");

/** What a pairing link does, by where it came from. */
export type LinkStep =
  /** Not a pairing link: nothing to do (the scanner says it isn't one). */
  | { readonly t: "ignore" }
  /** A broken one: why. */
  | { readonly t: "refuse"; readonly failure: PairFailure }
  /** This phone is paired already: how to switch hubs. */
  | { readonly t: "paired"; readonly title: string; readonly message: string }
  /** The hub this phone is paired with refused its key, and this is its link: forget the dead key and pair, asking first. */
  | { readonly t: "repair"; readonly hub: string; readonly code: string; readonly title: string; readonly message: string }
  /** From outside the app (iOS's Camera, a page, a message): ask before pairing with a hub someone else may run. */
  | { readonly t: "confirm"; readonly hub: string; readonly code: string; readonly title: string; readonly message: string }
  /** From the app's own scanner, which the person opened to pair: pair now. */
  | { readonly t: "pair"; readonly hub: string; readonly code: string };

/**
 * `cloudDomain`: the domain fleetd cloud's teams live under, from the build's accounts address (null without one): a
 * link to a host under it is a team anyone can make, and the question says so. `device`: what the question calls this
 * device (an iPad is an iPad: device.ts). `refusedHub`: the paired hub's address once it refused this device's key.
 */
export const pairLinkStep = (text: string, from: "outside" | "scanner", pairedWith: string | null, cloudDomain: string | null = null, device = "phone", refusedHub: string | null = null): LinkStep => {
  const link = parsePairLink(text);
  if (link === null) return { t: "ignore" };
  if (pairedWith !== null && link.ok && refusedHub !== null && sameHub(link.hub, refusedHub)) {
    return { t: "repair", hub: link.hub, code: link.code, title: `Pair Again with ${pairedWith}?`, message: `${pairedWith} refused this ${device}'s key. This code pairs it again.` };
  }
  if (pairedWith !== null) return { t: "paired", title: `Connected to ${pairedWith}`, message: "To pair with another workspace, first disconnect from this one, or sign out, in Settings." };
  if (!link.ok) return { t: "refuse", failure: link.failure };
  if (from === "scanner") return { t: "pair", hub: link.hub, code: link.code };
  return {
    t: "confirm",
    hub: link.hub,
    code: link.code,
    title: `Connect to ${link.hub.replace(/^https?:\/\//u, "")}?`,
    message: inDomain(link.hub, cloudDomain)
      ? `${CLOUD_TEAM_LINK} This ${device} then gets its notifications.`
      : `This ${device} pairs with the workspace at ${link.hub}, which then sees it and sends it notifications. Connect only to a workspace you or your team run.`,
  };
};
