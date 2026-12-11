// Sends a TestFlight build of the phone app to App Store review as the app's next version (app-store.yml), through
// App Store Connect's API with the release workflow's key (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8_BASE64) and
// FLEETD_APP_ID (default sh.fleetd.app). Run with bun from the repo root.
//
//   app-store.ts check  <build>   reads only: the app's versions, the build, the listing, review details, countries and
//                                 open review submissions, in the job summary; says what `submit` would change
//   app-store.ts submit <build>   makes (or reuses) the version being prepared, named after the build's version, attaches
//                                 the build, sets What's new (WHATS_NEW) and release once approved, fills the listing
//                                 and review details from the live version where they are missing, keeps every country
//                                 but those left out (France, mainland China: D745), and submits it for review
//
// The review details are copied, never printed: the log and the job summary say only which are filled (shown).

import { appendFileSync } from "node:fs";
import { token } from "./testflight.ts";

type Rel = { data?: { id: string; type: string } | Array<{ id: string; type: string }> | null };
export type Resource = { id: string; type: string; attributes?: Record<string, unknown>; relationships?: Record<string, Rel> };
type Json = { data?: Resource | Resource[] | null; included?: Resource[]; links?: { next?: string } };

/** Countries the app isn't offered in (App Store Connect's territory ids): France, mainland China (D745). */
export const LEFT_OUT = new Set(["FRA", "CHN"]);

/** Version states in which App Store Connect lets the version's build and text change. READY_FOR_REVIEW: added to a
 * review submission not yet sent (an earlier run that failed at the last step), so a retry reuses it and its submission
 * rather than making the version again, which App Store Connect refuses (409). */
const EDITABLE = new Set(["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY"]);
/** States of a version already with Apple or past it. */
const SUBMITTED = new Set(["WAITING_FOR_REVIEW", "IN_REVIEW", "PENDING_DEVELOPER_RELEASE", "PENDING_APPLE_RELEASE", "PROCESSING_FOR_APP_STORE", "READY_FOR_SALE"]);

/** The listing fields a version's localization carries over from the live version when they are empty. */
export const LISTING_FIELDS = ["description", "keywords", "promotionalText", "supportUrl", "marketingUrl"] as const;
/** The review details' fields carried over from the live version. */
export const REVIEW_FIELDS = ["contactFirstName", "contactLastName", "contactPhone", "contactEmail", "demoAccountName", "demoAccountPassword", "demoAccountRequired", "notes"] as const;

export type Version = { id: string; versionString: string; state: string; releaseType: string; createdDate: string; build?: string };

export const versionOf = (r: Resource): Version => {
  const b = r.relationships?.build?.data;
  return {
    id: r.id,
    versionString: String(r.attributes?.versionString ?? ""),
    state: String(r.attributes?.appStoreState ?? r.attributes?.appVersionState ?? ""),
    releaseType: String(r.attributes?.releaseType ?? ""),
    createdDate: String(r.attributes?.createdDate ?? ""),
    build: b && !Array.isArray(b) ? b.id : undefined,
  };
};

/** The version to prepare: the one App Store Connect lets change, if any. */
export const editable = (versions: Version[]): Version | undefined => versions.find((v) => EDITABLE.has(v.state));
/** The version the App Store sells now. */
export const live = (versions: Version[]): Version | undefined => versions.find((v) => v.state === "READY_FOR_SALE");
/** A version already with Apple for review or release, other than the live one. */
export const pending = (versions: Version[]): Version | undefined => versions.find((v) => SUBMITTED.has(v.state) && v.state !== "READY_FOR_SALE");

/** The fields of `from` to copy onto `to`: those `to` lacks and `from` has. */
export function missing<K extends string>(fields: readonly K[], to: Record<string, unknown> | undefined, from: Record<string, unknown> | undefined): Partial<Record<K, unknown>> {
  const out: Partial<Record<K, unknown>> = {};
  for (const f of fields) {
    const have = to?.[f];
    const was = from?.[f];
    if ((have === undefined || have === null || have === "") && was !== undefined && was !== null && was !== "") out[f] = was;
  }
  return out;
}

export type Territory = { id: string; territory: string; available: boolean };

/** The territory availabilities to flip: every country on, but those left out. */
export const territoryChanges = (list: Territory[]): Territory[] =>
  list.filter((t) => t.available === LEFT_OUT.has(t.territory)).map((t) => ({ ...t, available: !LEFT_OUT.has(t.territory) }));

// ---- App Store Connect -------------------------------------------------------------------------------------------

const BASE = "https://api.appstoreconnect.apple.com";

async function call(method: string, path: string, body?: unknown): Promise<Json> {
  const res = await fetch(path.startsWith("http") ? path : `${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return {};
  const text = await res.text();
  if (!res.ok) throw new Error(`App Store Connect answered ${res.status} to ${method} ${(path.split("?")[0] ?? "").replace(BASE, "")}: ${text.slice(0, 1500)}`);
  return text === "" ? {} : (JSON.parse(text) as Json);
}
const get = (path: string) => call("GET", path);

/** Every page of a list. */
async function all(path: string): Promise<{ data: Resource[]; included: Resource[] }> {
  const data: Resource[] = [];
  const included: Resource[] = [];
  let next: string | undefined = path;
  while (next !== undefined) {
    const page = await get(next);
    data.push(...((page.data ?? []) as Resource[]));
    included.push(...(page.included ?? []));
    next = page.links?.next;
  }
  return { data, included };
}

const one = (json: Json): Resource | undefined => (Array.isArray(json.data) ? json.data[0] : (json.data ?? undefined));

const lines: string[] = [];
const say = (text: string) => {
  console.error(text);
  lines.push(text);
};
const flush = () => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n\n`);
};

async function app(): Promise<Resource> {
  const bundle = process.env.FLEETD_APP_ID || "sh.fleetd.app";
  const found = ((await get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}`)).data ?? []) as Resource[];
  const a = found.find((x) => x.attributes?.bundleId === bundle);
  if (!a) throw new Error(`App Store Connect has no app ${bundle}`);
  return a;
}

async function versions(appId: string): Promise<Version[]> {
  const { data } = await all(`/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=50&include=build`);
  return data.map(versionOf).sort((a, b) => b.createdDate.localeCompare(a.createdDate));
}

async function build(appId: string, number: string): Promise<{ id: string; version: string; processing: string; expired: boolean; encryption: unknown }> {
  const json = await get(`/v1/builds?filter[app]=${appId}&filter[version]=${encodeURIComponent(number)}&include=preReleaseVersion&limit=5`);
  const b = one(json);
  if (!b) throw new Error(`App Store Connect has no build ${number}`);
  const pre = b.relationships?.preReleaseVersion?.data;
  const preId = pre && !Array.isArray(pre) ? pre.id : "";
  const version = String((json.included ?? []).find((r) => r.type === "preReleaseVersions" && r.id === preId)?.attributes?.version ?? "");
  return { id: b.id, version, processing: String(b.attributes?.processingState ?? ""), expired: b.attributes?.expired === true, encryption: b.attributes?.usesNonExemptEncryption };
}

const localizations = async (versionId: string) => (await all(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`)).data;

async function reviewDetail(versionId: string): Promise<Resource | undefined> {
  try {
    return one(await get(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`));
  } catch (e) {
    if (String((e as Error).message).includes(" 404 ")) return undefined;
    throw e;
  }
}

async function territories(appId: string): Promise<Territory[] | undefined> {
  let availability: Resource | undefined;
  try {
    availability = one(await get(`/v1/apps/${appId}/appAvailabilityV2`));
  } catch (e) {
    say(`Countries couldn't be read: ${(e as Error).message}`);
    return undefined;
  }
  if (!availability) return undefined;
  const { data } = await all(`/v2/appAvailabilities/${availability.id}/territoryAvailabilities?limit=200&include=territory`);
  return data.map((r) => {
    const t = r.relationships?.territory?.data;
    return { id: r.id, territory: t && !Array.isArray(t) ? t.id : "", available: r.attributes?.available === true };
  });
}

/** The open (unsent) review submissions' items holding version `versionId`. */
export const itemsOf = (items: Resource[], versionId: string): Resource[] =>
  items.filter((i) => {
    const d = i.relationships?.appStoreVersion?.data;
    return d !== undefined && d !== null && !Array.isArray(d) && d.id === versionId;
  });

/** Takes version `versionId` out of every unsent review submission, and waits until it can be changed again. */
async function detach(appId: string, versionId: string): Promise<void> {
  const drafts = (await all(`/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW&limit=20`)).data;
  for (const sub of drafts) {
    const items = itemsOf((await all(`/v1/reviewSubmissions/${sub.id}/items?limit=50&include=appStoreVersion`)).data, versionId);
    for (const item of items) {
      await call("DELETE", `/v1/reviewSubmissionItems/${item.id}`);
      say(`Took the version out of unsent review submission ${sub.id}, to change it.`);
    }
  }
  for (let i = 0; i < 24; i++) {
    const state = (await versions(appId)).find((x) => x.id === versionId)?.state;
    if (state !== "READY_FOR_REVIEW") return;
    await Bun.sleep(5_000);
  }
  throw new Error("the version stayed READY_FOR_REVIEW after it was taken out of its unsent review submission, so it can't be changed");
}

/**
 * Which review details are filled, for the log and the job summary, never their values: the repo is public, so are a
 * run's log and summary, and the contact's name, phone and email, the demo sign-in and the notes stay out of them.
 * Only demoAccountRequired, a yes or no, shows.
 */
export const shown = (attrs: Record<string, unknown> | undefined) =>
  REVIEW_FIELDS.map((f) => {
    const v = attrs?.[f];
    if (v === undefined || v === null || v === "") return `${f}: (empty)`;
    return `${f}: ${f === "demoAccountRequired" ? String(v) : "(set)"}`;
  }).join("; ");

async function main(argv: string[]): Promise<number> {
  const [command, number] = argv;
  if ((command !== "check" && command !== "submit") || number === undefined || !/^\d+$/u.test(number)) {
    console.error("usage: app-store.ts check|submit <build number>");
    return 2;
  }
  const doing = command === "submit";
  const whatsNew = (process.env.WHATS_NEW ?? "").trim();
  if (doing && whatsNew === "") throw new Error("WHATS_NEW is empty: a version after the first needs its What's new");

  const a = await app();
  const list = await versions(a.id);
  say(`Versions:\n\n| Version | State | Release | Created |\n|---|---|---|---|\n${list.map((v) => `| ${v.versionString} | ${v.state} | ${v.releaseType} | ${v.createdDate.slice(0, 16)} |`).join("\n")}`);
  const was = live(list);

  const b = await build(a.id, number);
  say(`Build ${number}: version ${b.version}, processing ${b.processing}, expired ${b.expired}, usesNonExemptEncryption ${String(b.encryption)}`);
  if (b.processing !== "VALID" || b.expired) throw new Error(`build ${number} can't be submitted: processing ${b.processing}, expired ${b.expired}`);
  if (b.encryption !== false) throw new Error(`build ${number} doesn't say it uses no non-exempt encryption (${String(b.encryption)}): its Info.plist should set ITSAppUsesNonExemptEncryption to NO`);

  const already = pending(list);
  if (already !== undefined) {
    say(`Version ${already.versionString} is already ${already.state}${already.build ? ` (build id ${already.build})` : ""}: nothing to submit.`);
    flush();
    return already.versionString === b.version ? 0 : 1;
  }

  // The version.
  let v = editable(list);
  if (v === undefined) {
    say(`No version is being prepared: ${doing ? "making" : "submit would make"} ${b.version}.`);
    if (doing) {
      const made = one(
        await call("POST", "/v1/appStoreVersions", {
          data: {
            type: "appStoreVersions",
            attributes: { platform: "IOS", versionString: b.version, releaseType: "AFTER_APPROVAL" },
            relationships: { app: { data: { type: "apps", id: a.id } } },
          },
        }),
      );
      if (!made) throw new Error("App Store Connect made no version");
      v = versionOf(made);
    }
  } else {
    say(`Version being prepared: ${v.versionString} (${v.state}, release ${v.releaseType}).`);
  }

  if (v !== undefined && doing && v.state === "READY_FOR_REVIEW") {
    // Added to a review submission an earlier run didn't send: App Store Connect locks it there (409 on any change), so
    // take it out of that submission, wait until it can be changed again, and go on as for a fresh version.
    await detach(a.id, v.id);
  }

  if (v !== undefined && doing) {
    await call("PATCH", `/v1/appStoreVersions/${v.id}`, {
      data: { type: "appStoreVersions", id: v.id, attributes: { versionString: b.version, releaseType: "AFTER_APPROVAL" } },
    });
    await call("PATCH", `/v1/appStoreVersions/${v.id}/relationships/build`, { data: { type: "builds", id: b.id } });
    say(`Version ${b.version}: build ${number} attached, released by itself once approved.`);
  }

  // The listing, per language.
  const before = was ? await localizations(was.id) : [];
  const now = v ? await localizations(v.id) : [];
  for (const old of before.length > 0 ? before : now) {
    const locale = String(old.attributes?.locale ?? "");
    const cur = now.find((l) => l.attributes?.locale === locale);
    const fill = missing(LISTING_FIELDS, cur?.attributes, old.attributes);
    say(`Listing ${locale}: ${cur ? "present" : "missing"}; from the live version: ${Object.keys(fill).join(", ") || "nothing"}; What's new now: ${JSON.stringify(cur?.attributes?.whatsNew ?? null)}`);
    if (!doing || v === undefined) continue;
    const attributes = { ...fill, whatsNew };
    if (cur) {
      await call("PATCH", `/v1/appStoreVersionLocalizations/${cur.id}`, { data: { type: "appStoreVersionLocalizations", id: cur.id, attributes } });
    } else {
      await call("POST", "/v1/appStoreVersionLocalizations", {
        data: { type: "appStoreVersionLocalizations", attributes: { locale, ...attributes }, relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: v.id } } } },
      });
    }
  }
  if (doing) say(`What's new:\n\n${whatsNew.split("\n").map((l) => `    ${l}`).join("\n")}`);

  // Review details: the demo sign-in (D737) and notes, from the live version where missing.
  const oldDetail = was ? await reviewDetail(was.id) : undefined;
  const curDetail = v ? await reviewDetail(v.id) : undefined;
  const fillDetail = missing(REVIEW_FIELDS, curDetail?.attributes, oldDetail?.attributes);
  say(`Review details now: ${curDetail ? shown(curDetail.attributes) : "none"}. From the live version: ${Object.keys(fillDetail).join(", ") || "nothing"}.`);
  if (doing && v !== undefined && Object.keys(fillDetail).length > 0) {
    if (curDetail) {
      await call("PATCH", `/v1/appStoreReviewDetails/${curDetail.id}`, { data: { type: "appStoreReviewDetails", id: curDetail.id, attributes: fillDetail } });
    } else {
      await call("POST", "/v1/appStoreReviewDetails", {
        data: { type: "appStoreReviewDetails", attributes: fillDetail, relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: v.id } } } },
      });
    }
  }
  if (doing && v !== undefined) {
    const d = await reviewDetail(v.id);
    if (d?.attributes?.demoAccountRequired === true && (!d.attributes.demoAccountName || !d.attributes.demoAccountPassword)) {
      throw new Error("the review details need the demo sign-in, and the live version has none to copy");
    }
  }

  // Countries.
  const terr = await territories(a.id);
  if (terr !== undefined) {
    const flips = territoryChanges(terr);
    const off = terr.filter((t) => !t.available).map((t) => t.territory);
    say(`Countries: ${terr.length - off.length} of ${terr.length} on; off: ${off.join(", ") || "none"}. To change: ${flips.map((t) => `${t.territory} ${t.available ? "on" : "off"}`).join(", ") || "nothing"}.`);
    if (doing) {
      for (const t of flips) {
        await call("PATCH", `/v1/territoryAvailabilities/${t.id}`, { data: { type: "territoryAvailabilities", id: t.id, attributes: { available: t.available } } });
      }
    }
  }

  // Review.
  const open = (await all(`/v1/reviewSubmissions?filter[app]=${a.id}&filter[platform]=IOS&limit=20`)).data.filter((s) =>
    ["READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW", "UNRESOLVED_ISSUES"].includes(String(s.attributes?.state ?? "")),
  );
  say(`Open review submissions: ${open.map((s) => `${s.id} ${String(s.attributes?.state)}`).join(", ") || "none"}.`);
  if (!doing || v === undefined) {
    flush();
    return 0;
  }
  let sub = open.find((s) => s.attributes?.state === "READY_FOR_REVIEW");
  if (sub === undefined) {
    sub = one(await call("POST", "/v1/reviewSubmissions", { data: { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: a.id } } } } }));
    if (!sub) throw new Error("App Store Connect made no review submission");
  }
  const items = (await all(`/v1/reviewSubmissions/${sub.id}/items?limit=50&include=appStoreVersion`)).data;
  const has = itemsOf(items, v.id).length > 0;
  if (!has) {
    await call("POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: { reviewSubmission: { data: { type: "reviewSubmissions", id: sub.id } }, appStoreVersion: { data: { type: "appStoreVersions", id: v.id } } },
      },
    });
  }
  // Adding the version moves it to READY_FOR_REVIEW a moment later, and a submission sent before that is refused (409):
  // wait for it, then send, trying again a few times on a refusal while it settles.
  for (let i = 0; i < 24; i++) {
    const state = (await versions(a.id)).find((x) => x.id === v.id)?.state;
    if (state === "READY_FOR_REVIEW") break;
    await Bun.sleep(5_000);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await call("PATCH", `/v1/reviewSubmissions/${sub.id}`, { data: { type: "reviewSubmissions", id: sub.id, attributes: { submitted: true } } });
      break;
    } catch (e) {
      if (attempt >= 4 || !String((e as Error).message).includes(" 409 ")) throw e;
      say(`Submitting was refused (try ${attempt}), trying again in 15 s: ${(e as Error).message}`);
      await Bun.sleep(15_000);
    }
  }

  const after = (await versions(a.id)).find((x) => x.id === v.id);
  say(`Submitted: version ${b.version}, build ${number}, now ${after?.state ?? "unknown"}.`);
  flush();
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    say(`::error::${(e as Error).message}`);
    flush();
    process.exit(1);
  }
}
