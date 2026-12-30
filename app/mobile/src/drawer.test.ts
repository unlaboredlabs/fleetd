import { describe, expect, it } from "vitest";
import { clampDrawerX, drawerRadius, drawerShadowOpacity, drawerVeilOpacity, drawerWidth, FLICK_VELOCITY, initialComposerHeight, listButtonLabel, otherBotDot, shouldGlideRows, shouldOpenDrawer } from "./drawer";
import type { ProjectChatState, ProjectSummary } from "./desktop";
import { noPrefs, type Prefs } from "./prefs";
import { keyOf, type State } from "./store";

const project = (id: string, archived = false): ProjectSummary => ({
  machineId: "m1",
  projectId: id,
  title: id,
  lastActivityAt: "2026-01-01T00:00:00Z",
  threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
  workspaceRoot: `/tmp/${id}`,
  ...(archived ? { archivedAt: "2026-01-01T00:00:00Z" } : {}),
});

const chatState = (p: ProjectSummary, lastSeq: number, needsYou: boolean): ProjectChatState => ({
  projectRef: { machineId: p.machineId, projectId: p.projectId },
  lastSeq,
  needsYou,
  leadWorking: false,
});

const makeState = (
  projects: readonly ProjectSummary[],
  chatStates: Readonly<Record<string, ProjectChatState>> = {},
): Pick<State, "projects" | "chatStates" | "requests" | "blocks" | "chats" | "latest" | "me" | "admin" | "machines"> => ({
  projects: Object.fromEntries(projects.map((p) => [keyOf(p), p])),
  chatStates,
  requests: [],
  blocks: {},
  chats: {},
  latest: {},
  me: undefined,
  admin: false,
  machines: [],
});

const prefsWith = (patch: Partial<Prefs>): Prefs => ({ ...noPrefs, ...patch });

describe("drawerWidth", () => {
  it("takes ~70% on folded iPhone Duo (side strip present)", () => {
    const strip = { left: 0, right: 64 };
    expect(drawerWidth(466, strip)).toBe(326);
    expect(drawerWidth(500, strip)).toBe(350);
    expect(drawerWidth(600, strip)).toBe(360);
  });

  it("takes ~80% on normal and small iPhones while keeping at least 76 pt strip", () => {
    expect(drawerWidth(402, undefined)).toBe(322);
    expect(drawerWidth(390, undefined)).toBe(312);
    expect(drawerWidth(375, undefined)).toBe(299);
    expect(drawerWidth(440, undefined)).toBe(340);
  });

  it("handles degenerate zero width safely", () => {
    expect(drawerWidth(0, undefined)).toBe(0);
    expect(drawerWidth(-10, { left: 0, right: 64 })).toBe(0);
  });
});

describe("shouldOpenDrawer", () => {
  const openW = 322;

  it("settles by velocity flicks regardless of distance", () => {
    expect(shouldOpenDrawer(20, FLICK_VELOCITY + 50, openW, false)).toBe(true);
    expect(shouldOpenDrawer(300, -(FLICK_VELOCITY + 50), openW, true)).toBe(false);
  });

  it("settles by distance when released slowly from closed", () => {
    expect(shouldOpenDrawer(openW * 0.25, 0, openW, false)).toBe(false);
    expect(shouldOpenDrawer(openW * 0.35, 0, openW, false)).toBe(true);
  });

  it("settles by distance when released slowly from open", () => {
    expect(shouldOpenDrawer(openW * 0.8, 0, openW, true)).toBe(true);
    expect(shouldOpenDrawer(openW * 0.7, 0, openW, true)).toBe(false);
  });
});

describe("clampDrawerX, drawerRadius, drawerShadowOpacity", () => {
  it("clamps at 0 and rubber-bands past openWidth", () => {
    expect(clampDrawerX(-40, 320)).toBe(0);
    expect(clampDrawerX(150, 320)).toBe(150);
    expect(clampDrawerX(420, 320)).toBeGreaterThan(320);
    expect(clampDrawerX(1000, 320)).toBeLessThanOrEqual(340);
  });

  it("ramps corner radius from 0 at rest to maxRadius early in the drag", () => {
    expect(drawerRadius(0, 48)).toBe(0);
    expect(drawerRadius(0.075, 48)).toBeCloseTo(24, 5);
    expect(drawerRadius(0.2, 48)).toBe(48);
    expect(drawerRadius(1, 48)).toBe(48);
  });

  it("scales shadow opacity with progress and boosts in dark mode", () => {
    expect(drawerShadowOpacity(0, false)).toBe(0);
    expect(drawerShadowOpacity(1, false)).toBeCloseTo(0.18, 5);
    expect(drawerShadowOpacity(1, true)).toBeCloseTo(0.45, 5);
  });

  it("ramps strip veil opacity smoothly from 0 at rest to calm tint when open", () => {
    expect(drawerVeilOpacity(0, false)).toBe(0);
    expect(drawerVeilOpacity(-0.2, true)).toBe(0);
    expect(drawerVeilOpacity(0.5, false)).toBeCloseTo(0.19, 5);
    expect(drawerVeilOpacity(1, false)).toBeCloseTo(0.38, 5);
    expect(drawerVeilOpacity(1, true)).toBeCloseTo(0.4, 5);
    expect(drawerVeilOpacity(1.3, true)).toBeCloseTo(0.4, 5);
  });
});

describe("initialComposerHeight and shouldGlideRows", () => {
  it("matches single-line composer height from frame 1 across safe area insets", () => {
    expect(initialComposerHeight(0)).toBe(60);
    expect(initialComposerHeight(20)).toBe(72);
    expect(initialComposerHeight(34)).toBe(86);
  });

  it("disables row glide until the live page is loaded and initial switch layout has settled", () => {
    expect(shouldGlideRows({ reduce: false, held: false, loaded: false, settled: false })).toBe(false);
    expect(shouldGlideRows({ reduce: false, held: false, loaded: true, settled: false })).toBe(false);
    expect(shouldGlideRows({ reduce: false, held: false, loaded: false, settled: true })).toBe(false);
    expect(shouldGlideRows({ reduce: true, held: false, loaded: true, settled: true })).toBe(false);
    expect(shouldGlideRows({ reduce: false, held: true, loaded: true, settled: true })).toBe(false);
    expect(shouldGlideRows({ reduce: false, held: false, loaded: true, settled: true })).toBe(true);
  });
});

describe("otherBotDot and listButtonLabel", () => {
  const a = project("a");
  const b = project("b");
  const c = project("c", true);
  const keyA = keyOf(a);
  const keyB = keyOf(b);
  const keyC = keyOf(c);

  it("returns undefined when no other active bot is unread or waiting", () => {
    const s = makeState([a, b, c], {
      [keyA]: chatState(a, 10, true),
      [keyC]: chatState(c, 5, true),
    });
    expect(otherBotDot(s, noPrefs, keyA)).toBeUndefined();
    expect(listButtonLabel(undefined)).toBe("Chats");
  });

  it("returns accent when another unmuted bot has unread messages or is marked unread", () => {
    const s = makeState([a, b], {
      [keyB]: chatState(b, 4, false),
    });
    expect(otherBotDot(s, prefsWith({ read: { [keyB]: 2 } }), keyA)).toBe("accent");
    expect(listButtonLabel("accent")).toBe("Chats, unread");
    // Muted unread stays quiet unless explicitly marked unread
    expect(otherBotDot(s, prefsWith({ read: { [keyB]: 2 }, muted: [keyB] }), keyA)).toBeUndefined();
    expect(otherBotDot(s, prefsWith({ read: { [keyB]: 4 }, muted: [keyB], unread: [keyB] }), keyA)).toBe("accent");
  });

  it("prefers warning when another active bot waits on you", () => {
    const s = makeState([a, b], {
      [keyB]: chatState(b, 4, true),
    });
    expect(otherBotDot(s, prefsWith({ read: { [keyB]: 4 } }), keyA)).toBe("warning");
    expect(listButtonLabel("warning")).toBe("Chats, needs your attention");
  });
});
