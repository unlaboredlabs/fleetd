import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { boxesOf, claudeShown, sealEach } from "./claude";
import { fromBase64, toBase64, utf8 } from "./bytes";
import { keyPairOf, openSealed } from "./seal";

const mine = keyPairOf(new Uint8Array(32).fill(3));
const box = toBase64(mine.publicKey);

describe("the phone's Claude row", () => {
  it("shows for admins only", () => {
    expect(claudeShown(true)).toBe(true);
    expect(claudeShown(false)).toBe(false);
    expect(claudeShown(undefined)).toBe(false);
  });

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
});
