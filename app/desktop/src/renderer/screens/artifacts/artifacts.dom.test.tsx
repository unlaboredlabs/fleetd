// @vitest-environment happy-dom
// A chat's Artifacts: the panel's section once the hub serves it, the list newest first, a Markdown report rendered
// with its versions, an HTML one in a sandboxed frame main serves (never srcdoc, never same-origin), the chat's card,
// and a link in chat text that opens the right one.
import { act, type ReactNode } from "react";
import { beforeAll, expect, it, vi } from "vitest";
import type { ArtifactSummary, ArtifactVersion, ChatFile, FleetStatus } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live } from "../../src/data/fixtures.test-util";
import { heldOnReload } from "../../src/held";
import { UiProvider } from "../../ui";
import { FileCard } from "../chat/blocks/FileCard";
import { domRoot } from "../dom.test-util";
import { forgetViews } from "../panel/Sections";
import { ArtifactsTabView } from "./ArtifactsPane";
import { savePageFile } from "./pageFile";

const FRAME = "fleetd-artifact://0123456789abcdef0123456789abcdef/";
const framed: string[] = [];
const opened: string[] = [];
const removed: unknown[] = [];
const made: string[][] = [];
const saved: { title: string; html: string; kind: string }[] = [];
vi.hoisted(() =>
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    artifactFrame: (html: string) => {
      framed.push(html);
      return Promise.resolve({ url: FRAME, key: "k1" });
    },
    files: {
      open: (_hub: unknown, r: { attachmentId: string }) => (opened.push(`open ${r.attachmentId}`), Promise.resolve({ ok: true })),
      save: (_hub: unknown, r: { attachmentId: string }) => (opened.push(`save ${r.attachmentId}`), Promise.resolve({ ok: true })),
      savePageFile: (r: { name: string; bytes: Uint8Array }) => (made.push([r.name, new TextDecoder().decode(r.bytes)]), Promise.resolve({ ok: true })),
      saveReport: (r: { title: string; html: string; kind: string }) => (saved.push(r), Promise.resolve({ ok: true })),
    },
  }),
);

const SHOP = { machineId: "devbox", projectId: "shop" } as const;

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
    projects: [{ ...SHOP, title: "Shop", workspaceRoot: "/home/dev/shop", lastActivityAt: AT, threads: { running: 0, waiting: 0, idle: 1, failed: 0 } }],
  } satisfies FleetStatus,
};

const v = (version: number, extra: Partial<ArtifactVersion> = {}): ArtifactVersion => ({
  version,
  title: "Dependency sweep",
  format: "md",
  by: "Sweep the dependencies",
  at: AT,
  bytes: 120,
  ...extra,
});
const SWEEP = [v(2), v(1)];
const CHART = v(1, { title: "Build times", format: "html", by: "Lead" });
const LIST: ArtifactSummary[] = [
  { name: "dependency-sweep", newest: SWEEP[0] ?? v(2) },
  { name: "build-times", newest: CHART },
];
const FILES: ChatFile[] = [
  { attachmentId: "F7", name: "itinerary.pdf", mime: "application/pdf", bytes: 2048, at: AT },
  { attachmentId: "F3", name: "checkout-after.png", mime: "image/png", bytes: 512, at: AT },
];
let files: ChatFile[] = FILES;
let list: ArtifactSummary[] = LIST;
const CONTENT: Record<string, string> = {
  "dependency-sweep@2": "# Sweep\n\nAll **current** now.\n\n[![Plot](data:image/png;base64,AAAA)](https://example.org/)\n\n<script>alert(1)</script>",
  "dependency-sweep@1": "# Sweep\n\n- 12 crates behind",
  "build-times@1": "<!doctype html><svg id=c></svg><script>c.innerHTML='<rect width=40 height=10/>'</script>",
};

beforeAll(async () => {
  await import("../../ui/markdown/MarkdownBody");
});

const dom = domRoot({
  before: () => {
    forgetViews();
    framed.length = 0;
    opened.length = 0;
    removed.length = 0;
    saved.length = 0;
    made.length = 0;
    files = FILES;
    list = LIST;
    window.location.hash = "";
  },
  after: () => {
    document.body.innerHTML = "";
  },
});

const SHEET = { name: "who owes.csv", mime: "text/csv", bytes: 24, at: AT } as const;
const CORRECTED: ChatFile = {
  ...SHEET,
  attachmentId: "F12",
  versions: [
    { ...SHEET, attachmentId: "F12", version: 2 },
    { ...SHEET, attachmentId: "F9", version: 1 },
  ],
};
const WORDS: Record<string, string> = { F12: "child,owes\nAsha,£12\n", F9: "child,owes\nAsha,£21\n" };

const answer = (tool: string, input: Record<string, unknown>): unknown => {
  if (tool === "attachment_remove") {
    removed.push(input["attachmentId"]);
    files = files.filter((f) => f.attachmentId !== input["attachmentId"]);
    return { ok: true, name: SHEET.name, removed: 2 };
  }
  if (tool === "attachment_get") {
    const words = WORDS[String(input["attachmentId"])] ?? "";
    const bytes = new TextEncoder().encode(words);
    return { name: SHEET.name, mime: SHEET.mime, bytes: bytes.length, offset: 0, dataB64: btoa(String.fromCharCode(...bytes)) };
  }
  if (tool === "artifacts_list") return { artifacts: list, files };
  if (tool === "artifact_get") {
    const name = String(input["name"]);
    const versions = name === "dependency-sweep" ? SWEEP : [CHART];
    const version = typeof input["version"] === "number" ? input["version"] : (versions[0]?.version ?? 1);
    return { name, artifact: versions.find((x) => x.version === version), content: CONTENT[`${name}@${String(version)}`] ?? "", versions };
  }
  return {};
};

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

const mount = async (ui: ReactNode, features: string[] = ["artifacts"]) => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => Promise.resolve({ ok: true, output: answer(tool, input as Record<string, unknown>) } as never),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  act(() => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>{ui}</DataProvider>
      </UiProvider>,
    );
  });
  act(() => {
    send(live(features));
    send(snapshot);
  });
  await settle();
};
const view = (artifact: string | null, version?: number) => <ArtifactsTabView project={SHOP} artifact={artifact} version={version} onWide={() => undefined} />;

it("renders a Markdown report in the app's style, raw HTML dropped, with every version to pick", async () => {
  await mount(view("dependency-sweep"));
  expect(dom.host.querySelector("[data-screen=artifact]")).not.toBeNull();
  expect(dom.host.querySelector("h1")?.textContent).toBe("Sweep");
  expect(dom.host.querySelector("strong")?.textContent).toBe("current");
  expect(dom.host.querySelector("script")).toBeNull();
  expect(dom.host.querySelector("[aria-label=Version]")?.textContent).toContain("Version 2 (newest)");
  expect([...dom.host.querySelectorAll("button")].some((b) => b.textContent === "Show the newest")).toBe(false);
});

it("leaves a linked Markdown picture's context menu to the browser without the desktop bridge", async () => {
  await mount(view("dependency-sweep"));
  const picture = dom.host.querySelector("a img");
  expect(picture).not.toBeNull();
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  act(() => { picture?.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(false);
});

const press = async (label: string) => {
  const button = [...dom.host.querySelectorAll("button")].find((b) => b.textContent === label);
  if (button === undefined) throw new Error(`no ${label}`);
  act(() => button.click());
  // The download's code loads when it is first asked for: on a busy machine that takes more than a moment.
  for (let i = 0; i < 600 && saved.length === 0; i++) await act(() => new Promise((done) => setTimeout(done, 5)));
};

it("downloads the report as drawn, and the version in view", async () => {
  await mount(view("dependency-sweep", 1));
  await press("Download");
  expect(saved.map((r) => [r.title, r.kind])).toEqual([["Dependency sweep", "document"]]);
  const page = new DOMParser().parseFromString(saved[0]?.html ?? "", "text/html");
  expect(page.querySelector("h1")?.textContent).toBe("Sweep");
  expect(page.querySelector("li")?.textContent).toBe("12 crates behind");
});

it("downloads an HTML report as its own page, with no word of its format in the header", async () => {
  await mount(view("build-times"));
  expect(dom.host.querySelector("header")?.textContent).toBe("Build timesDownload");
  await press("Download");
  expect(saved[0]?.kind).toBe("page");
  expect(saved[0]?.html).toContain("<svg id=c></svg>");
});

it("frames an HTML report at main's sandboxed address: scripts only, never same-origin or srcdoc", async () => {
  await mount(view("build-times"));
  expect(dom.host.querySelector("[data-screen='artifact.html']")).not.toBeNull();
  const frame = dom.host.querySelector("iframe");
  expect(framed).toEqual([CONTENT["build-times@1"]]);
  expect(frame?.getAttribute("src")).toBe(FRAME);
  expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame?.hasAttribute("srcdoc")).toBe(false);
  // The page's own script never runs in the app's document.
  expect(dom.host.querySelector("svg#c")).toBeNull();
});

const FEATURES = ["artifacts", "file_versions"];
const file = (id: string) => <ArtifactsTabView project={SHOP} artifact={null} version={undefined} file={id} onWide={() => undefined} />;
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
const click = async (label: string) => {
  const b = button(label);
  if (b === undefined) throw new Error(`no ${label}`);
  act(() => b.click());
  await settle();
};

it("lists a corrected file once, and removes it with its earlier versions once asked", async () => {
  files = [CORRECTED, ...FILES];
  await mount(view(null), FEATURES);
  expect(dom.host.querySelectorAll("[data-file='who owes.csv']")).toHaveLength(1);
  await click("Remove who owes.csv");
  expect(removed).toEqual([]);
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("with its earlier versions");
  await click("Remove");
  expect(removed).toEqual(["F12"]);
  expect(dom.host.querySelector("[data-file='who owes.csv']")).toBeNull();
  expect(dom.host.querySelector("[data-file='itinerary.pdf']")).not.toBeNull();
});

it("opens an earlier version of a file as one, with the newest a press away", async () => {
  files = [CORRECTED];
  await mount(file("F9"), FEATURES);
  expect(dom.host.textContent).toContain("£21");
  expect(dom.host.querySelector("[aria-label=Version]")?.textContent).toContain("Version 1");
  await click("Show the newest");
  expect(window.location.hash).toContain("F12");
});

it("says on each of a corrected file's cards in the chat which version it is, and nothing on a file sent once", async () => {
  files = [CORRECTED, ...FILES];
  const card = (attachmentId: string, name: string) => <FileCard project={SHOP} file={{ attachmentId, name, mime: "text/csv", bytes: 38 }} />;
  const cards = [card("F9", "who owes.csv"), card("F12", "who owes.csv"), card(FILES[0]?.attachmentId ?? "", "itinerary.pdf")].map((c, n) => <div key={n}>{c}</div>);
  const said = () => [...dom.host.querySelectorAll("[data-block=file] [aria-live]")].map((x) => x.textContent.split(" · ").slice(2));
  await mount(<>{cards}</>, FEATURES);
  expect(said()).toEqual([["Version 1"], ["Version 2"], []]);
});

it("offers neither on a hub that keeps no versions", async () => {
  await mount(view(null));
  expect(button("Save itinerary.pdf")).toBeDefined();
  expect(button("Remove itinerary.pdf")).toBeUndefined();
});

it.each(["image/vnd.microsoft.icon", "image/x-icon", ""])("keeps an icon's filename with type '%s'", async (type) => {
  const icon = new Blob([Uint8Array.of(0, 0, 1, 0, 1, 0)], { type });
  await savePageFile("logo.ico", icon, "image");
  expect(made[0]?.[0]).toBe("logo.ico");
});

it("saves the file an HTML report made, from its own frame with its key alone", async () => {
  await mount(view("build-times"));
  const source = dom.host.querySelector("iframe")?.contentWindow as Window;
  const tell = (name: string, file: Blob | string, key = "k1", from: Window = source) =>
    act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { fleetdArtifactSave: { name, file }, key }, source: from }));
      await new Promise((r) => setTimeout(r, 20));
    });
  await tell("times.csv", new Blob(["step,s"]));
  await tell("a/b.txt", "data:,from%20a%20link");
  await tell("x", "data:,x", "the page's guess");
  await tell("x", "data:,x", "k1", window);
  expect(made).toEqual([["times.csv", "step,s"], ["a b.txt", "from a link"]]);
});

it("holds an update's restart while an HTML report is read, and once something is entered in it, until it closes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await mount(view("build-times"));
    const source = dom.host.querySelector("iframe")?.contentWindow as Window;
    const tell = (fleetdArtifactUsed: string, key = "k1") => act(() => void window.dispatchEvent(new MessageEvent("message", { data: { fleetdArtifactUsed, key }, source })));
    tell("entered", "the page's guess");
    expect(heldOnReload(), "another key").toBe(false);
    tell("read");
    expect(heldOnReload(), "read just now").toBe(true);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect(heldOnReload(), "not used for 11 minutes").toBe(false);
    tell("entered");
    tell("read");
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(heldOnReload(), "a form filled in").toBe(true);
    await mount(view("dependency-sweep"));
    expect(heldOnReload(), "closed").toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
