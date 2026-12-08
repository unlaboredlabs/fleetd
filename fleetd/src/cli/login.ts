// `fleetd login [<workspace address>]` and `fleetd logout`: this computer's own sign-in to a workspace, so workspace
// commands (usage, status, chat, project, metrics, …) need no --workspace or --key-file. login asks the workspace to
// start a sign-in, opens its page in the browser (and prints the link), and waits while the person allows it there;
// the workspace then hands over a human key of theirs for this computer, kept with the workspace's address in
// <fleetd dir>/login.json, 0600. logout revokes that key on the workspace and removes the file. The paths and answers
// are the same on fleetd cloud and on a self-hosted workspace (src/hub/login/http.ts).
//
// The desktop app's own sign-in on the same computer is not read: its key is sealed in the OS keychain to the app
// (main/hub/credentials.ts), so the command line reading it would prompt for the keychain, and one key shared by two
// programs would sign both out at once. The app allows the command line's sign-in instead (fleetd://login).
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fleetdDir } from "../shared/home.ts";
import { VERSION } from "../shared/version.ts";
import { ArgError, parse } from "./args.ts";
import { eprintln, ioMessage, mkdirPrivate, println, sleep, writeErr } from "./common.ts";
import { LOGIN_USAGE, LOGOUT_USAGE } from "./usages.ts";
export { LOGIN_USAGE, LOGOUT_USAGE };

/** Where `fleetd login` with no address signs in: fleetd cloud, whose page lets the person pick the workspace. */
export const CLOUD_LOGIN = "https://app.fleetd.dev";

/** What a workspace command with no sign-in says, and its only fix. */
export const NOT_SIGNED_IN = "Run `fleetd login` first.";

/** What a workspace command says when the workspace refuses the kept key (revoked in the app, say). */
export const SIGN_IN_REFUSED = "the workspace refused this computer's sign-in (it may have been signed out). Run `fleetd login` again.";

export type SignIn = { workspace: string; name: string; keyId: string; key: string; signedInAt: string };

export const signInFile = () => join(fleetdDir(), "login.json");

const httpUrl = (raw: unknown): raw is string => {
  if (typeof raw !== "string") return false;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && u.username === "" && u.password === "";
  } catch {
    return false;
  }
};

/** This computer's sign-in, or undefined when there is none (or the file isn't one). */
export function readSignIn(): SignIn | undefined {
  let value: any;
  try {
    value = JSON.parse(readFileSync(signInFile(), "utf8"));
  } catch {
    return undefined;
  }
  if (!httpUrl(value?.workspace) || typeof value?.key !== "string" || !/^fld_[a-z2-7]{52}$/.test(value.key)) return undefined;
  const text = (k: string) => (typeof value[k] === "string" ? (value[k] as string) : "");
  return { workspace: value.workspace, name: text("name") || value.workspace, keyId: text("keyId"), key: value.key, signedInAt: text("signedInAt") };
}

/** Written whole or not at all: a new 0600 file renamed over the old one. */
export function writeSignIn(s: SignIn): void {
  const dir = fleetdDir();
  mkdirPrivate(dir);
  const file = signInFile();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    rmSync(tmp, { force: true });
    const fd = openSync(tmp, "wx", 0o600);
    try {
      chmodSync(tmp, 0o600);
      writeSync(fd, `${JSON.stringify(s, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new Error(`cannot write ${file}: ${ioMessage(error)}`);
  }
}

export const removeSignIn = () => rmSync(signInFile(), { force: true });

/** The address and key of this computer's sign-in, or undefined when not signed in. */
export function signedInKey(): { url: string; key: string } | undefined {
  const s = readSignIn();
  return s === undefined ? undefined : { url: s.workspace, key: s.key };
}

/** No sign-in to use: the message says the one thing to do. */
export class NoSignIn extends Error {}

/**
 * The address and key a command uses when no --key-file names one: this computer's sign-in. Its key goes to no other
 * workspace: a --workspace naming another one throws, as does no sign-in at all (NoSignIn).
 */
export function signInAt(workspace: string | undefined): { url: string; key: string } {
  const s = readSignIn();
  if (s === undefined) throw new NoSignIn(NOT_SIGNED_IN);
  if (workspace !== undefined && workspaceAddress(workspace) !== s.workspace) {
    throw new NoSignIn(`this computer is signed in to ${s.workspace}, not ${workspace}. Pass --key-file for that one, or run \`fleetd login ${workspace}\``);
  }
  return { url: s.workspace, key: s.key };
}

/** Whether this machine holds a workspace of its own (`fleetd init`'s setup.json, or its database). */
export const localWorkspace = (home: string) => existsSync(join(home, "setup.json")) || existsSync(join(home, "hub.sqlite"));

/** A workspace address as typed: `devbox:4790` and `team.fleetd.dev` work, http for a loopback or IP address. */
export function workspaceAddress(raw: string): string | undefined {
  const typed = raw.trim();
  if (typed === "") return undefined;
  let text = typed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const host = text.replace(/[:/].*$/, "").replace(/^\[|\]$/g, "");
    const plain = text.startsWith("[") || /^(localhost|\d+\.\d+\.\d+\.\d+)$/i.test(host) || /:\d+(\/|$)/.test(text);
    text = `${plain ? "http" : "https"}://${text}`;
  }
  if (!httpUrl(text)) return undefined;
  const u = new URL(text);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** This computer's name as people know it: the Mac's Computer Name, else the host name without `.local`. */
export function computerName(): string {
  if (process.platform === "darwin") {
    const r = spawnSync("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2_000 });
    const name = r.status === 0 ? r.stdout.trim() : "";
    if (name !== "") return name;
  }
  return hostname().replace(/\.local$/i, "").trim() || "this computer";
}

function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

type Answer = { status: number; body: any };

async function post(url: string, body: unknown, key?: string): Promise<Answer> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": `fleetd/${VERSION}`,
      ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
  });
  const text = await res.text();
  let parsed: any;
  try {
    parsed = text === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, body: parsed };
}

const said = (a: Answer, otherwise: string) => {
  const message = typeof a.body?.message === "string" ? a.body.message : otherwise;
  const fix = typeof a.body?.fix === "string" ? `\n  fix: ${a.body.fix}` : "";
  return `${message}${fix}`;
};

const errorText = (error: unknown) => (error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error));

export type LoginDeps = { open: (url: string) => void; wait: (ms: number) => Promise<void>; now: () => number; deviceName: () => string };
const realDeps: LoginDeps = { open: openInBrowser, wait: sleep, now: Date.now, deviceName: computerName };

/** `fleetd login`: 0 signed in, 1 not allowed or expired, 2 usage, 4 the workspace didn't answer. */
export async function loginCommand(argv: string[], deps: LoginDeps = realDeps): Promise<number> {
  const v = parse(argv, { options: {}, positionals: true });
  const usage = (message: string) => {
    writeErr(`fleetd: ${message}\n\nusage:\n${LOGIN_USAGE}`);
    return 2;
  };
  if (v instanceof ArgError) return usage(v.message);
  if (v.positionals.length > 1) return usage("give one workspace address");
  const typed = v.positionals[0];
  const address = typed === undefined ? CLOUD_LOGIN : workspaceAddress(typed);
  if (address === undefined) return usage(`not a workspace address: ${typed}`);

  let start: Answer;
  try {
    start = await post(`${address}/login/start`, { deviceName: deps.deviceName() });
  } catch (error) {
    eprintln(`fleetd login: cannot reach ${address}: ${errorText(error)}`);
    return 4;
  }
  const s = start.body;
  if (start.status === 404 || start.status === 405) {
    eprintln(`fleetd login: the workspace at ${address} can't sign in a command line yet\n  fix: update fleetd on the workspace's machine (fleetd update), then run fleetd login again`);
    return 1;
  }
  if (start.status !== 200 || typeof s?.deviceCode !== "string" || !httpUrl(s?.approveUrl) || typeof s?.userCode !== "string") {
    eprintln(`fleetd login: ${said(start, `the workspace at ${address} answered ${start.status}`)}`);
    return 1;
  }
  const expires = Date.parse(typeof s.expiresAt === "string" ? s.expiresAt : "");
  const until = Number.isFinite(expires) ? expires : deps.now() + 10 * 60_000;
  let interval = typeof s.interval === "number" && s.interval >= 1 && s.interval <= 30 ? s.interval : 2;

  println("Opening the sign-in page in your browser. If it doesn't open, go to:");
  println(`  ${s.approveUrl}`);
  println(`Check that the page shows the code ${s.userCode}, then allow it there.`);
  deps.open(s.approveUrl);

  while (deps.now() < until) {
    await deps.wait(interval * 1000);
    let poll: Answer;
    try {
      poll = await post(`${address}/login/poll`, { deviceCode: s.deviceCode });
    } catch {
      continue; // A dropped connection is asked again; the sign-in waits on the workspace.
    }
    const b = poll.body;
    if (poll.status === 200 && b?.status === "pending") continue;
    if (poll.status === 429) {
      interval += 2;
      continue;
    }
    if (poll.status === 403) {
      eprintln("Not allowed. Nothing was signed in.");
      return 1;
    }
    if (poll.status === 410) break;
    if (poll.status !== 200 || b?.status !== "approved" || typeof b.key !== "string" || !httpUrl(b.hubUrl)) {
      eprintln(`fleetd login: ${said(poll, `the workspace answered ${poll.status}`)}`);
      return 1;
    }
    const workspace = workspaceAddress(b.hubUrl) ?? b.hubUrl;
    const name = typeof b.hubName === "string" && b.hubName.trim() !== "" ? b.hubName.trim() : workspace;
    const before = readSignIn();
    try {
      writeSignIn({ workspace, name, keyId: typeof b.keyId === "string" ? b.keyId : "", key: b.key, signedInAt: new Date(deps.now()).toISOString() });
    } catch (error) {
      // The key was made but can't be kept: it is revoked again rather than left behind.
      await post(`${workspace}/logout`, undefined, b.key).catch(() => undefined);
      eprintln(`fleetd login: ${(error as Error).message}`);
      return 1;
    }
    // The sign-in this one replaces is signed out on its workspace, so no key is left that nothing here holds.
    if (before !== undefined && before.key !== b.key) await post(`${before.workspace}/logout`, undefined, before.key).catch(() => undefined);
    println(`Signed in to ${name === workspace ? workspace : `${name} (${workspace})`}.`);
    println("Workspace commands on this computer use it now. To sign out: fleetd logout");
    return 0;
  }
  eprintln("The sign-in expired before it was allowed. Run `fleetd login` again.");
  return 1;
}

/** `fleetd logout`: 0 signed out (or wasn't), 1 the workspace refused, 4 it didn't answer (the sign-in is kept). */
export async function logoutCommand(argv: string[]): Promise<number> {
  const v = parse(argv, { options: {}, positionals: false });
  if (v instanceof ArgError) {
    writeErr(`fleetd: ${v.message}\n\nusage:\n${LOGOUT_USAGE}`);
    return 2;
  }
  const s = readSignIn();
  if (s === undefined) {
    removeSignIn();
    println("Not signed in.");
    return 0;
  }
  let answer: Answer;
  try {
    answer = await post(`${s.workspace}/logout`, undefined, s.key);
  } catch (error) {
    eprintln(
      `fleetd logout: cannot reach ${s.workspace}: ${errorText(error)}\n  fix: run fleetd logout again once it answers, or sign this computer out in the app (Settings › Workspaces & devices); the sign-in is kept until then`,
    );
    return 4;
  }
  // 401: the workspace already refuses the key (signed out in the app, say), so there is nothing left to revoke.
  if (answer.status !== 204 && answer.status !== 200 && answer.status !== 401) {
    eprintln(`fleetd logout: ${said(answer, `the workspace answered ${answer.status}`)}`);
    return 1;
  }
  removeSignIn();
  println(`Signed out of ${s.name}: this computer's key is revoked.`);
  return 0;
}
