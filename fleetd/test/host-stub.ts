// GitHub's reader (train/github.ts) over a test's own answers to its reads: `get` is asked each path GitHub would be.
import { TrainGitHub } from "../src/hub/train/github.ts";

type Answer = { ok: true; value: unknown } | { ok: false; status: number; message: string };

export function hostStub(get: (path: string) => Promise<Answer>): TrainGitHub {
  const runner = {
    run: async (args: string[]) => {
      const r = await get(args.find((a) => a.startsWith("repos/"))!);
      if (r.ok) return { exitCode: 0, stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(r.value)}`, stderr: "" };
      return { exitCode: 1, stdout: `HTTP/2.0 ${r.status} X\r\n\r\n${JSON.stringify({ message: r.message })}`, stderr: `gh: ${r.message} (HTTP ${r.status})` };
    },
  };
  return new TrainGitHub(runner, { expect() {}, forget() {}, touch() {}, fail() {} }, Date.now, async () => {});
}
