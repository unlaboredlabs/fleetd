// The fence against react-native-webview's own navigation handling, as ArtifactFrame wires it: a URL outside the
// library's originWhitelist is opened in the browser before onShouldStartLoadWithRequest is asked, so the fence's
// list lets every address through to loadsOnly, which refuses them. And what no CSP covers (a preconnect) goes through
// the proxy to nowhere that patches/ gives an incognito WebView's own data store on iOS. On Android, which has no such
// proxy, the page stands still: a frame without scripts, and nothing in it that reaches out by itself.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const openURL = vi.fn(async () => true);
vi.mock("react-native", () => ({
  Linking: { canOpenURL: async () => true, openURL },
  StyleSheet: { create: <T>(s: T) => s },
  View: () => null,
  Text: () => null,
  ActivityIndicator: () => null,
}));
// The library's own source, which vitest compiles with the mock above; named by a variable so tsc leaves it unchecked.
const SHARED = "react-native-webview/src/WebViewShared";
type Request = { url: string };
const { createOnShouldStartLoadWithRequest } = (await import(/* @vite-ignore */ SHARED)) as {
  createOnShouldStartLoadWithRequest: (
    load: (shouldStart: boolean) => void,
    originWhitelist: readonly string[],
    onShouldStart: (request: Request) => boolean,
  ) => (event: { nativeEvent: Request & { lockIdentifier: number } }) => void;
};
const { FENCE, hasScripts, loadsOnly, reportFile, stillPage } = await import("./model");

/** What the WebView does with a navigation to `url`: whether it loads, after the browser had its chance. */
const navigate = async (url: string, originWhitelist: readonly string[]): Promise<boolean> => {
  let started: boolean | undefined;
  const handle = createOnShouldStartLoadWithRequest(
    (shouldStart) => {
      started = shouldStart;
    },
    originWhitelist,
    (request) => loadsOnly(request.url),
  );
  handle({ nativeEvent: { url, lockIdentifier: 1 } });
  await Promise.resolve();
  return started ?? true;
};

describe("an HTML artifact's navigations", () => {
  beforeEach(() => openURL.mockClear());

  it("never reach the browser: a script's location change, form or redirect is refused, nothing opened", async () => {
    for (const url of ["https://example.com/?leak=1", "http://100.64.0.1:4798/navigate", "mailto:a@b.dev", "tel:123", "fleetd://pair?x"]) {
      expect(await navigate(url, FENCE.originWhitelist), url).toBe(false);
    }
    expect(openURL).not.toHaveBeenCalled();
  });
});

describe("an HTML artifact's connections", () => {
  it("go through a proxy to nowhere: the fence is incognito, and the patch gives that store the proxy", () => {
    expect(FENCE.incognito).toBe(true);
    const patch = readFileSync(new URL("../../../patches/react-native-webview+14.0.1.patch", import.meta.url), "utf8");
    expect(patch).toContain('nw_endpoint_create_host("0.0.0.0", "9")');
    expect(patch).toContain("nw_proxy_config_set_failover_allowed(proxy, false)");
    expect(patch).toContain("websiteDataStore.proxyConfigurations = @[proxy]");
  });
});

describe("an HTML artifact on Android", () => {
  const source = `<!doctype html><html><head><title>Week "52" & more</title><LINK rel="preconnect" href="https://example.com"><meta http-equiv="refresh" content="0;url=https://example.com"><base href="https://example.com/">
<script>fetch("https://example.com")</script></head><body><iframe src="https://example.com"></iframe><linked>kept</linked><table><tr><td>42</td></tr></table></body></html>`;
  const page = stillPage(source, "k3y");
  const inner = (/ srcdoc="([^"]*)"/u.exec(page)?.[1] ?? "").replace(/&quot;/gu, '"').replace(/&amp;/gu, "&");

  it("shows the report whole in a frame that runs no script, and can't navigate or open anything", () => {
    expect(page).toContain('<iframe sandbox="allow-same-origin" srcdoc="');
    expect(inner).toContain('<title>Week "52" & more</title>');
    expect(inner).toContain("<td>42</td>");
    expect(inner).toContain("<linked>kept</linked>");
    // The report closes no attribute or tag of the host's: after the frame comes the host's own script, by its nonce.
    expect(page.split("<script").length - 1).toBe(2);
    expect(page).toContain('"></iframe><script nonce="k3y">');
  });

  it("connects nowhere: the policy allows nothing from outside, and the tags no policy covers are out", () => {
    expect(page).toMatch(/content="default-src 'none'; script-src 'nonce-k3y'; [^"]*connect-src 'none'; frame-src 'none'/u);
    expect(page).not.toMatch(/https?:[^"]*;[^"]*script-src/u);
    for (const tag of ["link", "base", "iframe"]) expect(inner, tag).not.toMatch(new RegExp(`<${tag}[\\s/>]`, "iu"));
    expect(inner).not.toMatch(/<meta http-equiv="refresh"/iu);
    // Ours is the one meta left.
    expect(inner.match(/<meta/giu)).toHaveLength(1);
  });

  it("says so only when the report has scripts to miss", () => {
    expect(hasScripts(source)).toBe(true);
    expect(hasScripts("<p>describe the script</p>")).toBe(false);
  });
});

describe("a report handed on", () => {
  it("is a file named by its title, which opens without fleetd", () => {
    const page = reportFile({ title: "Week 52: sales / returns", format: "html" }, "<!DOCTYPE html><h1>Café</h1>");
    expect(page).toEqual({ name: "Week 52 sales returns.html", mime: "text/html", text: '<!DOCTYPE html><meta charset="utf-8"><h1>Café</h1>' });
    expect(reportFile({ title: "x", format: "html" }, '<meta charset="utf-8"><p>a').text).toBe('<meta charset="utf-8"><p>a');
    expect(reportFile({ title: "Plan", format: "md" }, "# Plan")).toEqual({ name: "Plan.md", mime: "text/markdown", text: "# Plan" });
    expect(reportFile({ title: "//", format: "md" }, "").name).toBe("Report.md");
  });
});
