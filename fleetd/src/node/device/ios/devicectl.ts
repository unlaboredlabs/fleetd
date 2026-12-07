// What a Mac sees of the iPhones plugged into it, for the real-iPhone lend (phone.ts): Xcode's `devicectl` lists
// each phone it knows with its pairing, its Developer Mode and how it is connected (a cable, or the network once Xcode
// paired it that way), and says whether it is locked; Xcode's own settings name the signing teams of the Apple
// accounts signed in to it, which agent-device's XCTest runner is signed with. Every read is a command that may be
// missing, slow or say nothing (no Xcode, no phone): each then reads as nothing seen, never as an error.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One command's end: its exit code (undefined: it didn't run, or ran out of time) and its output. */
export type Ran = { code?: number; out: string };
/** Runs a command (argv) with a time limit; a test's stand-in. */
export type Run = (argv: string[], timeoutMs?: number) => Promise<Ran>;

export const run: Run = async (argv, timeoutMs = 15_000) => {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    return { code: child.signalCode ? undefined : code, out: out || err };
  } catch (e) {
    return { out: (e as Error).message };
  }
};

/** How a phone reaches the Mac now. */
export type Connection = "usb" | "wifi" | "none";

/** A phone as devicectl lists it. */
export type SeenPhone = {
  /** The id agent-device and xcodebuild name it by (its hardware udid). */
  udid: string;
  /** CoreDevice's own id, which devicectl's other commands take. */
  id: string;
  name: string;
  /** "iPhone 15". */
  model?: string;
  /** "18.1". */
  os?: string;
  /** Trusted: the phone said Trust to this Mac. */
  paired: boolean;
  /** Developer Mode on the phone: undefined while it can't be read (not paired yet). */
  developerMode?: boolean;
  connection: Connection;
};

/** The phones in devicectl's JSON (`xcrun devicectl list devices --json-output`): iPhones only, real ones only. */
export function parsePhones(json: string): SeenPhone[] {
  let devices: unknown[];
  try {
    const parsed = JSON.parse(json) as { result?: { devices?: unknown[] } };
    devices = Array.isArray(parsed.result?.devices) ? parsed.result!.devices! : [];
  } catch {
    return [];
  }
  const phones: SeenPhone[] = [];
  for (const d of devices as Record<string, any>[]) {
    const hw = d?.hardwareProperties ?? {};
    const dp = d?.deviceProperties ?? {};
    const cp = d?.connectionProperties ?? {};
    if (hw.platform !== "iOS" || (hw.deviceType !== undefined && hw.deviceType !== "iPhone")) continue;
    if (hw.reality !== undefined && hw.reality !== "physical") continue;
    const udid = typeof hw.udid === "string" ? hw.udid : undefined;
    const id = typeof d.identifier === "string" ? d.identifier : udid;
    if (!udid || !id) continue;
    const transport = cp.transportType;
    const reachable = cp.tunnelState !== "unavailable";
    const connection: Connection = !reachable ? "none" : transport === "wired" ? "usb" : transport === "localNetwork" ? "wifi" : "none";
    const mode = dp.developerModeStatus;
    phones.push({
      udid,
      id,
      name: typeof dp.name === "string" ? dp.name : "iPhone",
      ...(typeof hw.marketingName === "string" ? { model: hw.marketingName } : {}),
      ...(typeof dp.osVersionNumber === "string" ? { os: dp.osVersionNumber } : {}),
      paired: cp.pairingState === "paired",
      ...(mode === "enabled" ? { developerMode: true } : mode === "disabled" ? { developerMode: false } : {}),
      connection,
    });
  }
  // One plugged in by cable first, then one on the network, then those Xcode only remembers.
  const rank = (p: SeenPhone) => (p.connection === "usb" ? 0 : p.connection === "wifi" ? 1 : 2);
  return phones.slice().sort((a, b) => rank(a) - rank(b));
}

/** Runs a devicectl command that writes its JSON to a file, and reads it. */
async function devicectlJson(args: string[], exec: Run, timeoutMs: number): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-devicectl-"));
  const out = join(dir, "out.json");
  try {
    const ran = await exec(["xcrun", "devicectl", ...args, "--json-output", out, "--quiet"], timeoutMs);
    if (ran.code === undefined) return undefined;
    try {
      return readFileSync(out, "utf8");
    } catch {
      return undefined;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The iPhones this Mac knows, the one by cable first; none where Xcode has no devicectl. */
export async function seenPhones(exec: Run = run): Promise<SeenPhone[]> {
  const json = await devicectlJson(["list", "devices"], exec, 20_000);
  return json === undefined ? [] : parsePhones(json);
}

/** Whether the phone is locked now (its passcode is needed); undefined when it can't be read. */
export async function locked(phone: Pick<SeenPhone, "id">, exec: Run = run): Promise<boolean | undefined> {
  const json = await devicectlJson(["device", "info", "lockState", "--device", phone.id], exec, 10_000);
  if (json === undefined) return undefined;
  try {
    const r = (JSON.parse(json) as { result?: { passcodeRequired?: unknown } }).result;
    return typeof r?.passcodeRequired === "boolean" ? r.passcodeRequired : undefined;
  } catch {
    return undefined;
  }
}

/** A signing team of an Apple account signed in to Xcode. `free`: a Personal Team (a free account). */
export type Team = { id: string; name: string; free: boolean };

/** The teams in Xcode's settings, as `plutil -extract <key> json` gives them: `IDEProvisioningTeamByIdentifier`
 * (Xcode 15 and later) or `IDEProvisioningTeams` (before), each an account's list of teams. Paid teams first. */
export function parseTeams(json: string): Team[] {
  let byAccount: Record<string, unknown>;
  try {
    byAccount = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return [];
  }
  const teams = new Map<string, Team>();
  for (const list of Object.values(byAccount ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const t of list as Record<string, unknown>[]) {
      const id = typeof t?.teamID === "string" ? t.teamID : undefined;
      if (!id || !/^[A-Z0-9]{10}$/.test(id)) continue;
      const free = t.isFreeProvisioningTeam === true || t.teamType === "Personal Team" || t.teamType === "Individual (Personal Team)";
      teams.set(id, { id, name: typeof t.teamName === "string" ? t.teamName : id, free });
    }
  }
  return [...teams.values()].sort((a, b) => Number(a.free) - Number(b.free) || a.name.localeCompare(b.name));
}

/** Xcode's settings file, for the user the node runs as. */
export const xcodePrefs = (home: string) => join(home, "Library", "Preferences", "com.apple.dt.Xcode.plist");

/** The signing teams Xcode on this Mac has (Xcode › Settings › Accounts), paid ones first. */
export async function signingTeams(prefs: string, exec: Run = run): Promise<Team[]> {
  for (const key of ["IDEProvisioningTeamByIdentifier", "IDEProvisioningTeams"]) {
    const ran = await exec(["plutil", "-extract", key, "json", "-o", "-", prefs], 5_000);
    if (ran.code !== 0) continue;
    const teams = parseTeams(ran.out);
    if (teams.length > 0) return teams;
  }
  return [];
}
