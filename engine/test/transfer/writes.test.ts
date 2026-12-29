// A move's attachments go to the store while its file is read, several at once (src/transfer/import.ts `writesAtOnce`):
// never more than its bounds at once, every one waited for before the rows go in, and a failure said, not lost.
import { expect, test } from "bun:test";
import type { Put } from "../../src/artifacts/objects.ts";
import { writesAtOnce } from "../../src/transfer/import.ts";

const put = (n: number): Put[] => [{ path: ["attachments", `${n}.png`], data: new Uint8Array(1), same: true }];

function store() {
  const open: ((error?: Error) => void)[] = [];
  const done: string[] = [];
  const write = (puts: Put[]) =>
    new Promise<void>((resolve, reject) => {
      const name = puts[0]?.path.join("/") ?? "";
      open.push((error) => (error ? reject(error) : (done.push(name), resolve())));
    });
  const endOne = (error?: Error) => open.shift()?.(error);
  return { write, endOne, done };
}

test("a failed write is said by the next add and by settled, after the others ended", async () => {
  const s = store();
  const w = writesAtOnce(s.write, 4);
  await w.add(put(1), 1);
  await w.add(put(2), 1);
  await s.endOne(new Error("the store refused"));
  await expect(w.add(put(3), 1)).rejects.toThrow("the store refused");
  const all = w.settled();
  expect(Bun.peek.status(all)).toBe("pending");
  s.endOne();
  await expect(all).rejects.toThrow("the store refused");
  expect(s.done).toEqual(["attachments/2.png"]);
});
