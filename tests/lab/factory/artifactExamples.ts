// Sample HTML and Markdown artifacts for a bot's chat and Artifacts tab (phoneLab.ts, screen checks): each holds a
// small embedded data-URL PNG picture, a paragraph of text and a link, and one recent chat message links both so they
// show as cards without scrolling. Published through the lead's real `publish_artifact` tool; nothing writes the DB.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Body, check, type Lead, ok, picture } from "../harness.ts";
import type { Factory } from "./kit.ts";

export const HTML_ARTIFACT = {
  name: "docs-traffic",
  title: "Docs traffic overview",
  format: "html",
  paragraph: "Weekly visits to the getting started guide and webhook reference rose 18% after the sidebar rename. Search exits on narrow screens also dropped once the results list stopped opening under the keyboard.",
  link: "https://example.com/docs/traffic",
} as const;

export const MARKDOWN_ARTIFACT = {
  name: "docs-audit",
  title: "Docs audit summary",
  format: "md",
  paragraph: "All nine Quickstart references now point to Getting started, and the broken CLI reference link is fixed. The preview below shows the updated page layout across narrow and wide viewports.",
  link: "https://example.com/docs/checklist",
} as const;

export const ARTIFACT_ASK = "Share the docs traffic and audit reports.";
export const ARTIFACT_REPLY = `Here are both reports: [${HTML_ARTIFACT.title}](artifact:${HTML_ARTIFACT.name}) and [${MARKDOWN_ARTIFACT.title}](artifact:${MARKDOWN_ARTIFACT.name}).`;

const htmlPictureDataUrl = () => `data:image/png;base64,${picture([[68, 128, 198], [40, 82, 146]], 120).toString("base64")}`;
const markdownPictureDataUrl = () => `data:image/png;base64,${picture([[78, 152, 124], [42, 98, 92]], 120).toString("base64")}`;

const htmlContent = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${HTML_ARTIFACT.title}</title>
<style>
  html, body { margin: 0; background: #fcfcfb; color: #161615; }
  body { font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 20px 24px; max-width: 620px; }
  h1 { font-size: 16px; font-weight: 600; margin: 0 0 10px; }
  p { margin: 0 0 14px; color: #474643; }
  img { display: block; width: 120px; height: 120px; border-radius: 8px; margin: 0 0 14px; }
  a { color: #2a78d6; }
</style>
</head>
<body>
<h1>${HTML_ARTIFACT.title}</h1>
<p>${HTML_ARTIFACT.paragraph}</p>
<img src="${htmlPictureDataUrl()}" alt="Docs traffic preview" width="120" height="120">
<p>Read the <a href="${HTML_ARTIFACT.link}">monthly traffic summary</a> for page-by-page totals.</p>
</body>
</html>
`;

const markdownContent = () => [
  `# ${MARKDOWN_ARTIFACT.title}`,
  "",
  MARKDOWN_ARTIFACT.paragraph,
  "",
  `![Docs audit preview](${markdownPictureDataUrl()})`,
  "",
  `Read the [documentation checklist](${MARKDOWN_ARTIFACT.link}) for the remaining page updates.`,
].join("\n");

type Must = (name: string, args: Record<string, unknown>) => Promise<Body>;
type ProjectRef = { readonly machineId: string; readonly projectId: string };

/** Checks that the bot has both artifacts with embedded pictures, text and links, and a latest reply linking both. */
export async function verifyArtifactExamples(must: Must, projectRef: ProjectRef): Promise<void> {
  const listed = (await must("artifacts_list", { projectRef })).artifacts as Array<{ name: string; newest: { title: string; format: string } }>;
  for (const spec of [HTML_ARTIFACT, MARKDOWN_ARTIFACT]) {
    const row = listed.find((a) => a.name === spec.name);
    check(row !== undefined, `artifacts_list has ${spec.name}: ${JSON.stringify(listed.map((a) => a.name))}`);
    check(row!.newest.format === spec.format && row!.newest.title === spec.title, `${spec.name} metadata: ${JSON.stringify(row!.newest)}`);
    const got = await must("artifact_get", { projectRef, name: spec.name });
    const content = String(got.content ?? "");
    check(content.includes("data:image/png;base64,"), `${spec.name} holds an embedded PNG data URL`);
    check(content.includes(spec.paragraph), `${spec.name} holds its paragraph`);
    check(content.includes(spec.link), `${spec.name} holds its link`);
  }
  const { messages } = await must("chat_history", { projectRef });
  const latest = (messages as Array<{ author?: string; text?: string }>).at(-1);
  check(
    latest !== undefined &&
      latest.author === "lead" &&
      String(latest.text).includes(`(artifact:${HTML_ARTIFACT.name})`) &&
      String(latest.text).includes(`(artifact:${MARKDOWN_ARTIFACT.name})`),
    `latest chat message is the lead reply linking both artifacts: ${JSON.stringify(latest)}`,
  );
}

/** Publishes both sample artifacts from `lead` and posts a chat turn linking both so they show as cards at the bottom. */
export async function seedArtifactExamples(opts: {
  readonly dir: string;
  readonly cursor: () => Promise<number>;
  readonly lead: Lead;
  readonly must: Must;
  readonly projectRef: ProjectRef;
  readonly threadId: string;
  readonly turnEnds: (what: string, threadId: string, cursor: number) => Promise<unknown>;
  readonly waitEvent: Factory["waitEvent"];
}): Promise<void> {
  for (const item of [
    { ...HTML_ARTIFACT, content: htmlContent() },
    { ...MARKDOWN_ARTIFACT, content: markdownContent() },
  ]) {
    const published = opts.lead("publish_artifact", { name: item.name, title: item.title, format: item.format, content: item.content });
    check(published.code === 0, `publish_artifact ${item.name}: ${published.text}`);
  }
  const replies = path.join(opts.dir, "replies.json");
  const hadReplies = fs.existsSync(replies);
  const previous = hadReplies ? fs.readFileSync(replies, "utf8") : undefined;
  const canned = previous === undefined ? [] : (JSON.parse(previous) as Array<[string, string]>);
  fs.writeFileSync(replies, JSON.stringify([[ARTIFACT_ASK, ARTIFACT_REPLY], ...canned]));
  try {
    const from = await opts.cursor();
    await opts.must("chat_send", { projectRef: opts.projectRef, text: ARTIFACT_ASK, clientRequestId: randomUUID() });
    await opts.turnEnds("lead links both sample artifacts", opts.threadId, from);
    await opts.waitEvent("lead artifact reply lands in chat", 60_000, {
      cursor: from,
      types: ["chat.message"],
      match: (e) => e.projectId === opts.projectRef.projectId && e.data?.author === "lead",
    });
  } finally {
    if (previous !== undefined) fs.writeFileSync(replies, previous);
    else fs.rmSync(replies, { force: true });
  }
  await verifyArtifactExamples(opts.must, opts.projectRef);
  ok(`seeded HTML (${HTML_ARTIFACT.name}) and Markdown (${MARKDOWN_ARTIFACT.name}) artifacts linked in chat`);
}

/** `npm run factory -- artifact-examples`: seeds and checks the screen-check sample artifacts on a real hub and node. */
export async function artifactExamples(f: Factory): Promise<void> {
  const must: Must = async (name, args) => {
    const out = await f.person(name, args);
    check(!out.isError, `${name}: ${JSON.stringify(out.body)}`);
    return out.body;
  };
  const turnEnds = (what: string, threadId: string, cursor: number) =>
    f.waitEvent(what, 120_000, { cursor, types: ["thread.completed", "thread.failed", "thread.interrupted"], match: (e) => e.threadId === threadId });
  const startCursor = await f.cursor();
  const threadId = (await must("lead_start", f.ref)).threadId as string;
  await turnEnds("lead starts", threadId, startCursor);
  await seedArtifactExamples({
    dir: f.dir,
    cursor: f.cursor,
    lead: f.leadAt(f.project.root),
    must,
    projectRef: f.ref,
    threadId,
    turnEnds,
    waitEvent: f.waitEvent,
  });
}
