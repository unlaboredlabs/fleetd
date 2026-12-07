import { describe, expect, it } from "vitest";
import { artifactTarget, botNamed, botSlug } from "../../../shared/artifactTarget";
import { artifactLinks } from "./model";
import { machineCode } from "../chat/format";
const href = (name: string, version: number | undefined) => `#/a/${name}${version === undefined ? "" : `/${String(version)}`}`;

describe("artifacts", () => {
  it("links a bare reference by its words, but not one inside code, a link, a URL or a word", () => {
    const md = "Read artifact:dependency-sweep, or artifact:dependency-sweep@1.\n\n`artifact:no`, [x](https://x.dev/artifact:no), xartifact:no, <artifact:no>";
    expect(artifactLinks(md, href)).toBe(
      "Read [`artifact:dependency-sweep`](#/a/dependency-sweep), or [`artifact:dependency-sweep@1`](#/a/dependency-sweep/1).\n\n`artifact:no`, [x](https://x.dev/artifact:no), xartifact:no, <artifact:no>",
    );
    // Its name stays whole for the link, never set as a machine token's code.
    expect(machineCode("See artifact:beam-as-a-supplier now")).toBe("See artifact:beam-as-a-supplier now");
    expect(machineCode("See beam-as-a-supplier now")).toBe("See `beam-as-a-supplier` now");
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
});
