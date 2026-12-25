import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { boxesOf, geminiKeyWords, keyFailed, sealEach, sealKey } from "./claude";
import { fromBase64, toBase64, utf8 } from "./bytes";
import { keyPairOf, openSealed } from "./seal";

const mine = keyPairOf(new Uint8Array(32).fill(3));
const box = toBase64(mine.publicKey);

describe("the phone's Claude key", () => {
  it("seals the key to each machine that takes secrets, never the agents' Mac, so only that machine opens it", () => {
    const boxes = boxesOf([
      { machineId: "devbox", boxPubKey: box },
      { machineId: "mac", boxPubKey: box, agentsMac: true },
      { machineId: "old" },
      { machineId: "hosted", boxPubKey: box },
    ]);
    expect(boxes.map((b) => b.machineId)).toEqual(["devbox", "hosted"]);
    const sealed = sealEach("sk-ant-api03-standin", boxes, (n) => nacl.randomBytes(n));
    expect(sealed.map((s) => s.machineId)).toEqual(["devbox", "hosted"]);
    expect(utf8(openSealed(fromBase64(sealed[0]!.sealed)!, mine)!)).toBe("sk-ant-api03-standin");
    expect(JSON.stringify(sealed)).not.toContain("sk-ant");
  });

  it("says on its page why the provider refuses it, until it answers again", () => {
    const at = "2026-12-24T10:00:00Z";
    expect(keyFailed({ lastTest: { at, machineId: "devbox", ok: false, error: "Claude key is out of credit" } })).toBe("Not working: Claude key is out of credit");
    expect(keyFailed({ lastTest: { at, machineId: "devbox", ok: true } })).toBeUndefined();
    expect(keyFailed(undefined)).toBeUndefined();
    const gemini = { sealedOn: [], updatedAt: at };
    expect(geminiKeyWords({ ...gemini, lastTest: { at, machineId: "devbox", ok: false, error: "Gemini key was refused" } }).value).toBe("Failed");
    expect(geminiKeyWords({ ...gemini, lastTest: { at, machineId: "devbox", ok: true } }).value).toBe("Set");
  });
});

describe("the key a secret is sealed to", () => {
  const machines = [{ machineId: "devbox", boxPubKey: box }, { machineId: "old" }];

  it("is the workspace's when the request names it, else its own machine's, as on the desktop", () => {
    expect(sealKey({ sink: "env:devbox:/srv/shop/.env", sealTo: "workspace-key" }, machines)).toBe("workspace-key");
    for (const sink of ["env:devbox:/srv/shop/.env", "file:devbox:/srv/shop/.token", "order:devbox:W7", "fill:devbox:B1"]) expect(sealKey({ sink }, machines)).toBe(box);
  });

  it("is none where the machine gives none, or isn't there", () => {
    expect(sealKey({ sink: "env:old:/srv/.env" }, machines)).toBeUndefined();
    expect(sealKey({ sink: "env:gone:/srv/.env" }, machines)).toBeUndefined();
    expect(sealKey({ sink: "env:shop" }, machines)).toBeUndefined();
  });
});
