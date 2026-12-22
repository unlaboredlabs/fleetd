// The Google connection (Gmail, Calendar, Drive, Docs and Sheets) as pure functions and its words: one team server
// with a `provider`, which the hub reaches itself, so there is no address to show and one account per workspace. Its
// connect step's words are the person's own: change them only when they say so.
import type { McpServer, ProjectRef } from "../../../shared/contracts";
import { accountState } from "../settings/namedServers";
import { onlyText, type Tested } from "./model";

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

/** The workspace's Google connection, whoever holds its access. */
export const googleOf = (team: ReadonlyArray<McpServer>): McpServer | undefined => team.find((s) => s.provider !== undefined && s.name === "google");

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
