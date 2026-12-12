import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { appEnv } from "./app.ts";
import {
  APP_OWN,
  failedBackToOwn,
  isPage,
  judge,
  judgeDraft,
  labEnv,
  pageIn,
  paintedOf,
  publish,
  recoveries,
  rollbacks,
  serveFeed,
  signerEnv,
  stage,
  stored,
  withdraw,
} from "./hot-lab-kit.ts";
import { contractOf, unpack, verifyManifest, verifyWithdrawn } from "../src/main/renderer-bundle.ts";
import { keyOf } from "../src/main/renderer-store.ts";

// The lab's own pieces, on a small stand-in build: no Electron, no app, nothing but loopback.
const desktopDir = path.resolve(import.meta.dirname, "..");
const work = mkdtempSync(path.join(tmpdir(), "fleetd-hot-lab-kit-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const built = path.join(work, "out");
for (const [file, text] of [
  ["main/index.js", "export const main = 1;\n"],
  ["preload/index.cjs", "exports.preload = 1;\n"],
  ["renderer/index.html", `<!doctype html>\n<html>\n  <head>\n    <title>fleetd</title>\n    <script type="module" crossorigin src="./assets/index-app.js"></script>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n`],
  ["renderer/assets/index-app.js", "console.log('the app');\n"],
] as const) {
  mkdirSync(path.dirname(path.join(built, file)), { recursive: true });
  writeFileSync(path.join(built, file), text);
}
const key = (): { privateKeyPem: string; cert: string } => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const lab = key();
const signer = { desktopDir, work, privateKeyPem: lab.privateKeyPem };
const A = stage({ ...signer, built, version: "0.0.1+lab-good", generation: 1, commit: "a".repeat(40) });
const B = stage({ ...signer, built, version: "0.0.2+lab-broken", generation: 2, commit: "a".repeat(40), broken: true });

/** A staged page as the app would take it: its signed renderer.json checked with `cert`, its archive unpacked. */
const opened = (dir: string, cert: string) => {
  const payload = verifyManifest(JSON.parse(readFileSync(path.join(dir, "renderer.json"), "utf8")), cert);
  if (payload === null) return null;
  const files = unpack(readFileSync(path.join(dir, payload.file)), payload.files);
  if (files instanceof Error) throw files;
  return { payload, text: (name: string) => files.get(name)?.toString("utf8") };
};

describe("the lab's staged pages", () => {
  it("are signed with the lab's key alone, sequenced, and compatible with the build they came from", () => {
    const a = opened(A.dir, lab.cert);
    expect(a?.payload).toMatchObject({ version: A.version, generation: 1, sha256: A.sha256, contract: contractOf({ main: path.join(built, "main"), preload: path.join(built, "preload") }) });
    expect(opened(B.dir, lab.cert)?.payload).toMatchObject({ version: B.version, generation: 2, sha256: B.sha256 });
    // Another key (the release's, any other) doesn't take them.
    expect(opened(A.dir, key().cert)).toBeNull();
  });

  it("carry their version in both marks, and only the broken one loads a throwing module, after the app's own", () => {
    const a = opened(A.dir, lab.cert);
    const b = opened(B.dir, lab.cert);
    expect(a?.text("index.html")).toContain(`<meta name="fleetd-lab-page" content="${A.version}" />`);
    expect(a?.text("assets/lab-0.0.1_lab-good.css")).toContain(`--fleetd-lab-page: "${A.version}"`);
    expect(a?.text("index.html")).not.toContain("lab-broken.js");
    expect(a?.text("assets/lab-broken.js")).toBeUndefined();
    const index = b?.text("index.html") ?? "";
    expect(index).toContain(`content="${B.version}"`);
    expect(b?.text("assets/lab-0.0.2_lab-broken.css")).toContain(`"${B.version}"`);
    expect(index.indexOf("lab-broken.js")).toBeGreaterThan(index.indexOf("index-app.js"));
    expect(b?.text("assets/lab-broken.js")).toMatch(/^throw /u);
    // The build staged from is left as it was.
    expect(readFileSync(path.join(built, "renderer", "index.html"), "utf8")).not.toContain("fleetd-lab-page");
  });

  it("are signed by the release's script with nothing of the lab's environment but PATH and the key", () => {
    expect(Object.keys(signerEnv("k")).sort()).toEqual(["PATH", "UPDATES_PRIVATE_KEY_PEM"]);
  });
});

describe("the lab's feed", () => {
  it("serves only what was published, by bare name, on loopback, counting bytes; offline, nothing answers", async () => {
    const dir = path.join(work, "feed");
    mkdirSync(dir);
    writeFileSync(path.join(work, "outside.txt"), "not the feed's");
    const feed = await serveFeed(dir);
    expect(new URL(feed.url).hostname).toBe("127.0.0.1");
    expect((await fetch(`${feed.url}/renderer.json`)).status).toBe(404);
    publish(A, dir);
    const body = await (await fetch(`${feed.url}/renderer.json`)).text();
    expect(opened(dir, lab.cert)?.payload.version).toBe(A.version);
    expect(feed.served()).toBe(Buffer.byteLength(body));
    expect((await fetch(`${feed.url}/payload.json`)).status).toBe(404);
    expect((await fetch(`${feed.url}/%2e%2e/outside.txt`)).status).toBe(404);
    expect((await fetch(`${feed.url}/..%2foutside.txt`)).status).toBe(404);
    withdraw(signer, dir, [A]);
    const list = verifyWithdrawn(JSON.parse(await (await fetch(`${feed.url}/renderer-withdrawn.json`)).text()), lab.cert);
    expect(list).toEqual({ withdrawn: [A.sha256], floor: 0 });
    await feed.close();
    await expect(fetch(`${feed.url}/renderer.json`)).rejects.toThrow();
  });
});

describe("the app's environment in the lab", () => {
  it("is its own state, the lab's certificate and loopback feed, and none of ours but what Electron needs", () => {
    const secret = "FLEETD_LAB_KIT_SECRET";
    vi.stubEnv(secret, "never passed");
    try {
      const state = path.join(work, "state");
      const env = appEnv(state, labEnv(path.join(work, "cert.pem"), "http://127.0.0.1:4321"));
      expect(env).toMatchObject({ FLEETD_HOME: path.join(state, "fleetd"), FLEETD_HOT_LAB_CERT: path.join(work, "cert.pem"), FLEETD_BASE_URL: "http://127.0.0.1:4321", FLEETD_FIXTURE: "sessions-preview" });
      const ours = ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "LANG"];
      expect(Object.keys(env).filter((k) => !k.startsWith("FLEETD_") && !ours.includes(k))).toEqual([]);
      expect(env[secret]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("how the lab judges a window", () => {
  const good = { painted: A.version, reloaded: false, blank: false, text: "storefront · Draft kept" };
  it("passes a window that painted what was expected, untouched, with text", () => {
    expect(judge("2", "chat", good, A.version)).toEqual([]);
    expect(judge("2", "chat", { ...good, painted: APP_OWN }, APP_OWN)).toEqual([]);
  });

  it("fails a reload, a blank or textless window, a wrong page and a mixed one", () => {
    expect(judge("2", "chat", { ...good, reloaded: true }, A.version)).toEqual(["2: chat reloaded on its own"]);
    expect(judge("2", "chat", { ...good, blank: true, text: "" }, A.version)).toEqual(["2: chat is blank"]);
    expect(judge("2", "chat", { ...good, text: "" }, A.version)).toEqual(["2: chat shows no text"]);
    expect(judge("6", "next", good, APP_OWN)).toEqual([`6: next painted ${A.version}, not ${APP_OWN}`]);
    expect(judge("4", "main", { ...good, painted: paintedOf(A.version, `"${B.version}"`) }, A.version)).toEqual([`4: main painted mixed: ${A.version} / ${B.version}, not ${A.version}`]);
  });

  it("reads a page by both marks: the same, the app's own for neither, mixed for one or two that differ", () => {
    expect(paintedOf(A.version, ` "${A.version}"`)).toBe(A.version);
    expect(paintedOf(null, "")).toBe(APP_OWN);
    expect(paintedOf(A.version, "")).toBe(`mixed: ${A.version} / ${APP_OWN}`);
    expect(paintedOf(null, `"${A.version}"`)).toBe(`mixed: ${APP_OWN} / ${A.version}`);
  });

  it("fails a draft changed, lost or off screen", () => {
    expect(judgeDraft("4", "Draft", "Draft", true)).toEqual([]);
    expect(judgeDraft("4", "Draft", "", true)).toEqual(['4: the draft reads ""']);
    expect(judgeDraft("4", "Draft", "DraftDraft", true)).toEqual(['4: the draft reads "DraftDraft"']);
    expect(judgeDraft("4", "Draft", "Draft", false)).toEqual(["4: the draft isn't on screen"]);
  });
});

describe("what the lab reads of the app", () => {
  it("knows a page's store key, and no other's", () => {
    const payload = opened(A.dir, lab.cert)?.payload;
    if (payload === undefined) throw new Error("A doesn't open");
    expect(isPage(keyOf(payload), A)).toBe(true);
    expect(isPage(keyOf(payload), B)).toBe(false);
    expect(isPage(null, A)).toBe(false);
  });

  it("reads the app's lines about a page by its exact version", () => {
    // renderer-hot.ts's own words.
    const inLine = `The window page ${A.version} is in; new windows and the next launch load it, open ones keep theirs`;
    const back = (v: string) => `The window page ${v} logged an error; back to the app's own page, and ${v} won't be taken again`;
    expect(pageIn(A.version).test(inLine)).toBe(true);
    expect(pageIn(A.version).test(inLine.replace("+", "x"))).toBe(false);
    expect(failedBackToOwn(B.version).test(back(B.version))).toBe(true);
    expect(failedBackToOwn(B.version).test(back(A.version))).toBe(false);
    const log = ["t1 x: " + inLine, "t2 x: " + back(B.version), "t3 x: " + back(A.version)].join("\n");
    expect(rollbacks(log, A.version)).toEqual(["t3 x: " + back(A.version)]);
    expect(rollbacks(log, "0.0.1")).toEqual([]);
  });

  it("reads every window the app loaded again on its own, and nothing else", () => {
    // recovery.ts's own words.
    const died = "The window's page died (crashed, exit code 133); reloading it";
    const failed = "The window's page didn't load (ERR_FAILED, -2); reloading it";
    const hung = "The window's page stopped responding";
    const log = ["t1 x: " + died, "t2 x: The window page 1.0.0 is in", "t3 x: " + failed, "t4 x: " + hung, "t5 x: The window's page finished"].join("\n");
    expect(recoveries(log)).toEqual(["t1 x: " + died, "t3 x: " + failed, "t4 x: " + hung]);
    expect(recoveries("")).toEqual([]);
  });

  it("waits on the store's state.json, woken by its writes", async () => {
    const store = path.join(work, "store");
    const confirmed = stored(store, (s) => isPage(s.active, A) && s.confirmed, "A confirmed", 10_000);
    writeFileSync(path.join(store, "state.json"), "{ half written");
    writeFileSync(path.join(store, "state.json"), JSON.stringify({ active: `x-${A.sha256.slice(0, 16)}`, confirmed: true, revoked: [] }));
    await expect(confirmed).resolves.toBeUndefined();
  });
});
