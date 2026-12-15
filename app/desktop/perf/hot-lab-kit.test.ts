import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { appEnv } from "./app.ts";
import { labEnv, publish, serveFeed, signerEnv, stage, withdraw } from "./hot-lab-kit.ts";
import { unpack, verifyManifest, verifyWithdrawn } from "../src/main/renderer-bundle.ts";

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

/** A staged page as the app would take it: its signed renderer.json checked with `cert`, its archive unpacked. */
const opened = (dir: string, cert: string) => {
  const payload = verifyManifest(JSON.parse(readFileSync(path.join(dir, "renderer.json"), "utf8")), cert);
  if (payload === null) return null;
  const files = unpack(readFileSync(path.join(dir, payload.file)), payload.files);
  if (files instanceof Error) throw files;
  return { payload, text: (name: string) => files.get(name)?.toString("utf8") };
};

describe("the lab's staged pages", () => {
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
