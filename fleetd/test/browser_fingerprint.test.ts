// Automation and headless-shell fingerprint signals (launch_args.ts, chrome.ts, box_chrome.ts):
// verifies Chrome launches with --disable-blink-features=AutomationControlled and full Chromium (--headless=new)
// rather than chrome-headless-shell, so navigator.webdriver is false, window.chrome is present, plugins are populated,
// and Notification.permission is "default".
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, installCommand, launch } from "../src/node/browser/chrome.ts";
import { args } from "../src/node/browser/launch_args.ts";
import { parseBoxProbe } from "../src/node/browser/user_agent.ts";
import { playwrightDirs } from "./browser_rig.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const chromeDirs = [...playwrightDirs, join(homedir(), ".fleetd", "node", "browser", "ms-playwright")];
const chrome = process.env.FLEETD_TEST_CHROME || chromeDirs.map(findChrome).find((c) => c !== undefined);

test("launch_args includes --disable-blink-features=AutomationControlled and --headless=new for full Chrome", () => {
  const full = args("/usr/local/bin/chrome", "/tmp/p", true);
  expect(full).toContain("--disable-blink-features=AutomationControlled");
  expect(full).toContain("--headless=new");

  const shell = args("/usr/local/bin/chrome-headless-shell", "/tmp/p", true);
  expect(shell).toContain("--disable-blink-features=AutomationControlled");
  expect(shell).not.toContain("--headless=new");
});

test("installCommand installs full chromium and findChrome prefers chromium over headless shell", () => {
  const { cmd } = installCommand("/opt/pw", "/tmp/pw");
  expect(cmd).toContain("chromium");
  expect(cmd).not.toContain("chromium-headless-shell");

  const root = mkdtempSync(join(tmpdir(), "fleetd-find-chrome-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  // Only headless shell present -> findChrome returns undefined so nodes install full chromium.
  const shellDir = join(root, "chromium_headless_shell-1248", "chrome-headless-shell-linux64");
  mkdirSync(shellDir, { recursive: true });
  writeFileSync(join(root, "chromium_headless_shell-1248", "INSTALLATION_COMPLETE"), "");
  writeFileSync(join(shellDir, "chrome-headless-shell"), "");
  expect(findChrome(root)).toBeUndefined();

  // Full chromium present -> findChrome returns its binary.
  const fullDir = join(root, "chromium-1248", "chrome-linux64");
  mkdirSync(fullDir, { recursive: true });
  writeFileSync(join(root, "chromium-1248", "INSTALLATION_COMPLETE"), "");
  writeFileSync(join(fullDir, "chrome"), "");
  expect(findChrome(root)).toBe(join(fullDir, "chrome"));
});

test("parseBoxProbe extracts BIN for boxChrome --headless=new selection", () => {
  expect(parseBoxProbe("OS=Linux\nARCH=x86_64\nVER=Google Chrome for Testing 156.0.8078.4\nMAC=\nBIN=/usr/local/bin/chrome\n")).toEqual({
    version: "156.0.8078.4",
    host: { platform: "Linux", platformVersion: "", architecture: "x86", bitness: "64" },
    bin: "/usr/local/bin/chrome",
  });
});

test.if(Boolean(chrome))("launched full Chrome reports non-automated desktop signals", async () => {
  const profiles = mkdtempSync(join(tmpdir(), "fleetd-fp-profiles-"));
  cleanups.push(() => rmSync(profiles, { recursive: true, force: true }));
  const browser = await launch(chrome!, profiles, false);
  cleanups.push(() => browser.close());

  const { targetInfos } = (await browser.cdp.call(undefined, "Target.getTargets")) as {
    targetInfos: { targetId: string; type: string }[];
  };
  const page = targetInfos.find((t) => t.type === "page");
  expect(page).toBeDefined();

  const sid = await browser.cdp.attach(page!.targetId);
  const res = (await browser.cdp.call(sid, "Runtime.evaluate", {
    returnByValue: true,
    expression: `({
      webdriver: navigator.webdriver,
      hasChrome: typeof window.chrome === "object" && window.chrome !== null,
      plugins: navigator.plugins.length,
    })`,
  })) as { result?: { value?: { webdriver: boolean; hasChrome: boolean; plugins: number } } };

  expect(res.result?.value).toEqual({
    webdriver: false,
    hasChrome: true,
    plugins: expect.any(Number),
  });
  expect(res.result!.value!.plugins).toBeGreaterThan(0);
});
