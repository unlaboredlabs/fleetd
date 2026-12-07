// An agent's build on the agents' Mac outlives the restarts an update makes (Nov 26: from 18:02 to 18:46 UTC each
// automatic update restarted the workspace, then the Mac's node, and every `mac run` on the Mac died with it): the job
// runs on under its own relay (node/mac_tool/job.ts), the next node takes it back with its output and its end, and the
// agent's `mac run` follows it again from where its output stopped once the Mac is back.
import { afterEach, expect, test } from "bun:test";
import { followJob } from "../src/cli/mac_tool.ts";
import { capped } from "../src/node/mac_tool/job.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

test("mac run follows its job again through a lost link, from where its output stopped, saying so once", async () => {
  const asked: number[] = [];
  const answers = [
    { ok: { step: "logs", dataB64: Buffer.from("one\n").toString("base64"), offset: 4, done: false } },
    { text: "mac: the link to the fleetd workspace dropped before it answered\n", code: 69, lost: true },
    { text: "mac: Machine mac is offline.\n", code: 69, lost: true },
    { ok: { step: "logs", dataB64: Buffer.from("two\n").toString("base64"), offset: 8, done: true, exitCode: 3 } },
  ];
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array, cb?: () => void) => (out.push(String(chunk instanceof Uint8Array ? Buffer.from(chunk).toString() : chunk)), cb?.(), true)) as never;
  process.stderr.write = ((chunk: string) => (err.push(chunk), true)) as never;
  let code: number;
  try {
    code = await followJob(
      5,
      true,
      async (step) => (asked.push(step.offset as number), answers.shift()!),
      async () => {},
    );
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  expect(code).toBe(3);
  expect(out.join("")).toBe("one\ntwo\n");
  expect(asked).toEqual([0, 4, 4, 4]);
  expect(err.join("")).toMatch(/dropped before it answered\nmac: job 5 keeps running on the Mac; following it again once it's back\nmac: back on the Mac after \d+ s; job 5 goes on\n$/);
});

test("a job's log says where it stops, also when its output reached the cap exactly at the end of a piece", () => {
  const note = "\n[fleetd: this log stops here, at 1 MB; the job runs on]\n";
  const log = (pieces: string[]) => {
    const out: Uint8Array[] = [];
    const write = capped(2 ** 20, (b) => out.push(b));
    for (const p of pieces) write(p);
    return Buffer.concat(out).toString();
  };
  const piece = "y".repeat(64 * 1024);
  // 16 pieces of 64 KB fill 1 MB to the byte; the 17th is the first past it.
  const exact = log(Array.from({ length: 17 }, () => piece));
  expect(exact).toBe("y".repeat(2 ** 20) + note);
  expect(log([piece.repeat(17)])).toBe("y".repeat(2 ** 20) + note);
  // Under the cap, or right at it with nothing after: no line.
  expect(log(Array.from({ length: 16 }, () => piece))).toBe("y".repeat(2 ** 20));
  expect(log(["a", "b"])).toBe("ab");
});
