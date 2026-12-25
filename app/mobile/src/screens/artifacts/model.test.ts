import { describe, expect, it } from "vitest";
import { invalidateArtifacts, peekArtifact, readArtifact, touchesArtifacts } from "./api";
import { ARTIFACT_LINK, ARTIFACT_SAVE } from "../../desktop";
import { ARTIFACT_CSP, artifactPage, cardLine, FENCE, first, linkOf, loadsOnly, rowLine, savedIn } from "./model";



describe("an HTML artifact on the phone", () => {
  it("gets the CSP ahead of anything it says, its doctype kept first", () => {
    const page = artifactPage("<!DOCTYPE html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"></head><body><script>1</script></body></html>", "k1");
    expect(page.startsWith(`<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}"><meta http-equiv="x-dns-prefetch-control" content="off">`)).toBe(true);
    // The page's own looser policy comes after ours, and a second policy can only narrow the first.
    expect(page.indexOf(ARTIFACT_CSP)).toBeLessThan(page.indexOf("default-src *"));
    // The first script runs before any of the page's own.
    expect(page.indexOf(first("k1"))).toBeLessThan(page.indexOf("<script>1</script>"));
    // Its own frame tags are inert, whatever their case or what follows them.
    const framed = artifactPage("<IFRAME srcdoc='x'></iframe><iframe\nsrc=x><frameset><frame/><object data=x><embed>", "k1");
    expect(framed).not.toMatch(/<(iframe|frameset|frame|object|embed)[\s/>]/iu);
    expect(artifactPage("<h1>Sweep</h1>", "k1").startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`)).toBe(true);
  });

  it("loads only itself: no link, form or redirect out", () => {
    expect(loadsOnly("about:blank")).toBe(true);
    expect(loadsOnly("about:blank#totals")).toBe(true);
    for (const url of ["https://example.com/", "http://127.0.0.1:4790/", "file:///etc/hosts", "fleetd://pair?x", "data:text/html,x", "javascript:alert(1)", "about:srcdoc"]) expect(loadsOnly(url), url).toBe(false);
    // Android asks about the still page's own frame too: refused, the report was a blank page. Nothing else gets in.
    expect(loadsOnly("about:srcdoc", true)).toBe(true);
    for (const url of ["https://example.com/", "file:///etc/hosts", "fleetd://pair?x"]) expect(loadsOnly(url, true), url).toBe(false);
  });

  it("takes WebRTC away, which no CSP stops, and hides its key from the page", () => {
    const script = first("k1");
    expect(() => new Function(script.slice("<script>".length, -"</script>".length))).not.toThrow();
    expect(script).toContain("document.currentScript.remove()");
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"]) expect(script).toContain(`"${name}"`);
    expect(script).toContain("e.isTrusted");
  });

  it("opens only a tapped web link that carries the page's key", () => {
    const msg = (href: unknown, key: unknown) => JSON.stringify({ [ARTIFACT_LINK]: href, key });
    expect(linkOf(msg("https://github.com/x/pull/1", "k1"), "k1")).toBe("https://github.com/x/pull/1");
    expect(linkOf(msg("mailto:a@b.dev", "k1"), "k1")).toBe("mailto:a@b.dev");
    expect(linkOf(msg("https://github.com/", "k2"), "k1")).toBeUndefined();
    expect(linkOf(msg("https://github.com/", undefined), "k1")).toBeUndefined();
    for (const href of ["fleetd://pair?x", "javascript:alert(1)", "file:///etc/hosts", "tel:1", 7]) expect(linkOf(msg(href, "k1"), "k1"), String(href)).toBeUndefined();
    for (const data of ["", "not json", "null", "\"https://github.com/\""]) expect(linkOf(data, "k1"), data).toBeUndefined();
  });

  it("hands a file the page saves to the share sheet, under a safe name, only with the page's key", () => {
    const msg = (name: unknown, file: unknown, key = "k1") => JSON.stringify({ [ARTIFACT_SAVE]: { name, file }, key });
    expect(savedIn(msg("week 52.csv", "data:text/csv;base64,YSxiCjEsMg=="), "k1")).toEqual({ name: "week 52.csv", mime: "text/csv", dataB64: "YSxiCjEsMg==" });
    // A link's own words, as a browser reads them: UTF-8, percent-encoded.
    expect(savedIn(msg("../caf\u00e9.txt", "data:,caf%C3%A9"), "k1")).toEqual({ name: "caf\u00e9.txt", mime: "text/plain", dataB64: "Y2Fmw6k=" });
    expect(savedIn(msg("", "data:text/csv;base64,!"), "k1")).toMatchObject({ name: "file", problem: expect.any(String) });
    for (const [name, file, key] of [["a", "data:,x", "k2"], ["a", 1, "k1"], [1, "data:,x", "k1"]] as const) expect(savedIn(msg(name, file, key), "k1"), String(name)).toBeUndefined();
    expect(linkOf(msg("a", "data:,x"), "k1")).toBeUndefined();
  });

  it("has no storage, cookies, files, camera or popups", () => {
    expect(FENCE).toMatchObject({
      javaScriptEnabled: true,
      domStorageEnabled: false,
      incognito: true,
      sharedCookiesEnabled: false,
      thirdPartyCookiesEnabled: false,
      allowFileAccess: false,
      allowFileAccessFromFileURLs: false,
      allowUniversalAccessFromFileURLs: false,
      javaScriptCanOpenWindowsAutomatically: false,
      setSupportMultipleWindows: false,
      originWhitelist: ["*"],
      mediaCapturePermissionGrantType: "deny",
    });
    for (const bridge of ["injectedJavaScript", "injectedJavaScriptBeforeContentLoaded", "injectedJavaScriptObject"]) expect(FENCE).not.toHaveProperty(bridge);
  });
});

describe("artifacts cache & event filtering", () => {
  const p = { machineId: "devbox", projectId: "shop" };

  it("ignores streaming and plain text chat.message events, while reloading on files/artifacts", () => {
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "streaming", message: { text: "tok" } } } as never, p)).toBe(false);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "final", message: { text: "plain reply" } } } as never, p)).toBe(false);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "other", data: { state: "final", message: { attachments: [{ id: "F1" }] } } } as never, p)).toBe(false);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "final", message: { attachments: [{ id: "F1" }] } } } as never, p)).toBe(true);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "final", message: { artifact: { name: "rep" } } } } as never, p)).toBe(true);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "final", message: { text: "```fleetd-block\n{}\n```" } } } as never, p)).toBe(true);
    expect(touchesArtifacts({ type: "chat.message", machineId: "devbox", projectId: "shop", data: { state: "final" } } as never, p)).toBe(true);
    expect(touchesArtifacts({ type: "artifacts.changed", data: { projectRef: p } } as never, p)).toBe(true);
  });

  it("caches artifact reads for ArtifactVersions and clears on invalidateArtifacts", async () => {
    let calls = 0;
    const hub = {
      call: async () => {
        calls++;
        return {
          ok: true,
          output: {
            name: "rep",
            artifact: { version: 3, title: "Report", format: "markdown", by: "lead", at: "2026-12-20T00:00:00Z" },
            content: "# Hi",
            versions: [{ version: 3, title: "Report", format: "markdown", by: "lead", at: "2026-12-20T00:00:00Z" }],
          },
        };
      },
    };
    const first = await readArtifact(hub as never, p, "rep");
    expect(first.ok).toBe(true);
    expect(calls).toBe(1);
    expect(peekArtifact(hub as never, p, "rep")?.ok).toBe(true);
    expect(peekArtifact(hub as never, p, "rep", 3)?.ok).toBe(true);
    await readArtifact(hub as never, p, "rep");
    expect(calls).toBe(1);
    invalidateArtifacts(hub as never, p);
    expect(peekArtifact(hub as never, p, "rep")).toBeUndefined();
  });
});

describe("a report's line", () => {
  it("says no file type, nor that the lead made it, which the chat is with anyway", () => {
    const report = { name: "week", title: "Week 52", format: "html", version: 1, by: "Lead", at: "2026-12-24T10:00:00.000Z" } as const;
    expect(rowLine(report as never, "10:00")).toBe("10:00");
    expect(rowLine({ ...report, version: 2, by: "Fix the totals" } as never, "10:00")).toBe("10:00, Version 2, Fix the totals");
    expect(cardLine(report as never)).toBe("Report");
  });
});
