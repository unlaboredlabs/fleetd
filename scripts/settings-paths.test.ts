import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { botPageLabel, PAGE_LABEL, settingsSections } from "../app/desktop/src/renderer/screens/settings/sidebar.ts";
import { HUB_PAGES, PROJECT_TABS } from "../app/desktop/src/shared/settingsPages.ts";
import { botSettingsPath, settingsPath } from "../fleetd/src/shared/settings_path.ts";

const root = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const sources = [
  "fleetd/src/**/*.{ts,json}", "app/desktop/src/**/*.{ts,tsx}", "app/mobile/App.tsx", "app/mobile/src/**/*.{ts,tsx}",
  "README.md", "docs/*.md", "docs/site/src/**/*.{md,mdx}", "site/*.html",
];

// System Settings, Xcode, GitHub and the phone's own Settings app.
const external = /(?:System|Xcode ›|organisation's|OpenAI's platform \(|your fork \()\s*$/u;
const device = /^(?:fleetd › Camera|Action Button|Focus|Privacy & Security|Display & Brightness|Locations › Command Line Tools)/u;

test("Settings directions name a page in the app, under the right sidebar section", () => {
  const sections = settingsSections(true, true, true);
  const pages = [HUB_PAGES.setup, ...sections.flatMap(({ title, pages }) =>
    pages.flatMap((id) => [PAGE_LABEL[id], title + " › " + PAGE_LABEL[id]]))];
  const bot = PROJECT_TABS.map(botPageLabel);
  const phone = ["Settings", "Cloud"].flatMap((screen) =>
    [...read(`app/mobile/src/screens/${screen}.tsx`).matchAll(/<List(?:Section header|Row title)="([^"]+)"/gu)].map((m) => m[1]!));
  const wrong: string[] = [];
  const files = sources.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]);
  for (const file of files) {
    if (/(?:^|\/)(?:migrations|tests?|__tests__|node_modules)\/|\.(?:test|spec)\./u.test(file)) continue;
    let text = read(file);
    if (!/Settings\s*›|[sS]ettingsPath\(/u.test(text)) continue;
    if (/\.tsx?$/u.test(file)) {
      // Keep line numbers while skipping comments and joining directions split between strings.
      text = text.replace(/\/\*[\s\S]*?\*\/|(?:^|\s)\/\/[^\n]*/gmu, (s) => s.replace(/[^\n]/gu, " "))
        .replace(/[`"]\s*\+\s*[`"]/gu, (s) => s.includes("\n") ? "\n" : "")
        .replace(/\$\{botSettingsPath\([^"\n]+?, "([^"]+)"[^)]*\)\}/gu,
          (_, page) => botSettingsPath(undefined, page))
        .replace(/\$?\{?\bsettingsPath\(([^)]*)\)\}?/gu, (_, args: string) =>
          settingsPath(...[...args.matchAll(/"([^"]+)"/gu)].map((m) => m[1]!)));
    }
    for (const match of text.matchAll(/\bSettings\s*›\s*/gu)) {
      const before = text.slice(0, match.index);
      const path = text.slice(match.index + match[0].length, match.index + 130).replaceAll("*", "").replaceAll("&amp;", "&").replace(/\s+/gu, " ");
      if (external.test(before) || device.test(path) || path.startsWith("${")) continue;
      const line = before.slice(before.lastIndexOf("\n") + 1) + text.slice(match.index).split("\n", 1)[0];
      const onPhone = /(?:on (?:a|the) phone|phone app)[^.\n]{0,40}$/iu.test(before)
        || (file.startsWith("app/mobile/") && !/desktop|web app/iu.test(line));
      const subpage = /^Bots › (?:your bot|this bot|the bot|\$\{[^}]+\}) › (.*)/u.exec(path)?.[1];
      const labels = onPhone ? phone : subpage ? bot : pages;
      const target = subpage ?? path;
      if (labels.some((name) => target.startsWith(name) && !/^[\w-]|^ & /u.test(target.slice(name.length)))) continue;
      wrong.push(`${file}:${before.split("\n").length} Settings › ${path.split(/[."`:,;)](?:\s|$)/u)[0]?.slice(0, 65)}`);
    }
  }
  expect(wrong).toEqual([]);
  // Reading all 2,700 source files took 124 s on a busy devbox with a cold disk cache.
}, 180_000);
