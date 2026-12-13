import { expect, it } from "vitest";
import { readInfo, type Hub } from "./api";
import { checklist, openChanges } from "./model";

const projectRef = { machineId: "devbox", projectId: "shop" };
const target = { state: "open", repo: "devbox/storefront", number: 1, title: "Update total" };
const has = { skills: false, dms: false };

it("does not claim the visible plan is the whole history when every slot is open", async () => {
  const items = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, text: "Work", state: "doing", updatedAt: new Date(0).toISOString() }));
  const hub = {
    call: async (tool: string) => ({ ok: true, output: tool === "checklist_get" ? { items, truncated: true } : { prs: [] } }),
  } as unknown as Hub;
  const info = await readInfo(hub, projectRef, 0, has);
  expect(checklist(info.checklist ?? [], info.checklistTruncated).summary).toBe("50 open · Some completed items aren’t shown");
  expect(checklist(info.checklist ?? []).summary).toBe("0 of 50 done");
});

it("reaches Shipping changes after a page of drafts and stops at closed history", async () => {
  const calls: { cursor?: string }[] = [];
  const hub = {
    call: async (tool: string, input: { cursor?: string }) => {
      if (tool !== "pr_list") return { ok: true, output: {} };
      calls.push(input);
      if (!input.cursor) return { ok: true, output: { prs: Array.from({ length: 50 }, (_, index) => ({ ...target, number: 51 - index, state: "draft" })), nextCursor: "older" } };
      return { ok: true, output: { prs: [target, { ...target, number: 52, state: "merged" }], nextCursor: "history" } };
    },
  } as unknown as Hub;
  const info = await readInfo(hub, projectRef, Date.now(), has);
  expect(openChanges(info.prs ?? [])).toEqual([{ repo: target.repo, number: 1, title: target.title }]);
  expect(calls).toEqual([{ projectRef, closedSince: expect.any(String) }, { ...calls[0], cursor: "older" }]);
});

it("keeps earlier Shipping rows and reports a later page error", async () => {
  const error = { code: "offline", message: "Offline" };
  const hub = {
    call: async (tool: string, input: { cursor?: string }) => {
      if (tool !== "pr_list") return { ok: true, output: {} };
      return input.cursor ? { ok: false, error } : { ok: true, output: { prs: [target], nextCursor: "older" } };
    },
  } as unknown as Hub;
  const info = await readInfo(hub, projectRef, Date.now(), has);
  expect(info.prs).toEqual([target]);
  expect(info.error).toEqual(error);
});
