// Writes crates/ui/src/icons/lucide.rs: every Lucide icon today's app uses, from its own copy of the package.
// Run from app/native: node tools/icons.mjs
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const names = new Set();
const src = execSync(`grep -rhPzo 'import (type )?\\{[^}]*\\} from "lucide-react"' ../desktop/src/renderer ../desktop/src/shared`, { maxBuffer: 1e8 }).toString();
for (const [, list] of src.matchAll(/\{([^}]*)\}/g))
  for (const n of list.split(",")) {
    const name = n.trim().replace(/ as .*/s, "");
    if (name !== "" && !name.startsWith("type ") && !name.startsWith("Lucide")) names.add(name.replace(/Icon$/, ""));
  }
const all = await import(new URL("../../desktop/node_modules/lucide-react/dist/esm/lucide-react.mjs", import.meta.url));
const { createElement } = await import(new URL("../../desktop/node_modules/react/index.js", import.meta.url)).then((m) => m.default);
const { renderToStaticMarkup } = await import(new URL("../../desktop/node_modules/react-dom/server.node.js", import.meta.url)).then((m) => m.default);
const rows = [...names].sort().map((name) => {
  const body = renderToStaticMarkup(createElement(all[name])).replace(/^<svg[^>]*>|<\/svg>$/g, "").replace(/><\/\w+>/g, "/>");
  const id = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Za-z])(\d)/g, "$1_$2").toUpperCase();
  return `    ${id} ${JSON.stringify(name)} r#"${body}"#;`;
});
writeFileSync(
  "crates/ui/src/icons/lucide.rs",
  `// Written by tools/icons.mjs from lucide-react (ISC licence, https://lucide.dev/license). Don't edit.
lucide! {
${rows.join("\n")}
}
`,
);
