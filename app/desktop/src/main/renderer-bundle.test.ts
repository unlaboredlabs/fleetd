import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contractOf, pack, parsePayload, sha256, signManifest, signWithdrawn, unpack, verifyManifest, verifyWithdrawn, type Payload, type Withdrawn } from "./renderer-bundle";

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const ours = pair();

const html = ["index.html", Buffer.from("<html></html>")] as const;
const entries = [html, ["assets/index-abc123.js", Buffer.from("console.log(1)")] as const];
const archive = pack(entries);
const payload: Payload = {
  version: "0.9.233+20261209.abcdef0",
  contract: "a".repeat(64),
  file: "renderer-0.9.233-0123456789abcdef.bin",
  sha256: sha256(archive),
  size: archive.length,
  files: Object.fromEntries(entries.map(([path, data]) => [path, sha256(data)])),
};

describe("a renderer bundle's signature", () => {
  it("passes with the key the app holds the certificate of", () => {
    expect(verifyManifest(signManifest(payload, ours.key), ours.cert)).toEqual(payload);
  });

  it("fails for a payload changed after signing, another key, or a signature made for the phone", () => {
    const signed = signManifest(payload, ours.key);
    const changed = { ...signed, payload: signed.payload.replace(payload.contract, "b".repeat(64)) };
    expect(verifyManifest(changed, ours.cert)).toBeNull();
    expect(verifyManifest(signManifest(payload, pair().key), ours.cert)).toBeNull();
    // The phone's update key signs its own manifests without the desktop prefix: such a signature never passes here.
    const phone = { payload: signed.payload, signature: sign("sha256", Buffer.from(signed.payload), ours.key).toString("base64") };
    expect(verifyManifest(phone, ours.cert)).toBeNull();
    expect(verifyManifest({ payload: signed.payload }, ours.cert)).toBeNull();
    expect(verifyManifest(null, ours.cert)).toBeNull();
  });

  it("fails for a signed payload that names a path outside the page", () => {
    const escaping = { ...payload, files: { ...payload.files, "../main/index.js": "c".repeat(64) } };
    expect(verifyManifest(signManifest(escaping, ours.key), ours.cert)).toBeNull();
  });
});

describe("a sequenced page", () => {
  const sequenced = { ...payload, generation: 7, commit: "f".repeat(40), electron: "39.2.1" };

  it("carries its generation, commit and Electron signed with the rest, and an older reader's fields unchanged", () => {
    expect(verifyManifest(signManifest(sequenced, ours.key), ours.cert)).toEqual(sequenced);
    // A reader that predates the fields reads the same version, contract, archive and files.
    const { generation: _g, commit: _c, electron: _e, ...older } = parsePayload(JSON.stringify(sequenced)) ?? {};
    expect(older).toEqual(payload);
  });

  it("is refused with any of its fields missing or wrong, never read as an unsequenced page", () => {
    for (const bad of [
      { ...payload, generation: 7 },
      { ...sequenced, generation: 0 },
      { ...sequenced, generation: 1.5 },
      { ...sequenced, generation: "7" },
      { ...sequenced, commit: "f".repeat(7) },
      { ...sequenced, electron: "latest" },
      { ...payload, electron: "39.2.1" },
    ])
      expect(parsePayload(JSON.stringify(bad))).toBeNull();
  });
});

describe("a withdrawal list", () => {
  const list = { withdrawn: ["e".repeat(64)], floor: 9 };

  it("passes signed under its own prefix, and a page's signature never passes for it, nor the other way", () => {
    expect(verifyWithdrawn(signWithdrawn(list, ours.key), ours.cert)).toEqual(list);
    expect(verifyWithdrawn(signWithdrawn(list, pair().key), ours.cert)).toBeNull();
    // The same key signs both: the prefixes keep a page from passing as a withdrawal, and a withdrawal as a page.
    const page = signManifest(payload, ours.key);
    expect(verifyWithdrawn(page, ours.cert)).toBeNull();
    // A page's own text, signed under the withdrawal prefix, isn't a page.
    expect(verifyManifest(signWithdrawn(payload as unknown as Withdrawn, ours.key), ours.cert)).toBeNull();
    expect(verifyWithdrawn(signWithdrawn({ withdrawn: ["not hex"], floor: 1 }, ours.key), ours.cert)).toBeNull();
    expect(verifyWithdrawn(signWithdrawn({ withdrawn: [], floor: -1 }, ours.key), ours.cert)).toBeNull();
  });
});

describe("a renderer archive", () => {
  it("unpacks to exactly the signed files", () => {
    const out = unpack(archive, payload.files);
    expect(out instanceof Map ? [...out.keys()] : out).toEqual(["index.html", "assets/index-abc123.js"]);
  });

  it("is refused with a file changed, missing or not in the signed list", () => {
    const changed = pack([html, ["assets/index-abc123.js", Buffer.from("steal()")]]);
    expect(unpack(changed, payload.files)).toBeInstanceOf(Error);
    expect(unpack(pack([html]), payload.files)).toBeInstanceOf(Error);
    expect(unpack(pack([...entries, ["extra.js", Buffer.from("x")]]), payload.files)).toBeInstanceOf(Error);
    expect(unpack(Buffer.from("not gzip"), payload.files)).toBeInstanceOf(Error);
  });
});

describe("the IPC contract", () => {
  it("changes with main's or the preload's code, not with the page or a licence file", () => {
    const root = mkdtempSync(join(tmpdir(), "contract-"));
    const write = (path: string, text: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("main/index.js", "main()");
    write("preload/index.cjs", "bridge()");
    write("main/licenses.md", "MIT");
    const dirs = { main: join(root, "main"), preload: join(root, "preload") };
    const before = contractOf(dirs);
    write("renderer/index.html", "<html>new</html>");
    write("main/licenses.md", "MIT, more");
    expect(contractOf(dirs)).toBe(before);
    write("preload/index.cjs", "bridge(newChannel)");
    expect(contractOf(dirs)).not.toBe(before);
  });
});
