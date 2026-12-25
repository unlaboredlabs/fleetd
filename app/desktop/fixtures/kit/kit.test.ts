import { describe, expect, it } from "vitest";
import { Fixture } from "./fixture.ts";
import { assertClean, findLeaks } from "./leaks.ts";
import { makeSanitizer } from "./sanitize.ts";
import { workbookOf } from "./xlsx.ts";
import { LOG, SCREENSHOT, writeChat } from "./chat.ts";

describe("sanitize", () => {
  const lab = "/home/someone/src/fleetd-lab/slot-4";
  const s = makeSanitizer(lab, 4875);

  // Samples are built, not written out, so no scanner mistakes this file for a leak of its own.
  const x = (n: number) => "a1B2".repeat(n);
  const SAMPLES: Array<[string, string]> = [
    ["GitHub token", `token ghp_${x(9)}`],
    ["GitHub app token", `gho_${x(9)}`],
    ["fine-grained GitHub token", `github_pat_${x(12)}`],
    ["Anthropic key", `sk-ant-api03-${x(10)}`],
    ["Slack token", `xoxb-${x(6)}`],
    ["JWT", `Bearer eyJ${x(4)}.eyJ${x(4)}.${x(4)}`],
    ["fleetd key", `fld_abcdefghijklmnopqrstuvwx`],
    ["email", "Author: someone <12345+someone@users.noreply.github.com>"],
    ["tailnet IPv4", "http://100.101.102.103:4790"],
    ["tailnet IPv6", "[fd7a:115c:a1e0:ab12::1]:4790"],
    ["tailnet host", "http://buildbox.tail1234.ts.net:4790"],
    ["another home", "/Users/someone/src/app and /home/other/src"],
    ["private repo URL", "https://github.com/someone/private-thing/pull/4"],
    ["private repo SSH remote", "git@github.com:someorg/private-thing.git"],
  ];

  it.each(SAMPLES)("rewrites a %s so nothing of it is left", (_what, sample) => {
    expect(findLeaks(sample)).not.toEqual([]);
    expect(findLeaks(JSON.stringify(s.value({ text: sample })))).toEqual([]);
  });

  it("refuses output that still names the lab or a key, and passes the stand-ins", () => {
    expect(() => assertClean("x", '{"a":"/srv/fleetd-lab/slot-4"}')).toThrow(/the lab/u);
    expect(() => assertClean("x", `{"a":"fld_abcdefghijklmnopqrstuvwxyz"}`)).toThrow();
    expect(() => assertClean("x", '{"a":"devbox","repo":"acme/storefront","p":"/home/dev/src","e":"dev@example.com"}')).not.toThrow();
  });
});

describe("attachments", () => {
  // Base64 hides a token from a scan of the JSON text, so the bytes are decoded and checked too.
  const withFile = (mime: string, data: Buffer) => {
    const f = new Fixture("t", "");
    f.snapshot = { cursor: 0, machines: [], projects: [], attention: [] };
    writeChat(f, { machineId: "devbox", projectId: "p1" }, [{ author: "human", text: "see attached", attachments: [{ name: "a", mime: mime, data }] }]);
    return findLeaks(JSON.stringify(f.toFile()));
  };
  const png = (extra: Array<[string, Buffer]>) => {
    const chunk = (type: string, body: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(body.length);
      return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
    };
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", Buffer.alloc(13)), ...extra.map(([t, b]) => chunk(t, b)), chunk("IEND", Buffer.alloc(0))]);
  };

  it("finds a token, a home path or the lab inside an attached text file", () => {
    expect(withFile("text/plain", Buffer.from(`token ghp_${"a1B2".repeat(9)}`)).join()).toMatch(/GitHub token in attachment/u);
    expect(withFile("text/plain", Buffer.from("/home/someone/src/x"))).not.toEqual([]);
    expect(withFile("text/plain", Buffer.from("cloned unlaboredlabs/fleetd-lab"))).not.toEqual([]);
    expect(withFile("text/plain", Buffer.from("all tests passed"))).toEqual([]);
    const token = `ghp_${"a1B2".repeat(9)}`;
    expect(withFile("text/plain", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(token, "utf16le")]))).not.toEqual([]);
    expect(withFile("text/plain", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(token, "utf16le").swap16()]))).not.toEqual([]);
  });

  it("reads a workbook made here to its last cell, and refuses one with anything compressed in it", () => {
    const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    expect(withFile(mime, workbookOf("Fees", [["Asha", 42]]))).toEqual([]);
    expect(withFile(mime, workbookOf("Fees", [["/home/someone/src/x"]]))).not.toEqual([]);
    const packed = workbookOf("Fees", [["Asha", 42]]);
    packed.writeUInt16LE(8, 8);
    expect(withFile(mime, packed).join()).toMatch(/isn't plain text/u);
  });

  it("decodes data: URLs inside message text", () => {
    const url = (mime: string, body: Buffer) => `see data:${mime};base64,${body.toString("base64")} here`;
    expect(findLeaks(JSON.stringify({ text: url("text/plain", Buffer.from("/home/someone/src")) }))).not.toEqual([]);
    expect(findLeaks(JSON.stringify({ text: url("image/png", png([["tEXt", Buffer.from("x")]])) })).join()).toMatch(/PNG metadata/u);
    expect(findLeaks(JSON.stringify({ text: url("image/png", png([])) }))).toEqual([]);
  });

  it("allows a PNG with pixels only, and refuses text chunks or files it can't read", () => {
    expect(withFile("image/png", png([]))).toEqual([]);
    expect(withFile("image/png", png([["tEXt", Buffer.from("Author\0someone")]])).join()).toMatch(/PNG metadata \(tEXt\)/u);
    expect(withFile("image/png", png([["eXIf", Buffer.alloc(4)]]))).not.toEqual([]);
    expect(withFile("image/gif", Buffer.from("GIF89a"))).not.toEqual([]);
  });

  it("allows a JPEG with pixels only, scans NDJSON and a WebM's text, and refuses what isn't what it says", () => {
    const segment = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([0, body.length + 2]), body]);
    const jpeg = (...segments: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3])]);
    expect(withFile("image/jpeg", jpeg(segment(0xe0, Buffer.from("JFIF\0")), segment(0xdb, Buffer.alloc(4))))).toEqual([]);
    expect(withFile("image/jpeg", jpeg(segment(0xe1, Buffer.from("Exif\0\0"))))).not.toEqual([]);
    expect(withFile("image/jpeg", jpeg(segment(0xfe, Buffer.from("made by someone"))))).not.toEqual([]);
    expect(withFile("image/jpeg", Buffer.from("not a jpeg"))).not.toEqual([]);
    expect(withFile("application/x-ndjson", Buffer.from(`{"result":"sk-ant-api03-${"x1Y2".repeat(6)}"}\n`))).not.toEqual([]);
    expect(withFile("video/webm", Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("Chrome")]))).toEqual([]);
    expect(withFile("video/webm", Buffer.from("not a webm"))).not.toEqual([]);
  });

  it("fails `pnpm fixtures` on a planted token: every shared fixture is checked this way", () => {
    expect(SCREENSHOT.data.length).toBeGreaterThan(0);
    expect(withFile(LOG.mime, LOG.data)).toEqual([]);
    expect(withFile(LOG.mime, Buffer.concat([LOG.data, Buffer.from(`sk-ant-api03-${"x1Y2".repeat(6)}`)]))).not.toEqual([]);
  });
});
