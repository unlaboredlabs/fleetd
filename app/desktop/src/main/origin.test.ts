import { resolve } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import electronViteConfig from "../../electron.vite.config";
import { APP_ORIGIN, assetPath, assetType, originOf } from "./origin";

describe("originOf", () => {
  it("tells the app's own pages from local files and other sites", () => {
    expect(originOf("app://fleetd/index.html#/settings")).toBe(APP_ORIGIN);
    expect(originOf("app://fleetd.evil/index.html")).not.toBe(APP_ORIGIN);
    expect(originOf("file:///tmp/x.html")).toBeNull();
    expect(originOf("file:///home/me/app/desktop/out/renderer/index.html")).toBeNull();
    expect(originOf("http://localhost:5173/")).toBe("http://localhost:5173");
    expect(originOf("not a url")).toBeNull();
  });
});

describe("assetPath", () => {
  const root = "/opt/fleetd/renderer";

  it("never leaves the renderer dir, and refuses other origins", () => {
    // The URL parser folds plain and %2e dot segments at the root, so these stay inside.
    expect(assetPath("app://fleetd/../../etc/passwd", root)).toBe("/opt/fleetd/renderer/etc/passwd");
    expect(assetPath("app://fleetd/%2e%2e/%2e%2e/etc/passwd", root)).toBe("/opt/fleetd/renderer/etc/passwd");
    // Encoded slashes survive the parser and only decode here.
    expect(assetPath("app://fleetd/assets/..%2f..%2f..%2fetc%2fpasswd", root)).toBeNull();
    expect(assetPath("app://other/index.html", root)).toBeNull();
    expect(assetPath("file:///opt/fleetd/renderer/index.html", root)).toBeNull();
  });
});

describe("assetType", () => {
  it("knows every kind of file the built page loads, and returns undefined for others", () => {
    expect(assetType("index.html")).toBe("text/html; charset=utf-8");
    expect(assetType("assets/index.js")).toBe("text/javascript; charset=utf-8");
    expect(assetType("assets/pdf.worker.min.mjs")).toBe("text/javascript; charset=utf-8");
    expect(assetType("assets/index.css")).toBe("text/css; charset=utf-8");
    expect(assetType("assets/antigravity.svg")).toBe("image/svg+xml");
    expect(assetType("assets/LOGO.SVG")).toBe("image/svg+xml");
    expect(assetType("assets/icon.png")).toBe("image/png");
    expect(assetType("assets/photo.jpg")).toBe("image/jpeg");
    expect(assetType("assets/photo.jpeg")).toBe("image/jpeg");
    expect(assetType("assets/anim.gif")).toBe("image/gif");
    expect(assetType("assets/pic.webp")).toBe("image/webp");
    expect(assetType("assets/pic.avif")).toBe("image/avif");
    expect(assetType("favicon.ico")).toBe("image/x-icon");
    expect(assetType("assets/Geist.woff2")).toBe("font/woff2");
    expect(assetType("assets/Geist.woff")).toBe("font/woff");
    expect(assetType("assets/data.json")).toBe("application/json; charset=utf-8");
    expect(assetType("assets/mod.wasm")).toBe("application/wasm");
    expect(assetType("licenses.md")).toBeUndefined();
    expect(assetType("assets/file.bin")).toBeUndefined();
    expect(assetType("noext")).toBeUndefined();
  });

  it("knows every asset extension the desktop renderer build emits", { timeout: 30_000 }, async () => {
    const { renderer } = electronViteConfig;
    expect(renderer).toBeDefined();
    const result = await build({
      configFile: false,
      logLevel: "silent",
      root: resolve(import.meta.dirname, "../renderer"),
      ...renderer,
      build: { ...renderer?.build, write: false },
    });
    const outputs = Array.isArray(result) ? result : "output" in result ? [result] : [];
    const files = outputs.flatMap((chunk) => chunk.output.map((item) => item.fileName));
    expect(files).toContain("index.html");
    // licenses.md is Vite's build.license output (shipped in Resources/licenses), not a page asset.
    const unknown = files.filter((file) => file !== "licenses.md" && assetType(file) === undefined);
    expect(unknown).toEqual([]);
  });
});
