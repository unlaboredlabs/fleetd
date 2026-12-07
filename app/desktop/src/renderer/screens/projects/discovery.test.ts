import { describe, expect, it } from "vitest";
import { prefillMachine } from "./store";
import { addSource, githubRepo } from "./source";

describe("what people paste and drop", () => {
  it("reads a repo the way the hub does", () => {
    for (const text of [
      "https://github.com/acme/storefront",
      "https://github.com/acme/storefront.git",
      "https://github.com/acme/storefront/tree/main/src",
      "git@github.com:acme/storefront.git",
      "github.com/acme/storefront",
      "acme/storefront",
      " acme/storefront\n",
    ]) {
      expect(githubRepo(text), text).toBe("acme/storefront");
    }
    for (const text of ["https://gitlab.com/acme/storefront", "storefront", "/home/me/src/storefront", "a/b/c"]) {
      expect(githubRepo(text), text).toBeNull();
    }
  });

  it("tells a path from a URL", () => {
    expect(addSource("~/src/storefront")).toEqual({ kind: "path", path: "~/src/storefront" });
    expect(addSource("./storefront")).toEqual({ kind: "path", path: "./storefront" });
    expect(addSource("https://github.com/acme/storefront")).toEqual({ kind: "github", repo: "acme/storefront" });
    expect(addSource("storefront")).toBeNull();
  });

  it("re-adds a deleted bot's folder on its own machine, and a path dropped here on this computer", () => {
    expect(prefillMachine("/home/dev/src/billing", "buildbox", "devbox")).toBe("buildbox");
    expect(prefillMachine("~/src/x", undefined, "devbox")).toBe("devbox");
    expect(prefillMachine("acme/x", undefined, "devbox")).toBeUndefined();
  });
});
