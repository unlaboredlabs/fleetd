import { describe, expect, it } from "vitest";
import { artifactTarget, botNamed, botSlug } from "../../../shared/artifactTarget";
import type { ArtifactVersion } from "../../../shared/contracts";
import { when } from "../live/when";
import { artifactLinks, fileDetail, formatWord, linkedArtifacts, metaLine, rowDetail, versionLabel } from "./model";
import { machineCode } from "../chat/format";

const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const v = (version: number, by = "Lead"): ArtifactVersion => ({ version, title: "Dependency sweep", format: "md", by, at: "2026-11-03T09:00:00.000Z", bytes: 1200 });
const href = (name: string, version: number | undefined) => `#/a/${name}${version === undefined ? "" : `/${String(version)}`}`;

describe("artifacts", () => {
  it("links each artifact to its tab, a version to that version, and leaves code and other links", () => {
    const md = "See [the sweep](artifact:dependency-sweep) and [v1](artifact:dependency-sweep@1), [docs](https://x.dev).\n\n`[x](artifact:no)`\n\n```\n[y](artifact:no)\n```";
    expect(artifactLinks(md, href)).toBe(
      "See [the sweep](#/a/dependency-sweep) and [v1](#/a/dependency-sweep/1), [docs](https://x.dev).\n\n`[x](artifact:no)`\n\n```\n[y](artifact:no)\n```",
    );
    // Not an artifact's name: left as written, which renders as its words.
    expect(artifactLinks("[a](artifact:Bad Name)", href)).toBe("[a](artifact:Bad Name)");
  });

  it("links a bare reference by its words, but not one inside code, a link, a URL or a word", () => {
    const md = "Read artifact:dependency-sweep, or artifact:dependency-sweep@1.\n\n`artifact:no`, [x](https://x.dev/artifact:no), xartifact:no, <artifact:no>";
    expect(artifactLinks(md, href)).toBe(
      "Read [`artifact:dependency-sweep`](#/a/dependency-sweep), or [`artifact:dependency-sweep@1`](#/a/dependency-sweep/1).\n\n`artifact:no`, [x](https://x.dev/artifact:no), xartifact:no, <artifact:no>",
    );
    // Its name stays whole for the link, never set as a machine token's code.
    expect(machineCode("See artifact:beam-as-a-supplier now")).toBe("See artifact:beam-as-a-supplier now");
    expect(machineCode("See beam-as-a-supplier now")).toBe("See `beam-as-a-supplier` now");
  });

  it("lists the reports a message links, titled or bare, each once, outside code", () => {
    const md = "[Sweep](artifact:dependency-sweep) and artifact:dependency-sweep again; artifact:notes@2, [VAT](artifact:labs/vat-forms).\n\n`artifact:no`";
    expect(linkedArtifacts(md)).toEqual([
      { words: "Sweep", name: "dependency-sweep" },
      { words: "artifact:notes@2", name: "notes", version: 2 },
      { words: "VAT", bot: "labs", name: "vat-forms" },
    ]);
    expect(linkedArtifacts("No reports here.")).toEqual([]);
  });

  it("links another bot's artifact to that bot, and leaves one no bot answers to as its words", () => {
    const bots = [
      { machineId: "devbox", projectId: "p-labs", title: "Unlabored Labs" },
      { machineId: "devbox", projectId: "p-shop", title: "Shop" },
    ];
    const to = (name: string, version: number | undefined, bot?: string) => {
      const b = bot === undefined ? bots[1] : botNamed(bot, bots);
      return b === undefined ? undefined : `#/${b.projectId}/${name}${version === undefined ? "" : `/${String(version)}`}`;
    };
    const md = "[VAT](artifact:unlabored-labs/vat-forms@2), [by id](artifact:p-labs/vat-forms), [mine](artifact:notes), [gone](artifact:acme/books)";
    expect(artifactLinks(md, to)).toBe("[VAT](#/p-labs/vat-forms/2), [by id](#/p-labs/vat-forms), [mine](#/p-shop/notes), [gone](artifact:acme/books)");
    expect(artifactTarget("artifact:unlabored-labs/vat-forms@2")).toEqual({ bot: "unlabored-labs", name: "vat-forms", version: 2 });
    expect(artifactTarget("artifact:vat-forms")).toEqual({ name: "vat-forms" });
    for (const url of ["artifact:a/B", "artifact:/x", "artifact:a/b/c", "artifact:a b/c"]) expect(artifactTarget(url), url).toBeUndefined();
    expect(botSlug("  Unlabored Labs, B.V. ")).toBe("unlabored-labs-b-v");
  });

  it("words a row and a version plainly, with no ids", () => {
    expect(formatWord("md")).toBe("Markdown");
    expect(formatWord("html")).toBe("HTML");
    const at = when("2026-11-03T09:00:00.000Z", NOW);
    expect(metaLine(v(1, "Sweep the dependencies"), NOW)).toBe(`Sweep the dependencies · ${at}`);
    expect(metaLine(v(3), NOW)).toBe(`Lead · ${at} · version 3`);
    expect(versionLabel(v(3), 3, NOW)).toBe(`Version 3 (newest) · Lead · ${at}`);
    expect(versionLabel(v(2), 3, NOW)).toBe(`Version 2 · Lead · ${at}`);
  });

  it("says in a row's hover what the row leaves out: its format, who published it and a later version; a file's kind and size", () => {
    expect(rowDetail(v(1, "Sweep the dependencies"))).toBe("Markdown · Sweep the dependencies");
    expect(rowDetail({ ...v(3), format: "html" })).toBe("HTML · Lead · version 3");
    expect(fileDetail({ attachmentId: "F7", name: "itinerary.pdf", mime: "application/pdf", bytes: 2048, at: "2026-11-03T09:00:00.000Z" })).toBe("PDF · 2 KB");
  });
});
