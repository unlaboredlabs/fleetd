import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { signManifest } from "./renderer-bundle";
import { buildStamp, manifestName, pack, parseWebPayload, sha256, signWebManifest, verifyWebManifest, webContractOf, type WebPayload } from "./web-bundle";

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const ours = pair();

const entries = [["index.html", Buffer.from("<html></html>")], ["assets/index-abc123.js", Buffer.from("console.log(1)")]] as const;
const archive = pack(entries);
const payload: WebPayload = {
  commit: "45d5a623c4".padEnd(40, "0"),
  at: 1765479612,
  contract: "c".repeat(64),
  file: "web-45d5a62-0123456789abcdef.bin",
  sha256: sha256(archive),
  size: archive.length,
  files: Object.fromEntries(entries.map(([path, data]) => [path, sha256(data)])),
};

describe("a web bundle's manifest", () => {
  it("passes with the key the cloud holds the certificate of", () => {
    expect(verifyWebManifest(signWebManifest(payload, ours.key), ours.cert)).toEqual(payload);
  });

  it("fails changed, by another key, or signed as a desktop renderer", () => {
    const signed = signWebManifest(payload, ours.key);
    expect(verifyWebManifest({ ...signed, payload: signed.payload.replace(payload.contract, "d".repeat(64)) }, ours.cert)).toBeNull();
    expect(verifyWebManifest(signWebManifest(payload, pair().key), ours.cert)).toBeNull();
    // The desktop renderer's signature, by the same key over the same text, never passes as a web bundle's.
    const renderer = signManifest({ ...payload, version: "0.9.340" } as never, ours.key);
    expect(verifyWebManifest({ payload: signed.payload, signature: renderer.signature }, ours.cert)).toBeNull();
    expect(verifyWebManifest(null, ours.cert)).toBeNull();
  });

  it("refuses a payload naming a path outside the bundle, no index, or fields out of form", () => {
    const parse = (p: object) => parseWebPayload(JSON.stringify({ ...payload, ...p }));
    expect(parse({})).toEqual(payload);
    expect(parse({ files: { ...payload.files, "../server.js": "e".repeat(64) } })).toBeNull();
    expect(parse({ files: { "assets/a.js": "e".repeat(64) } })).toBeNull();
    expect(parse({ commit: "45d5a62" })).toBeNull();
    expect(parse({ at: 0 })).toBeNull();
    expect(parse({ file: "renderer-0.9.1-0123456789abcdef.bin" })).toBeNull();
    expect(parseWebPayload("not json")).toBeNull();
  });

  it("is named by its contract, and stamps its build as the page reads it", () => {
    expect(manifestName(payload.contract)).toBe(`web-${"c".repeat(64)}.json`);
    expect(buildStamp(payload)).toBe(`1765479612.${payload.commit}`);
  });
});

describe("webContractOf", () => {
  const tree = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "web-contract-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  };
  const base = { "src/shared/contracts/hub.ts": "export type A = 1;", "src/web/session.ts": "export const s = 1;", "src/renderer/App.tsx": "x" };

  it("is the same for the same contract files whatever else changed: a screen, a test", () => {
    const a = webContractOf(tree(base));
    expect(webContractOf(tree({ ...base, "src/renderer/App.tsx": "y", "src/web/session.test.ts": "t", "src/web/__snapshots__/a.snap": "s" }))).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("changes with a contract's or the web shell's file, added, changed or moved", () => {
    const a = webContractOf(tree(base));
    expect(webContractOf(tree({ ...base, "src/shared/contracts/hub.ts": "export type A = 2;" }))).not.toBe(a);
    expect(webContractOf(tree({ ...base, "src/web/sw.js": "" }))).not.toBe(a);
    const { "src/web/session.ts": moved, ...rest } = base;
    expect(webContractOf(tree({ ...rest, "src/web/sessions.ts": moved }))).not.toBe(a);
  });
});
