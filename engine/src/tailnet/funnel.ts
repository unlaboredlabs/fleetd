import { isIP } from "node:net";
import { checked, type FetchSeam, v6Bytes } from "../artifacts/fetch.ts";
import { dnsName } from "./public_dns.ts";

export async function funnelAnswer(seam: FetchSeam, host: string, type: number): Promise<Uint8Array> {
  const name = dnsName(host);
  const labels = name.split(".");
  if (!Number.isInteger(type) || type < 1 || type > 65535) throw new Error("Invalid DNS question");
  const question = Buffer.concat(labels.map((label) => Buffer.from(String.fromCharCode(label.length) + label, "ascii")));
  const header = Buffer.from([0, 0, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0]);
  const tail = Buffer.from([0, type >> 8, type & 255, 0, 1]);
  const answers: Buffer[] = [];
  if (type === 1 || type === 28) {
    for (const address of await checked(seam, name)) {
      if (isIP(address) !== (type === 1 ? 4 : 6)) continue;
      const bytes = type === 1 ? address.split(".").map(Number) : v6Bytes(address);
      if (!bytes) throw new Error("Invalid DNS address");
      answers.push(Buffer.from([0xc0, 12, 0, type, 0, 1, 0, 0, 0, 0, 0, bytes.length, ...bytes]));
      if (answers.length === 8) break;
    }
  }
  header.writeUInt16BE(answers.length, 6);
  return Buffer.concat([header, question, tail, ...answers]);
}
