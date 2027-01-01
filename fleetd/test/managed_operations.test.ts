import { expect, test } from "bun:test";
import { Operations } from "../src/managed/driver/operations.ts";
import { type Driverward, serviceward, type Serviceward } from "../src/shared/managed/driver.ts";
import { encode, Reader } from "../src/shared/managed/wire.ts";
import { link, type Faults } from "./fake-managed.ts";

function connect(ops: Operations, faults?: Faults) {
  const [driver, service] = link(faults);
  const reader = new Reader(serviceward);
  const sent: Serviceward[] = [];
  const send = <M extends Driverward>(m: M, s = "") => service.send(encode(m, Buffer.from(s)));
  service.listen({
    bytes(chunk) {
      for (const { message } of reader.push(chunk)) sent.push(message);
    },
    closed() {},
  });
  ops.connect(driver);
  return { sent, send, close: service.close };
}

const shell = { argv: ["bash", "-c", "cat"], cwd: "/work", env: {}, input: true, merge: false, secrets: [] };

test("a reconnect joins one operation, resumes each pipe and repeats only unconfirmed controls", async () => {
  const ops = new Operations();
  const first = connect(ops);
  first.send({ t: "ready", holder: 1, length: 0 });
  let printed = "";
  const pipe = ops.begin(shell, (_, b) => { printed += Buffer.from(b); });
  const start = first.sent.at(-1)!;
  if (start.t !== "begin") throw new Error("no begin");
  const { op } = start;
  first.send({ t: "output", op, fd: 2, at: 0 }, "ab");
  const wrote = pipe.write(Buffer.from("cat"), true);
  pipe.resize(42, 24);
  pipe.signal("SIGINT");
  expect(first.sent.map(m => m.t)).toEqual(["hello", "begin"]);
  first.send({ t: "taken", op, input: 0, closed: false, seq: 0 });
  expect(first.sent.map(m => m.t)).toEqual(["hello", "begin", "input", "resize", "signal"]);
  first.close();
  const second = connect(ops);
  expect(second.sent).toMatchObject([{ t: "hello", have: 0 }]);
  second.send({ t: "ready", holder: 1, length: 0 });
  expect(second.sent.at(-1)).toEqual({ t: "follow", op, from: [0, 2] });
  second.send({ t: "taken", op, input: 3, closed: true, seq: 1 });
  await wrote;
  expect(second.sent.slice(2)).toEqual([{ t: "signal", op, seq: 2, name: "SIGINT" }]);
  const end = { t: "end", op, result: { how: "exit", code: 0 }, output: [0, 4] } satisfies Driverward;
  second.send(end);
  expect(second.sent.at(-1)).toEqual({ t: "follow", op, from: [0, 2] });
  second.send({ t: "output", op, fd: 2, at: 1 }, "bcd");
  second.send(end);
  expect(await pipe.end).toEqual(end);
  expect(printed).toBe("abcd");
  expect(second.sent.at(-1)).toEqual({ t: "saved", op });
});

for (const how of ["Stop", "SIGTERM", "SIGKILL"]) for (const lost of [false, true]) test(`${how} reaches a pending command before it has taken input${lost ? ", even if its begin was lost" : ""}`, async () => {
  const ops = new Operations();
  const service = connect(ops);
  service.send({ t: "ready", holder: 1, length: 0 });
  const pipe = ops.begin(shell, () => {});
  const begin = service.sent.at(-1)!;
  if (begin.t !== "begin") throw new Error("no command");
  const stopping = how === "Stop" ? ops.stop(false) : pipe.signal(how);
  expect(service.sent.at(-1)).toMatchObject({ t: "follow", op: begin.op, interrupted: true });
  if (lost) {
    service.close();
    const next = connect(ops);
    next.send({ t: "ready", holder: 1, length: 0 });
    expect(next.sent.at(-1)).toEqual(service.sent.at(-1));
    next.send({ t: "unknown", op: begin.op });
    expect(next.sent.map(m => m.t)).toEqual(["hello", "follow"]);
  } else service.send({ t: "end", op: begin.op, result: { how: "not run", why: "Stopped before it began." }, output: [0, 0] });
  await stopping;
  expect(await pipe.cancelled).toBe(true);
  expect((await pipe.end).result.how).toBe("not run");
});

test("a start that crossed the timeout still gets the signal", async () => {
  const ops = new Operations();
  const service = connect(ops);
  service.send({ t: "ready", holder: 1, length: 0 });
  const pipe = ops.begin(shell, () => {});
  const start = service.sent.at(-1)!;
  if (start.t !== "begin") throw new Error("no command");
  const { op } = start;
  pipe.signal("SIGTERM");
  service.send({ t: "taken", op, input: 0, closed: false, seq: 0 });
  expect(await pipe.cancelled).toBe(false);
  expect(service.sent.slice(2)).toEqual([
    { t: "follow", op, from: [0, 0], interrupted: true },
    { t: "signal", op, name: "SIGTERM", seq: 1 },
  ]);
  service.send({ t: "end", op, output: [0, 0], result: { how: "signal", signal: "SIGTERM" } });
  expect((await pipe.end).result).toEqual({ how: "signal", signal: "SIGTERM" });
});

test("Stop marks a pending follow without waiting for taken after reconnect", async () => {
  const ops = new Operations();
  const first = connect(ops);
  first.send({ t: "ready", holder: 1, length: 0 });
  ops.begin(shell, () => {});
  const start = first.sent.at(-1)!;
  if (start.t !== "begin") throw new Error("no command");
  const { op } = start;
  first.send({ t: "taken", op, input: 0, closed: false, seq: 0 });
  first.send({ t: "output", op, fd: 1, at: 0 }, "done");
  first.close();
  const next = connect(ops);
  next.send({ t: "ready", holder: 1, length: 0 });
  const stopping = ops.stop(false);
  expect(next.sent.slice(1)).toEqual([
    { t: "follow", op, from: [4, 0] },
    { t: "follow", op, from: [4, 0], interrupted: true },
  ]);
  next.send({ t: "end", op, output: [4, 0], result: { how: "exit", code: 0 } });
  await stopping;
});

test("losing the answer to a conversation replacement repeats it from the same byte", async () => {
  const ops = new Operations();
  const first = connect(ops, (m) => m.t === "talked" ? "cut" : undefined);
  first.send({ t: "talk", at: 0 }, "A\nB\n");
  first.send({ t: "ready", holder: 1, length: 4, notice: "check files" });
  expect(await ops.restore()).toEqual({ bytes: Buffer.from("A\nB\n"), notice: "check files" });
  const saved = ops.talk(2, Buffer.from("C\n"), true);
  first.send({ t: "talked", length: 4 });
  const second = connect(ops);
  expect(second.sent[0]).toMatchObject({ t: "hello", have: 2 });
  second.send({ t: "talk", at: 2 }, "C\n");
  second.send({ t: "ready", holder: 1, length: 4 });
  expect(second.sent.at(-1)).toEqual(first.sent.at(-1));
  second.send({ t: "talked", length: 4 });
  await saved;
});

for (const cut of ["after output", "inside end"]) {
  test(`losing a link ${cut} waits for the recorded result and never starts another command`, async () => {
    const ops = new Operations();
    const first = connect(ops, m => m.t === "end" ? "cut" : undefined);
    first.send({ t: "ready", holder: 1, length: 0 });
    const run = ops.begin(shell, () => {});
    const start = first.sent.at(-1)!;
    if (start.t !== "begin") throw new Error("no begin");
    const { op } = start;
    first.send({ t: "output", op, fd: 1, at: 0 }, "done");
    if (cut === "inside end") first.send({ t: "end", op, output: [4, 0], result: { how: "exit", code: 0 } });
    else first.close();
    const next = connect(ops);
    next.send({ t: "ready", holder: 1, length: 0 });
    expect(next.sent.slice(1)).toEqual([{ t: "follow", op, from: [4, 0] }]);
    next.send({ t: "end", op, output: [4, 0], result: { how: "unknown" } });
    expect((await run.end).result).toEqual({ how: "unknown" });
    expect(next.sent.at(-1)).toEqual({ t: "saved", op });
  });
}

test("interrupting a turn leaves its tool server open until shutdown", async () => {
  const ops = new Operations();
  const service = connect(ops);
  service.send({ t: "ready", holder: 1, length: 0 });
  ops.begin({ ...shell, by: "program" }, () => {});
  const start = service.sent.at(-1)!;
  if (start.t !== "begin") throw new Error("no tool server");
  const { op } = start;
  service.send({ t: "taken", op, input: 0, closed: false, seq: 0 });
  await ops.stop(false);
  expect(service.sent.at(-1)).toBe(start);
  const shutdown = ops.stop(true);
  expect(service.sent.at(-1)).toMatchObject({ t: "signal", op, name: "SIGKILL" });
  service.send({ t: "end", op, output: [0, 0], result: { how: "signal", signal: "SIGKILL" } });
  await shutdown;
});

test("a command exiting during input accepts a late EOF", async () => {
  const ops = new Operations();
  const service = connect(ops);
  service.send({ t: "ready", holder: 1, length: 0 });
  const pipe = ops.begin(shell, () => {});
  const start = service.sent.at(-1)!;
  if (start.t !== "begin") throw new Error("no command");
  const { op } = start;
  const input = pipe.write(Buffer.from("data"));
  service.send({ t: "end", op, output: [0, 0], result: { how: "exit", code: 0 } });
  await input;
  await pipe.write(new Uint8Array(), true);
  expect((await pipe.end).result).toEqual({ how: "exit", code: 0 });
});

test("shutdown releases a pending timeout without retry advice if the service disconnects", async () => {
  const ops = new Operations();
  const service = connect(ops);
  service.send({ t: "ready", holder: 1, length: 0 });
  const pipe = ops.begin(shell, () => {});
  pipe.signal("SIGTERM");
  const shutdown = ops.stop(true);
  service.close();
  await shutdown;
  expect(await pipe.cancelled).toBe(false);
  expect(service.sent.some(m => m.t === "saved")).toBe(false);
});
