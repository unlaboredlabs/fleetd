// Writes crates/ui/src/theme/colors.rs: every colour of today's app, light and dark, from its tokens.css.
// Run from app/native: node tools/tokens.mjs
import { readFileSync, writeFileSync } from "node:fs";

const css = readFileSync("../desktop/src/renderer/ui/tokens.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const themes = { light: new Map(), dark: new Map() };
for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  if (!/^(:root,?)?\s*(\[data-theme="(light|dark)"\])?$/.test(selector.trim())) continue;
  const into = selector.includes('"dark"') ? [themes.dark] : selector.includes('"light"') ? [themes.light] : [themes.light, themes.dark];
  for (const [, name, value] of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) for (const t of into) t.set(name, value.trim());
}
const hex = (map, name, depth = 0) => {
  const v = map.get(name) ?? themes.light.get(name);
  if (v === undefined || depth > 5) return undefined;
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  if (ref) return hex(map, ref[1], depth + 1);
  if (v === "transparent") return "00000000";
  if (!/^#[0-9a-f]{3,8}$/i.test(v)) return undefined;
  const h = v.slice(1).toLowerCase();
  const long = h.length < 6 ? [...h].map((c) => c + c).join("") : h;
  return long.length === 6 ? `${long}ff` : long;
};
const rows = [];
for (const name of themes.light.keys()) {
  const l = hex(themes.light, name);
  const d = hex(themes.dark, name);
  if (l !== undefined) rows.push(`    ${name.replace(/-/g, "_")} 0x${l} 0x${d};`);
}
writeFileSync("crates/ui/src/theme/colors.rs", `// Written by tools/tokens.mjs from today's app's tokens.css. Don't edit.\ncolors! {\n${rows.join("\n")}\n}\n`);
