// The Google connections (Gmail, Calendar, Drive, Docs and Sheets) as pure functions and their words: each account is a
// team server with a `provider`, which the hub reaches itself, so its row shows whose account it is, not a URL. The
// connect step's words are the person's own: change them only when they say so.
import type { McpServer, ProjectRef } from "../../../shared/contracts";
import { accountState } from "../settings/namedServers";
import { onlyText, type Tested } from "./model";
import { signInOutcome, type SignInMark } from "./signInModel";

export const GOOGLE_APPS = "Gmail, Calendar, Drive, Docs, Sheets";

/** The step before Google's own page, which never opens without it. */
export const CONNECT_STEP = {
  title: "Connect Google",
  text: "Your bots will be able to use your Gmail, Calendar, Drive, Docs and Sheets.",
  composioUrl: "https://composio.dev",
  termsUrl: "https://composio.dev/terms",
} as const;

/** Where a self-hosted workspace gets its own key. */
export const KEYS_URL = "https://dashboard.composio.dev/~/project/settings/api-keys";

export type GoogleRow =
  /** Never signed in (a first sign-in that failed or was cancelled is this again). */
  | { readonly kind: "add" }
  | { readonly kind: "signing" }
  | { readonly kind: "connected" }
  /** Google or Composio turned the sign-in away since. */
  | { readonly kind: "reconnect"; readonly problem: string | undefined }
  | { readonly kind: "off" };

export const googleRow = (server: McpServer | undefined): GoogleRow => {
  if (server === undefined) return { kind: "add" };
  const state = accountState(server);
  if (state.kind !== "signin") return { kind: state.kind };
  return server.oauth?.signedInAt === undefined ? { kind: "add" } : { kind: "reconnect", problem: state.problem };
};

/** A sign-in as it was opened: the row the hub said it is for, where that stood, and when each account signed in last. */
export interface GoogleMark {
  readonly server: string;
  readonly mark: SignInMark;
  readonly signedIn: Readonly<Record<string, string | undefined>>;
}

export const signedInOf = (rows: ReadonlyArray<McpServer>): GoogleMark["signedIn"] => Object.fromEntries(rows.map((s) => [s.name, s.oauth?.signedInAt]));

/**
 * A Google sign-in, read from the rows as the hub has them. One that turned out to be an address connected on another
 * row signs that one in again instead, and the row it was for is gone or as it was. `me`: the person signing in, as
 * someone else's sign-in that finishes meanwhile says nothing of theirs.
 */
export const googleOutcome = (rows: ReadonlyArray<McpServer>, from: GoogleMark, me: string | undefined): ReturnType<typeof signInOutcome> => {
  const row = rows.find((s) => s.name === from.server);
  const own = signInOutcome(row?.oauth, from.mark);
  if (own.kind === "connected" || row?.oauth?.signingIn === true) return own;
  // The row is still there to sign in: one that joined another row's account is gone, or connected as it was.
  if (own.kind === "failed" && (row?.oauth?.signedInAt === undefined || row.oauth.problem !== undefined)) return own;
  if (rows.some((s) => s.name !== from.server && s.connectedBy === me && s.oauth?.status === "connected" && s.oauth.signedInAt !== from.signedIn[s.name])) return { kind: "connected" };
  // Disconnected meanwhile.
  if (row === undefined && from.mark.seen) return { kind: "failed", problem: "The sign-in didn't finish. Try again." };
  return own;
};

/** "Drive", "Drive and Docs", "Gmail, Drive and Docs". */
export const listed = (names: ReadonlyArray<string>): string =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

/** The row's word: where it stands, with why on hover. None before it connects. */
export const googleWord = (
  row: GoogleRow,
  server: McpServer | undefined,
  bots: ReadonlyArray<ProjectRef & { readonly title: string }>,
): { text: string; tone: "quiet" | "warning"; hint?: string } | null => {
  switch (row.kind) {
    case "add":
      return null;
    case "signing":
      return { text: "Signing in…", tone: "quiet" };
    case "off":
      return { text: "Off", tone: "quiet" };
    case "reconnect":
      return { text: "Sign in needed", tone: "warning", ...(row.problem === undefined ? {} : { hint: row.problem }) };
    case "connected":
      // With an app left unticked, the row's line says which instead.
      if ((server?.oauth?.missing ?? []).length > 0) return null;
      return { text: (server === undefined ? null : onlyText(server, bots)) ?? "Connected", tone: "quiet" };
  }
};

/** A Test in one plain line: the hub asked for the account itself, on no machine. */
export const googleTestLine = (t: Tested): { text: string; tone: "success" | "danger" } => {
  const error = "error" in t ? t.error : t.result.error;
  return error === undefined ? { text: "Works.", tone: "success" } : { text: `Test failed: ${error}`, tone: "danger" };
};
