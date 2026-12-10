import { describe, expect, it } from "vitest";
import type { AppBuild } from "../shared/contracts";
import type { CallOutcome } from "../shared/hub";
import { buildPlatform, BuildReports, desktopBuild } from "./buildReport";

const ok: CallOutcome = { ok: true, output: { changed: true } };
const refused: CallOutcome = { ok: false, error: { code: "invalid_input", message: "app.platform: not one of ios, android" } };

const settle = () => new Promise((done) => setTimeout(done, 0));

describe("the desktop's build", () => {
  it("names the platform as the workspace does", () => {
    expect(buildPlatform("darwin")).toBe("mac");
    expect(buildPlatform("win32")).toBe("windows");
    expect(buildPlatform("linux")).toBe("linux");
  });

  it("says its version, its whole build, and the hot update its windows load, else embedded", () => {
    expect(desktopBuild({ platform: "mac", version: "0.9.252", page: null })).toEqual({ platform: "mac", version: "0.9.252", build: "0.9.252", update: "embedded" });
    expect(desktopBuild({ platform: "mac", version: "0.9.252+20261209.abc1234", page: "0.9.253" })).toEqual({
      platform: "mac",
      version: "0.9.252",
      build: "0.9.252+20261209.abc1234",
      update: "0.9.253",
    });
    // Cut to what the schema takes, never a line break.
    const long = desktopBuild({ platform: "linux", version: `0.9.1+${"x".repeat(60)}`, page: `0.9.2+${"y\n".repeat(60)}` });
    expect(long.build).toHaveLength(32);
    expect(long.update?.length).toBeLessThanOrEqual(64);
    expect(long.update).not.toContain("\n");
  });
});

describe("BuildReports", () => {
  const reports = (answer: () => CallOutcome | Promise<CallOutcome>) => {
    const sent: Array<[string, AppBuild]> = [];
    let page: string | null = null;
    const r = new BuildReports(
      (hub, app) => {
        sent.push([hub, app]);
        return Promise.resolve(answer());
      },
      () => desktopBuild({ platform: "mac", version: "0.9.252", page }),
    );
    return { r, sent, switchTo: (p: string | null) => (page = p) };
  };

  it("says the build on every link, as the phone does", async () => {
    const { r, sent } = reports(() => ok);
    r.linked("h1");
    r.linked("h1");
    r.linked("h2");
    await settle();
    expect(sent.map(([hub]) => hub)).toEqual(["h1", "h1", "h2"]);
  });

  it("says it again only when the windows' page changes: a hot update, or back to the build's own", () => {
    const { r, sent, switchTo } = reports(() => ok);
    r.linked("h1");
    r.loaded(["h1"]);
    r.loaded(["h1"]);
    expect(sent).toHaveLength(1);
    switchTo("0.9.253");
    r.loaded(["h1"]);
    r.loaded(["h1"]);
    expect(sent.map(([, app]) => app.update)).toEqual(["embedded", "0.9.253"]);
    switchTo(null);
    r.loaded(["h1"]);
    expect(sent.map(([, app]) => app.update)).toEqual(["embedded", "0.9.253", "embedded"]);
  });

  it("tells a workspace that refused it or didn't answer again at the next page load", async () => {
    let answer: () => CallOutcome | Promise<CallOutcome> = () => refused;
    const { r, sent } = reports(() => answer());
    r.linked("old");
    await settle();
    r.loaded(["old"]);
    await settle();
    expect(sent).toHaveLength(2);
    answer = () => Promise.reject(new Error("gone"));
    r.loaded(["old"]);
    await settle();
    answer = () => ok;
    r.loaded(["old"]);
    await settle();
    r.loaded(["old"]);
    expect(sent).toHaveLength(4);
  });
});
