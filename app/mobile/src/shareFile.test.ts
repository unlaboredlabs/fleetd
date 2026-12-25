// A chat's file shared from the phone, on a fake disk: it goes to a folder of its own, so a file named like one the
// app keeps in its cache (hub.json, an avatar) never takes that file's place. A report goes to iOS's share sheet as a
// file, and on Android into the folder the person picks.
import { beforeEach, expect, it, vi } from "vitest";

const written: string[] = [];
const shared: string[] = [];
const saved: string[][] = [];
const told: string[] = [];
/** The folder the person picks on Android; null for backing out. */
let picked: string | null = null;
const join = (parts: readonly unknown[]): string => parts.map((p) => (typeof p === "string" ? p : (p as { uri: string }).uri)).join("/");
vi.mock("expo-file-system", () => ({
  Paths: { cache: { uri: "file:///cache" } },
  Directory: class {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    create = () => undefined;
    static pickDirectoryAsync = async (from?: string) => {
      expect(from).toMatch(/Documents$/u);
      if (picked === null) throw new Error("cancelled");
      return { createFile: (name: string, mime: string) => ({ write: async (text: string) => void saved.push([`${picked ?? ""}/${name}`, mime, text]) }) };
    };
  },
  File: class {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    write = async () => void written.push(this.uri);
  },
}));
vi.mock("expo-crypto", () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab) }));
const platform = { OS: "ios" };
vi.mock("react-native", () => ({ Platform: platform, Share: { share: async ({ url }: { url: string }) => void shared.push(url) }, ToastAndroid: { show: (text: string) => void told.push(text), SHORT: 0 } }));
const previewed: string[] = [];
/** What Quick Look says it shows: a file named here it can't. */
let unshowable = "";
vi.mock("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "FleetdQuickLook" ? { preview: async (uri: string) => (uri.endsWith(unshowable) && unshowable !== "" ? false : (previewed.push(uri), true)) } : null,
}));

const { shareFile, sharePage } = await import("./shareFile");

beforeEach(() => {
  written.length = 0;
  shared.length = 0;
  previewed.length = 0;
  unshowable = "";
  saved.length = 0;
  platform.OS = "ios";
});

it("shares a report as a file on iPhone, and saves it in the picked folder on Android", async () => {
  const page = { name: "Week 52.html", mime: "text/html", text: "<p>42" };
  await sharePage(page);
  expect(shared).toEqual(["file:///cache/shared/abababababababab/Week 52.html"]);
  platform.OS = "android";
  picked = null;
  await sharePage(page);
  expect(saved).toEqual([]);
  expect(told).toEqual([]);
  picked = "content://Download";
  await sharePage(page);
  expect(saved).toEqual([["content://Download/Week 52.html", "text/html", "<p>42"]]);
  expect(told).toEqual(["Saved"]);
  expect(shared).toHaveLength(1);
});

it("keeps the name in that folder: no path in it, nor a name that is one", async () => {
  await shareFile({ name: "../avatar-x.jpg", mime: "image/jpeg", dataB64: "" } as never);
  await shareFile({ name: "..", mime: "text/plain", dataB64: "" } as never);
  expect(written).toEqual(["file:///cache/shared/abababababababab/..-avatar-x.jpg", "file:///cache/shared/abababababababab/file"]);
});
