// `fleetd login` on a self-hosted workspace: its sign-in page's Allow opens `fleetd://login?hub=<url>&token=<token>`,
// and this app, signed in to that workspace, asks the person once more and allows it with its own key (POST
// /login/approve, fleetd/src/hub/login/http.ts). The command line then collects a key of its own, which the person
// signs out on its own. The link comes from outside the app: it only names a workspace the app already holds, and the
// key goes to that workspace's saved address, never to the link's. Nothing is allowed without the person's Allow.
import type { Fetch } from "./pairing/hubHttp";

export interface LoginLink {
  readonly hub: string;
  readonly token: string;
}

/** `fleetd://login?hub=<url-encoded>&token=<token>`, or null for anything else. */
export const parseLoginLink = (link: string): LoginLink | null => {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "fleetd:") return null;
  if ((url.host || url.pathname).replace(/^\/+|\/+$/gu, "") !== "login") return null;
  const hub = url.searchParams.get("hub") ?? "";
  const token = url.searchParams.get("token") ?? "";
  if (!/^[A-Za-z0-9_-]{16,200}$/u.test(token)) return null;
  try {
    const h = new URL(hub);
    if ((h.protocol !== "https:" && h.protocol !== "http:") || h.username !== "" || h.password !== "") return null;
  } catch {
    return null;
  }
  return { hub, token };
};

export interface CliLoginDeps {
  /** The workspace this app holds at `url` (the same hub, however written): its name and saved address and key. */
  readonly held: (url: string) => { readonly label: string; readonly keyed: { readonly url: string; readonly key: string } } | null;
  readonly fetch: Fetch;
  /** Asks; true on Allow. */
  readonly ask: (message: string, detail: string) => Promise<boolean>;
  readonly tell: (message: string, detail: string) => void;
}

const TIMEOUT_MS = 15_000;
const AGAIN = "Run fleetd login in the terminal again.";

const post = async (deps: CliLoginDeps, keyed: { url: string; key: string }, body: object): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await deps.fetch(`${keyed.url.replace(/\/+$/u, "")}/login/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${keyed.key}` },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const parsed: unknown = await res.json().catch(() => null);
  return { status: res.status, body: typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {} };
};

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

/** Asks the person, then answers the workspace. Every outcome is told in a message box. */
export const allowCliLogin = async (link: LoginLink, deps: CliLoginDeps): Promise<void> => {
  const held = deps.held(link.hub);
  if (held === null) {
    deps.tell(
      "This app isn't signed in to that workspace",
      `The command line asked to sign in to the workspace at ${link.hub}, which this app doesn't hold. Add that workspace in the app, then run fleetd login in the terminal again.`,
    );
    return;
  }
  try {
    const asked = await post(deps, held.keyed, { token: link.token });
    const deviceName = text(asked.body["deviceName"], 64);
    const userCode = text(asked.body["userCode"], 20);
    if (asked.status === 410 || deviceName === null || userCode === null) {
      deps.tell("That sign-in has expired", asked.status === 410 ? `It expired or was already used. ${AGAIN}` : `${held.label} didn't say what is asked (${asked.status}). ${AGAIN}`);
      return;
    }
    const allow = await deps.ask(
      "Sign in the command line?",
      `Let the fleetd command line on ${deviceName} act as you in ${held.label}?\n\nCheck that your terminal shows the code ${userCode}.`,
    );
    const answered = await post(deps, held.keyed, { token: link.token, allow });
    if (answered.status !== 200) {
      deps.tell("The sign-in wasn't answered", answered.status === 410 ? `It expired or was already used. ${AGAIN}` : `${held.label} answered ${answered.status}. ${AGAIN}`);
      return;
    }
    if (allow) deps.tell(`${deviceName} is signed in`, "Go back to the terminal: fleetd commands there use this workspace now.");
    else deps.tell("Not allowed", "Nothing was signed in.");
  } catch (error) {
    deps.tell("Couldn't reach the workspace", `${held.label} didn't answer: ${error instanceof Error ? error.message : String(error)}. ${AGAIN}`);
  }
};
