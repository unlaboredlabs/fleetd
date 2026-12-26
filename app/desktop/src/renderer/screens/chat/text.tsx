// How chat text renders: markdown with machine tokens (ids, hashes, keys) set as code, and one-line text with its
// `code` runs. Shared by the messages and the told panel. With the project, its PR mentions and artifact links
// (`[Title](artifact:<name>)`, another bot's `artifact:<bot>/<name>`) are links that open the PR or the artifact in the panel.
import { memo, useMemo } from "react";
import { InlineCode, Markdown, RefMark, RefText, Text, type MarkdownMention, type TextProps } from "../../ui";
import { refOf } from "../../../shared/refs";
import { useHref } from "../shell/navigation";
import { panelRoute, type ProjectKey, type Screen } from "../shell/routes";
import { artifactLinks } from "../artifacts/model";
import { botNamed } from "../../../shared/artifactTarget";
import type { ProjectSummary } from "../../../shared/contracts";
import { useDataIf } from "../../src/data/react";
import type { DataState } from "../../src/data/store";
import type { ChatItem } from "../../src/data/chat";
import { inlineChips } from "./modelChips";
import { useBubbleActions } from "./actions";
import { codeRuns, machineCode, prLinks } from "./format";
import s from "./view.module.css";

type Bots = Readonly<Record<string, ProjectSummary>> | undefined;

/** Small LRU for formatted message markdown (without cross-bot artifact lookups) so remounted rows skip 3 regex passes. */
const SOURCE_MAX = 2000;
const sourceCache = new Map<string, string>();

const source = (text: string, machineId: string | undefined, projectId: string | undefined, bots: Bots, href: (screen: Screen) => string, simple = false): string => {
  const hasArtifact = text.includes("artifact:");
  // The bot's own address says which bot and workspace the links in it open.
  const bot = machineId === undefined || projectId === undefined ? "" : href({ id: "project", project: { machineId, projectId }, message: null });
  const cacheKey = hasArtifact ? undefined : `${simple ? "simple" : "full"}\0${bot}\0${text}`;
  if (cacheKey !== undefined) {
    const hit = sourceCache.get(cacheKey);
    if (hit !== undefined) {
      sourceCache.delete(cacheKey);
      sourceCache.set(cacheKey, hit);
      return hit;
    }
  }
  const md = machineCode(text);
  let out: string;
  if (machineId === undefined || projectId === undefined) {
    out = md;
  } else {
    const project = { machineId, projectId };
    // Another bot's (`artifact:<bot>/<name>`) opens in that bot's panel; one the workspace doesn't list reads as words.
    const linked = hasArtifact
      ? artifactLinks(md, (artifact, version, bot) => {
          const at = bot === undefined ? project : botNamed(bot, Object.values(bots ?? {}));
          return at === undefined ? undefined : href(panelRoute({ machineId: at.machineId, projectId: at.projectId }, { tab: "artifacts", artifact, ...(version === undefined ? {} : { version }) }));
        })
      : md;
    out = prLinks(linked, (pr) => href(panelRoute(project, { tab: "prs", pr })), simple);
  }
  if (cacheKey !== undefined) {
    sourceCache.set(cacheKey, out);
    if (sourceCache.size > SOURCE_MAX) {
      const oldest = sourceCache.keys().next().value;
      if (oldest !== undefined) sourceCache.delete(oldest);
    }
  }
  return out;
};

/** The workspace's bots, for another bot's artifact links; none outside a hub's data or when text has no artifact links. */
const selectBots = (st: DataState | undefined): Bots => st?.projects;
const selectNoBots = (): Bots => undefined;

/**
 * A message in markdown, with its machine tokens set as code and its line breaks kept; parsed once per text. `blocks` (on unless a person wrote
 * it): its fleetd-block fences that reach here didn't show, so they are chips; a person's show as code.
 */
export const Message = memo(function Message({
  text,
  project,
  blocks = true,
  mentions,
  chipMessage,
}: {
  text: string;
  project?: ProjectKey | undefined;
  blocks?: boolean;
  mentions?: readonly MarkdownMention[] | undefined;
  chipMessage?: ChatItem | undefined;
}) {
  const { machineId, projectId } = project ?? {};
  // Only subscribe to `st.projects` when the message actually links an artifact: otherwise activity updates across
  // other bots would re-render every mounted bubble.
  const bots = useDataIf(text.includes("artifact:") ? selectBots : selectNoBots);
  const simple = useBubbleActions()?.simple;
  const href = useHref();
  const md = useMemo(() => {
    const format = (words: string) => source(words, machineId, projectId, bots, href, simple);
    if (!chipMessage) return { source: format(text) };
    const offset = chipMessage.text.length - text.length;
    let cursor = 0;
    let out = "";
    const chips = [];
    for (const chip of inlineChips(chipMessage.text, chipMessage.chips)) {
      if (chip.start < offset) continue;
      out += format(text.slice(cursor, chip.start - offset));
      const start = out.length;
      cursor = chip.end - offset;
      out += text.slice(chip.start - offset, cursor);
      chips.push({ start, end: out.length });
    }
    return { source: out + format(text.slice(cursor)), chips };
  }, [text, machineId, projectId, bots, href, chipMessage, simple]);
  return <Markdown {...md} blocks={blocks} breaks mentions={mentions} />;
});

/** One line of words with its `code` runs set as code, its PR links, and fleetd's ids as chips: no block markdown. */
export const InlineText = memo(function InlineText(props: { text: string; project?: ProjectKey | undefined } & Omit<TextProps, "children">) {
  const { text, project, ...style } = props;
  const { machineId, projectId } = project ?? {};
  const bots = useDataIf(text.includes("artifact:") ? selectBots : selectNoBots);
  const simple = useBubbleActions()?.simple;
  const href = useHref();
  const runs = useMemo(() => codeRuns(source(text, machineId, projectId, bots, href, simple)), [text, machineId, projectId, bots, href, simple]);
  return (
    <Text {...style}>
      {runs.map((r, i) => {
        const kind = r.code ? refOf(r.text) : undefined;
        return kind === "agent" || kind === "order" ? (
          <RefMark key={i} of={{ id: r.text.trim(), kind }} />
        ) : r.code ? (
          <InlineCode key={i}>{r.text}</InlineCode>
        ) : r.href !== undefined ? (
          <a key={i} className={s.link} href={r.href}>
            {r.text}
          </a>
        ) : (
          <RefText key={i} text={r.text} />
        );
      })}
    </Text>
  );
});
