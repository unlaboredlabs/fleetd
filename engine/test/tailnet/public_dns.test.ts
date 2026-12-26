import { expect, spyOn, test } from "bun:test";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { checked } from "../../src/artifacts/fetch.ts";

test("a public A-only Funnel resolves through Bun's DNS resolver, but empty answers and lookup failures are refused", async () => {
  const server = createSocket("udp4");
  await new Promise<void>((ready) => server.bind(0, "127.0.0.1", ready));
  const address = `127.0.0.1:${server.address().port}`;
  let answer = true;
  let fail = false;
  server.on("message", (question, peer) => {
    const end = question.indexOf(0, 12) + 5;
    const ipv4 = question.readUInt16BE(end - 4) === 1;
    const reply = Buffer.from(question.subarray(0, end));
    reply.writeUInt16BE(!ipv4 && fail ? 0x8182 : 0x8180, 2);
    reply.writeUInt16BE(ipv4 && answer ? 1 : 0, 6);
    reply.writeUInt16BE(0, 10);
    const record = Buffer.from([192, 12, 0, 1, 0, 1, 0, 0, 0, 10, 0, 4, 93, 184, 216, 34]);
    server.send(ipv4 && answer ? Buffer.concat([reply, record]) : reply, peer.port, peer.address);
  });
  const setServers = Resolver.prototype.setServers;
  const servers = spyOn(Resolver.prototype, "setServers").mockImplementation(function (this: Resolver) {
    setServers.call(this, [address]);
  });
  const resolve = () => checked({}, "gateway.external.ts.net");
  try {
    expect(await resolve()).toEqual(["93.184.216.34"]);
    answer = false;
    await expect(resolve()).rejects.toThrow("doesn't resolve");
    answer = true;
    fail = true;
    await expect(resolve()).rejects.toThrow("doesn't resolve");
  } finally {
    servers.mockRestore();
    server.close();
  }
});
