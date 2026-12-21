// What App Store Connect says of the phone app's TestFlight builds (mobile-release.yml). An upload xcodebuild
// accepted is not yet a build a phone can install: Apple processes it afterwards and can turn it down, and until then
// TestFlight offers the build before it. mobile-due.sh counts only the builds listed here as usable when it decides
// whether a merge goes out as an over-the-air update for the newest build's native fingerprint, so an update is never
// published for a build no phone has (Nov 29-30: every update went to build 198's fingerprint). Run with bun from the
// repo root, with the App Store Connect key (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8_BASE64) and FLEETD_APP_ID (default
// sh.fleetd.app).
//
//   testflight.ts status        the newest builds and their state, in the job summary; prints builds=<the numbers of
//                               those usable, space-separated> (builds=none: none is), or builds=unknown when App Store
//                               Connect can't be read, which leaves the decision as it was
//   testflight.ts wait <number> waits for build <number> to be processed and ready for TestFlight's testers; fails,
//                               saying why, when Apple turns it down or it isn't ready in time

import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync } from "node:fs";

/** A build as App Store Connect lists it, with its beta details. */
export type Build = {
  /** CFBundleVersion, the run number of the Mobile release that uploaded it. */
  number: string;
  /** CFBundleShortVersionString. */
  version: string;
  uploadedAt: string;
  /** PROCESSING, FAILED, INVALID or VALID. */
  processing: string;
  expired: boolean;
  /** buildBetaDetails.internalBuildState: IN_BETA_TESTING, READY_FOR_BETA_TESTING, MISSING_EXPORT_COMPLIANCE, … */
  internal: string;
};

/** Internal testing states in which the build never reaches a tester. */
const TURNED_DOWN = new Set(["PROCESSING_EXCEPTION", "MISSING_EXPORT_COMPLIANCE", "EXPIRED"]);

/** Why `b` can't reach a phone, or undefined while it can or soon will (still processing). */
export function unusable(b: Build): string | undefined {
  if (b.expired) return "expired";
  if (b.processing === "FAILED" || b.processing === "INVALID") return `processing ${b.processing.toLowerCase()}`;
  if (TURNED_DOWN.has(b.internal)) return b.internal.toLowerCase().replaceAll("_", " ");
  return undefined;
}

/** Whether testers have `b`: processed and offered to the internal group. */
export const ready = (b: Build): boolean =>
  b.processing === "VALID" && !b.expired && (b.internal === "IN_BETA_TESTING" || b.internal === "READY_FOR_BETA_TESTING");

type Json = { data?: unknown; included?: unknown };
type Resource = { id: string; type: string; attributes?: Record<string, unknown>; relationships?: Record<string, { data?: { id: string; type: string } | null }> };

/** The builds of App Store Connect's `/v1/builds` answer, with `include=buildBetaDetail,preReleaseVersion`. */
export function parseBuilds(json: Json): Build[] {
  const included = new Map(((json.included ?? []) as Resource[]).map((r) => [`${r.type}/${r.id}`, r]));
  const related = (r: Resource, name: string): Resource | undefined => {
    const d = r.relationships?.[name]?.data;
    return d ? included.get(`${d.type}/${d.id}`) : undefined;
  };
  return ((json.data ?? []) as Resource[]).map((r) => ({
    number: String(r.attributes?.version ?? ""),
    version: String(related(r, "preReleaseVersion")?.attributes?.version ?? ""),
    uploadedAt: String(r.attributes?.uploadedDate ?? ""),
    processing: String(r.attributes?.processingState ?? ""),
    expired: r.attributes?.expired === true,
    internal: String(related(r, "buildBetaDetail")?.attributes?.internalBuildState ?? ""),
  }));
}

/** App Store Connect's token: ES256, 20 minutes at most. */
export function token(): string {
  const keyId = process.env.ASC_KEY_ID ?? "";
  const issuer = process.env.ASC_ISSUER_ID ?? "";
  const p8 = Buffer.from(process.env.ASC_KEY_P8_BASE64 ?? "", "base64").toString("utf8");
  if (keyId === "" || issuer === "" || p8 === "") throw new Error("the App Store Connect key isn't set (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8_BASE64)");
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 15 * 60, aud: "appstoreconnect-v1" })}`;
  const sig = sign("sha256", Buffer.from(body), { key: createPrivateKey(p8), dsaEncoding: "ieee-p1363" });
  return `${body}.${sig.toString("base64url")}`;
}

async function api(path: string): Promise<Json> {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, { headers: { authorization: `Bearer ${token()}` } });
  if (!res.ok) throw new Error(`App Store Connect answered ${res.status} to ${path.split("?")[0]}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as Json;
}

let cachedAppId: string | undefined;
/** The app's newest builds, newest upload first. */
async function builds(limit = 10): Promise<Build[]> {
  if (cachedAppId === undefined) {
    const bundle = process.env.FLEETD_APP_ID || "sh.fleetd.app";
    const apps = (await api(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}&fields[apps]=bundleId`)).data as Resource[];
    const app = apps.find((a) => a.attributes?.bundleId === bundle);
    if (!app) throw new Error(`App Store Connect has no app ${bundle}`);
    cachedAppId = app.id;
  }
  const q = [
    `filter[app]=${cachedAppId}`,
    "sort=-uploadedDate",
    `limit=${limit}`,
    "include=buildBetaDetail,preReleaseVersion",
    "fields[builds]=version,uploadedDate,processingState,expired,buildBetaDetail,preReleaseVersion",
    "fields[buildBetaDetails]=internalBuildState",
    "fields[preReleaseVersions]=version",
  ].join("&");
  return parseBuilds(await api(`/v1/builds?${q}`));
}

/** App Store Connect's time (Pacific, with its offset) in UTC, to the minute. */
const utc = (at: string): string => (Number.isNaN(Date.parse(at)) ? at : new Date(at).toISOString().slice(0, 16).replace("T", " "));

/** The summary's table of `list`. */
export function table(list: Build[]): string {
  const rows = list.map((b) => `| ${b.number} | ${b.version} | ${utc(b.uploadedAt)} | ${b.processing.toLowerCase()} | ${b.internal.toLowerCase().replaceAll("_", " ")} | ${unusable(b) ?? "yes"} |`);
  return ["| Build | Version | Uploaded (UTC) | Processing | Internal testing | Usable |", "|---|---|---|---|---|---|", ...rows].join("\n");
}

const summary = (text: string) => {
  console.error(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
};

async function main(argv: string[]): Promise<number> {
  const [command, arg] = argv;
  if (command === "status") {
    let list: Build[];
    try {
      list = await builds();
    } catch (e) {
      // stderr: the workflow pipes stdout into $GITHUB_OUTPUT, which takes only name=value lines (a stray one fails the
      // job, and every release after it). The runner reads workflow commands from stderr too.
      console.error(`::warning::TestFlight's builds couldn't be read, so every upload counts as usable: ${(e as Error).message}`);
      console.log("builds=unknown");
      return 0;
    }
    summary(`TestFlight's newest builds, as App Store Connect lists them:\n\n${table(list)}`);
    const usable = list.filter((b) => unusable(b) === undefined).map((b) => b.number);
    console.log(`builds=${usable.length === 0 ? "none" : usable.join(" ")}`);
    return 0;
  }
  if (command === "wait" && arg !== undefined && /^\d+$/u.test(arg)) {
    const deadline = Date.now() + Number(process.env.TESTFLIGHT_WAIT_MS ?? 40 * 60_000);
    let last = "not listed yet";
    while (Date.now() < deadline) {
      const b = (await builds(20).catch((e: Error) => ((last = e.message), []))).find((x) => x.number === arg);
      if (b !== undefined) {
        const why = unusable(b);
        if (why !== undefined) {
          console.log(`::error::TestFlight build ${arg} won't reach any phone: App Store Connect says ${why}. Over-the-air updates keep going to the build before it until a new one is ready.`);
          return 1;
        }
        if (ready(b)) {
          summary(`TestFlight build ${arg} (${b.version}) is processed and offered to testers.`);
          return 0;
        }
        last = `processing ${b.processing.toLowerCase()}, internal testing ${b.internal.toLowerCase().replaceAll("_", " ")}`;
      }
      console.error(`build ${arg}: ${last}`);
      await Bun.sleep(Number(process.env.TESTFLIGHT_POLL_MS ?? 10_000));
    }
    console.log(`::error::TestFlight build ${arg} wasn't ready for testers in time (${last}).`);
    return 1;
  }
  console.error("usage: testflight.ts status | wait <build number>");
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
