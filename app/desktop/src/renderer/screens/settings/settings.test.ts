import { describe as group, expect, it } from "vitest";
import type { PromptDetail } from "./contracts";
import { HUB, editScope, effectLine, parseScope, shownDraft, startOn, synced, updateTarget } from "./editor";

group("the editor", () => {

  it("saves a hub-wide-only prompt hub-wide even with a bot picked", () => {
    const d = { perProject: false, scope: "default" } as PromptDetail;
    const storefront = parseScope("devbox/storefront");
    expect(editScope(d, storefront)).toBe("global");
    expect(editScope({ ...d, perProject: true }, storefront)).toBe("project");
    expect(editScope({ ...d, perProject: true }, HUB)).toBe("global");
    expect(effectLine(d, storefront, "acme/storefront")).toBe("In effect: fleetd's built-in text. This prompt has one workspace-wide text: saving changes it for every bot.");
    expect(effectLine({ ...d, perProject: true, scope: "project" }, storefront, "acme/storefront")).toBe("In effect: acme/storefront's own edit. Saving changes it for acme/storefront only.");
    expect(effectLine({ ...d, scope: "global" }, HUB, null)).toBe("In effect: the workspace-wide edit. Saving changes it for every bot without its own edit.");
  });
});

// Review blockers on #185: the level an out-of-date edit's save lands on, the base a save sends, and a kept draft on
// every entry path.
group("defaults that change under an edit", () => {
  const storefront = parseScope("devbox/storefront");
  const v = (id: string, text: string) => ({ ref: `lead.start@${id.padEnd(10, "0")}`, text });
  const v1 = v("1", "Default one.\n");
  const v2 = v("2", "Default two.\n");
  const mine = v("3", "Default one.\nMine.\n");
  const detail = (over: Partial<PromptDetail> = {}): PromptDetail => ({
    id: "lead.start",
    title: "Lead: first message",
    kind: "start",
    group: "lead",
    sentWhen: "lead start",
    perProject: true,
    default: v2,
    scope: "default",
    effective: v2,
    placeholders: [],
    safetyRules: [],
    warnings: [],
    ...over,
  });
  const stale = { scope: "global", base: v1, current: v2, yours: mine, merged: "Default two.\nMine.\n", conflicts: false } as const;
  const staleHubWide = detail({ scope: "global", global: { ...mine, base: v1.ref }, effective: mine, stale });

  it("acts on the level that owns the stale edit, not the scope on screen", () => {
    // A project with no edit of its own, looking at a stale hub-wide edit: Update saves and resets hub-wide.
    expect(updateTarget(staleHubWide, storefront)).toEqual({ scope: "global" });
    expect(editScope(staleHubWide, storefront)).toBe("project");
    const staleOwn = detail({ ...staleHubWide, scope: "project", stale: { ...stale, scope: "project" } });
    expect(updateTarget(staleOwn, storefront)).toEqual({ scope: "project", projectRef: { machineId: "devbox", projectId: "storefront" } });
    expect(updateTarget(staleHubWide, HUB)).toEqual({ scope: "global" });
  });

  it("saves a draft against the default it was written from, so the hub keeps fleetd's change to merge", () => {
    // Filled from default one, edited, then the hub upgraded to default two.
    const first = synced(null, detail({ default: v1, effective: v1 }), "hub", "");
    expect(first.filled.base).toBe(v1.ref);
    const after = synced(first.filled, detail(), "hub", "Default one, edited.\n");
    expect(after.refill).toBe(false);
    expect(after.filled.base).toBe(v1.ref);
    // Without a draft, the new default is simply taken.
    expect(synced(first.filled, detail(), "hub", first.filled.text)).toMatchObject({ refill: true, filled: { base: v2.ref } });
  });

  it("fills an out-of-date edit with both changes together, written against the new built-in", () => {
    const first = synced(null, staleHubWide, "hub", "");
    expect(first).toMatchObject({ refill: true, filled: { ref: v2.ref, text: stale.merged, base: v2.ref } });
    // Default three ships while the merge is being edited: the draft keeps the built-in it merged.
    const v3 = v("4", "Default three.\n");
    const moved = detail({ ...staleHubWide, default: v3, stale: { ...stale, current: v3, merged: "Default three.\nMine.\n" } });
    expect(synced(first.filled, moved, "hub", "Default two.\nMine, merged.\n")).toMatchObject({ refill: false, filled: { base: v2.ref } });
    // An untouched merge simply takes the newer one.
    expect(synced(first.filled, moved, "hub", first.filled.text)).toMatchObject({ refill: true, filled: { text: "Default three.\nMine.\n", base: v3.ref } });
  });

  it("opens on a kept draft and asks before following a link to another prompt or scope", () => {
    const draft = { filled: { scope: "hub", id: "lead.start", ref: v2.ref, text: "Default two.\n", base: v2.ref }, text: "Edited.\n" };
    expect(startOn(draft, { prompt: "router", for: null })).toEqual({
      scope: HUB,
      id: "lead.start",
      ask: { scope: HUB, id: "router" },
    });
    expect(startOn(draft, { prompt: "lead.start", for: "devbox/storefront" }).ask).toEqual({ scope: storefront, id: "lead.start" });
    expect(startOn(draft, { prompt: "lead.start", for: null }).ask).toBeNull();
    expect(startOn(draft, { prompt: null, for: null })).toMatchObject({ id: "lead.start", ask: null });
    // A clean kept text is no draft: the link just opens.
    expect(startOn({ ...draft, text: draft.filled.text }, { prompt: "router", for: null })).toEqual({ scope: HUB, id: "router", ask: null });
  });
});

group("instructions across a reconnect", () => {
  it("hides the last connection's text until the hub answers again, but keeps what you typed", () => {
    const untouched = { from: "Keep PRs small.", text: "Keep PRs small." };
    const typed = { from: "Keep PRs small.", text: "Keep PRs small. Use pnpm." };
    expect(shownDraft(true, untouched)).toBe(untouched);
    expect(shownDraft(false, untouched)).toBeNull();
    expect(shownDraft(false, typed)).toBe(typed);
    expect(shownDraft(false, null)).toBeNull();
  });
});
