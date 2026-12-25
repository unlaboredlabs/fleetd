import { expect, it } from "vitest";
import { listArtifacts, peekArtifacts, removeChatFile } from "./api";
import { earlierOf, fileLine, type ChatFile } from "./model";

const at = "2026-12-20T09:00:00Z";
const file = { attachmentId: "F12", name: "Autumn fees.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: 9000, at } as unknown as ChatFile;
const version = (attachmentId: string, n: number) => ({ attachmentId, version: n, name: "Autumn fees.xlsx", mime: file.mime, bytes: 9000, at });

it("says a corrected file's version, and offers the ones before it", () => {
  const corrected = { ...file, versions: [version("F12", 2), version("F8", 1)] } as ChatFile;
  expect(fileLine(corrected, "9:02 AM")).toMatch(/^Version 2, \d+ \w+, 9:02 AM$/u);
  expect(earlierOf(corrected).map((v) => v.attachmentId)).toEqual(["F8"]);
  expect(fileLine(file, "9:02 AM")).not.toContain("Version");
  expect(earlierOf(file)).toEqual([]);
});

it("removes a file, or says why it couldn't", async () => {
  const p = { machineId: "devbox", projectId: "club" };
  const calls: unknown[] = [];
  let refuse = false;
  const hub = {
    call: (name: string, input: unknown) => {
      calls.push([name, input]);
      if (refuse) return Promise.resolve({ ok: false, error: { code: "not_found", message: "No such file" } });
      return Promise.resolve({ ok: true, output: name === "artifacts_list" ? { artifacts: [], files: [file] } : { ok: true, name: file.name, removed: 2 } });
    },
  } as never;
  await listArtifacts(hub, p);
  expect(peekArtifacts(hub, p)?.ok).toBe(true);
  expect(await removeChatFile(hub, p, "F12")).toEqual({ ok: true, value: true });
  expect(calls.at(-1)).toEqual(["attachment_remove", { projectRef: p, attachmentId: "F12" }]);
  refuse = true;
  expect((await removeChatFile(hub, p, "F12")).ok).toBe(false);
});
