import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createIndex } from "pagefind";

const root = fileURLToPath(new URL("../../site/docs/", import.meta.url));
const pages = fs.readdirSync(root, { recursive: true }).filter((name) => name.endsWith(".html"));
if (!pages.length) throw new Error("Build the docs before indexing");

function checked(result) {
  if (result.errors.length) throw new Error(result.errors.join("\n"));
  return result;
}

const { index } = checked(await createIndex());
try {
  for (const sourcePath of pages.sort((left, right) => left.slice(0, -5).localeCompare(right.slice(0, -5), "en"))) {
    checked(await index.addHTMLFile({ sourcePath, content: fs.readFileSync(root + sourcePath, "utf8") }));
  }
  fs.rmSync(root + "pagefind", { recursive: true, force: true });
  checked(await index.writeFiles({ outputPath: root + "pagefind" }));
} finally {
  await index.deleteIndex();
}
