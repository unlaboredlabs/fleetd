// The markdown parser (react-markdown, remark-gfm, micromark): about half the design system's code, so Markdown loads
// it on first use rather than with the app.
import { memo, Suspense, useEffect, useMemo, useState, type ElementType, type JSX, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ContextMenu, ContextMenuCopy, ContextMenuItem } from "../primitives/ContextMenu";
import { toast } from "../primitives/Toast";
import { markdownBlocks } from "./blocks";
import { BLOCK_FENCE } from "../../../shared/contracts";
import { isReportBlockKind, type ReportBlockKind } from "../../../shared/reportBlocks/spec";
import { preloadable } from "../lib/idle";
import { splitMentionsInText } from "../../../shared/mentionRuns";
import { refContexts, refOf, splitRefs, type Ref, type RefContext } from "../../../shared/refs";
import { cx } from "../lib/cx";
import { RefMark } from "../text/Refs";
import { Code, Unshown } from "./Code";
import { InlineCode } from "./InlineCode";
import type { MarkdownMention, MarkdownProps } from "./Markdown";
import s from "./Markdown.module.css";
import ms from "./MarkdownMentions.module.css";

/** A markdown tree's node, as far as `softBreaks` and `refLinks` read it. */
interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  position?: { start: { offset: number }; end: { offset: number } };
  data?: { hName: string; hProperties: Record<string, string> };
}

const markChips = (source: string, chips: NonNullable<MarkdownProps["chips"]>) => () => (tree: Node) => {
  const walk = (node: Node) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type !== "text" || !child.position || !child.value) {
        walk(child);
        return [child];
      }
      const parts: Node[] = [];
      const from = child.position.start.offset;
      let cursor = 0;
      for (const { start, end } of chips) {
        if (start < from || end > child.position.end.offset) continue;
        const label = source.slice(start, end);
        const at = child.value.startsWith(label, start - from) ? start - from : child.value.length - (child.position.end.offset - start);
        if (at < cursor || !child.value.startsWith(label, at)) continue;
        if (cursor < at) parts.push({ type: "text", value: child.value.slice(cursor, at) });
        parts.push({ type: "modelChip", children: [{ type: "text", value: label }], data: { hName: "span", hProperties: { className: cx(ms.mention), "data-model-chip": "" } } });
        cursor = at + label.length;
      }
      if (cursor === 0) return [child];
      if (cursor < child.value.length) parts.push({ type: "text", value: child.value.slice(cursor) });
      return parts;
    });
  };
  walk(tree);
};

/**
 * Each line break inside a paragraph shows as one, as a chat writes it (remark-breaks' rule, and the phone's bubbles):
 * the text's newlines become `break` nodes. Code keeps its own lines; it is never a `text` node.
 */
const softBreaks = () => (tree: Node) => {
  const walk = (node: Node): void => {
    if (node.children === undefined) return;
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type !== "text" || child.value?.includes("\n") !== true) {
        walk(child);
        return [child];
      }
      return child.value.split(/\r?\n/u).flatMap((line, i): Node[] => [...(i === 0 ? [] : [{ type: "break" }]), ...(line === "" ? [] : [{ type: "text", value: line }])]);
    });
  };
  walk(tree);
};

/** A ref link's address: `#ref=T12`. Never a route: `a` draws it. */
const REF_HREF = "#ref=";
const MENTION_HREF = "#mention=";
const refLink = (r: Ref): Node => ({ type: "link", url: `${REF_HREF}${r.id}`, children: [{ type: "text", value: r.id }] });

/**
 * Structured mentions carried by a chat message as `#mention=<index>` links, drawn as inline chips by `a`.
 * Runs before `refLinks` so an id-shaped word inside a bot or person name stays part of the mention.
 */
const mentionLinks = (mentions: readonly MarkdownMention[]) => () => (tree: Node) => {
  const indexed = mentions.map((m, index) => ({ ...m, index }));
  const walk = (node: Node): void => {
    if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type !== "text" || child.value === undefined) {
        walk(child);
        return [child];
      }
      const runs = splitMentionsInText(child.value, indexed);
      if (runs.length === 1 && typeof runs[0] === "string") return [child];
      return runs.map((r): Node =>
        typeof r === "string"
          ? { type: "text", value: r }
          : { type: "link", url: `${MENTION_HREF}${String(r.mention.index)}`, children: [{ type: "text", value: r.text }] },
      );
    });
  };
  walk(tree);
};

const emphasis = (n: Node) => n.type === "strong" || n.type === "emphasis" || n.type === "delete";
const inlineWords = (n: Node): string => n.type === "text" ? n.value ?? "" : emphasis(n) ? (n.children ?? []).map(inlineWords).join("") : "\n";

/**
 * fleetd's ids in the words (T12, W3: shared/refs) as ref links, which `a` draws as the app's chips; an inline code span
 * that is one id alone too. Links keep their words, and code blocks are never text nodes.
 */
const refLinks = () => (tree: Node) => {
  const walk = (node: Node, context?: RefContext): void => {
    if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
    const contexts = context !== undefined || node.children.some(emphasis) ? refContexts(node.children.map(inlineWords), context) : undefined;
    node.children = node.children.flatMap((child, i): Node[] => {
      // A code span of one agent or order id; one of `F12` is a key as often as a file, so stays code.
      const kind = child.type === "inlineCode" && child.value !== undefined ? refOf(child.value) : undefined;
      if (kind === "agent" || kind === "order") return [refLink({ id: (child.value ?? "").trim(), kind })];
      if (child.type !== "text" || child.value === undefined) {
        walk(child, emphasis(child) ? contexts?.[i] : undefined);
        return [child];
      }
      const runs = splitRefs(child.value, contexts?.[i]);
      if (runs.length === 1 && typeof runs[0] === "string") return [child];
      return runs.map((r): Node => (typeof r === "string" ? { type: "text", value: r } : refLink(r)));
    });
  };
  walk(tree);
};

/** A ref link's id back, from its address. */
const refOfHref = (href: string): Ref | undefined => {
  const id = href.slice(REF_HREF.length);
  const kind = refOf(id);
  return kind === undefined ? undefined : { id, kind };
};

const REMARK = [remarkGfm, refLinks];
const REMARK_BREAKS = [remarkGfm, softBreaks, refLinks];

const openLink = (href: string): void => {
  void window.fleetd.openExternal(href).then((outcome) => {
    if (!outcome.ok) toast({ title: "Link not opened", description: outcome.message, tone: "warning", key: "link-refused" });
  });
};

/**
 * A link that main opens in the browser (window.fleetd.openExternal decides which links; nothing navigates the app).
 * A refused link says why in a toast. A link without a web address (react-markdown blanks unsafe schemes) is text.
 * Its right-click menu opens or copies it.
 */
function ExternalLink({ href, children }: { href: string | undefined; children: ReactNode }) {
  if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
  return (
    <ContextMenu
      menu={() => (
        <>
          <ContextMenuItem onSelect={() => openLink(href)}>Open link</ContextMenuItem>
          <ContextMenuCopy text={href}>Copy link</ContextMenuCopy>
        </>
      )}
    >
      <a
        href={href}
        title={href}
        onClick={(e) => {
          e.preventDefault();
          openLink(href);
        }}
      >
        {children}
      </a>
    </ContextMenu>
  );
}

/** An app route (a PR in the panel, chat/format prLinks): the hash router follows it, and its menu opens it. */
function AppLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <ContextMenu menu={() => <ContextMenuItem onSelect={() => (window.location.hash = href)}>Open link</ContextMenuItem>}>
      <a href={href}>{children}</a>
    </ContextMenu>
  );
}

/** The text inside a fenced block's <code> element (react-markdown hands it over as children). */
function fenceOf(children: ReactNode): { code: string; lang: string | null } | null {
  const el = Array.isArray(children) ? (children as ReactNode[])[0] : children;
  if (!el || typeof el !== "object" || !("props" in el)) return null;
  const props = (el as ReactElement<{ className?: string | undefined; children?: ReactNode }>).props;
  const lang = /language-([\w+-]+)/.exec(props.className ?? "")?.[1] ?? null;
  const kids = props.children;
  const code = typeof kids === "string" ? kids : Array.isArray(kids) ? kids.filter((k) => typeof k === "string").join("") : "";
  return { code, lang };
}

// The report blocks' renderer (charts, tiles, heatmaps, diagrams, checks): its own chunk, loaded by the first report
// that holds one.
const ReportBlock = preloadable(() => import("../report/ReportBlock").then((m) => m.ReportBlock));

function ReportFence({ kind, source }: { kind: ReportBlockKind; source: string }) {
  return (
    <Suspense fallback={<div aria-busy="true" />}>
      <ReportBlock kind={kind} source={source} />
    </Suspense>
  );
}

/**
 * A fenced block as code; with `blocks` (unless a person wrote the words), a fleetd-block fence as its chip; with
 * `reports` (an artifact), a ```chart, ```stats, ```heatmap, ```diagram or ```checks fence drawn as its block.
 */
const pre =
  (blocks: boolean, reports: boolean) =>
  ({ children }: { children?: ReactNode }) => {
    const fence = fenceOf(children);
    if (blocks && fence?.lang === BLOCK_FENCE) return <Unshown code={fence.code} />;
    if (reports && fence !== null && isReportBlockKind(fence.lang)) return <ReportFence kind={fence.lang} source={fence.code} />;
    return fence ? <Code code={fence.code} lang={fence.lang} /> : <pre>{children}</pre>;
  };

/**
 * A block of words laid out by its own first strong letter (`dir="auto"`): an Arabic or Hebrew paragraph runs right to
 * left, an English one left to right, whatever the app's own direction.
 */
const auto =
  <T extends "p" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "td" | "th">(Tag: T) =>
  ({ node: _node, ...props }: JSX.IntrinsicElements[T] & { node?: unknown }) => {
    const El = Tag as ElementType;
    return <El dir="auto" {...props} />;
  };

const COMPONENTS: Components = {
  p: auto("p"),
  li: auto("li"),
  h1: auto("h1"),
  h2: auto("h2"),
  h3: auto("h3"),
  h4: auto("h4"),
  h5: auto("h5"),
  h6: auto("h6"),
  blockquote: auto("blockquote"),
  td: auto("td"),
  th: auto("th"),
  pre: pre(false, false),
  code: ({ children }) => <InlineCode>{children}</InlineCode>,
  // An app route stays in the app; a ref link is the app's chip for the id.
  a: ({ href, children }) => {
    const ref = href?.startsWith(REF_HREF) === true ? refOfHref(href) : undefined;
    if (ref !== undefined) return <RefMark of={ref} />;
    return href?.startsWith("#/") ? <AppLink href={href}>{children}</AppLink> : <ExternalLink href={href}>{children}</ExternalLink>;
  },
  // Only reports keep embedded pictures. Remote pictures stay links to their source.
  img: ({ src, alt, title }) => typeof src === "string" && /^data:image\//iu.test(src)
    ? <img src={src} alt={alt ?? ""} title={title} onContextMenu={(e) => e.stopPropagation()} />
    : <ExternalLink href={typeof src === "string" ? src : undefined}>{alt || "image"}</ExternalLink>,
  table: ({ children }) => (
    <div className={s.tableWrap}>
      <table>{children}</table>
    </div>
  ),
};

const WITH_BLOCKS: Components = { ...COMPONENTS, pre: pre(true, false) };
const WITH_REPORTS: Components = { ...COMPONENTS, pre: pre(false, true) };
const WITH_BLOCKS_REPORTS: Components = { ...COMPONENTS, pre: pre(true, true) };

const componentsWithMentions = (blocks: boolean, mentions: readonly MarkdownMention[] | undefined, reports = false): Components => {
  const base = reports ? (blocks ? WITH_BLOCKS_REPORTS : WITH_REPORTS) : blocks ? WITH_BLOCKS : COMPONENTS;
  if (mentions === undefined || mentions.length === 0) return base;
  return {
    ...base,
    a: ({ href, children }) => {
      if (href?.startsWith(MENTION_HREF) === true) {
        const idx = Number(href.slice(MENTION_HREF.length));
        const m = mentions[idx];
        if (m !== undefined) {
          const cls = cx(ms.mention, m.self && ms.mentionSelf, m.href !== undefined && ms.mentionLink);
          return m.href !== undefined ? (
            <a href={m.href} className={cls} data-mention={m.kind} data-mention-self={m.self ? "" : undefined} title={`Open ${m.name}`}>
              {children}
            </a>
          ) : (
            <span className={cls} data-mention={m.kind} data-mention-self={m.self ? "" : undefined}>
              {children}
            </span>
          );
        }
      }
      const ref = href?.startsWith(REF_HREF) === true ? refOfHref(href) : undefined;
      if (ref !== undefined) return <RefMark of={ref} />;
      return href?.startsWith("#/") ? <AppLink href={href}>{children}</AppLink> : <ExternalLink href={href}>{children}</ExternalLink>;
    },
  };
};

/**
 * A small LRU of parsed blocks, keyed by text and how it parses: a row that mounts again (a chat opened again, a message
 * scrolled back into view) reuses its block's elements instead of parsing it again. react-markdown's Markdown is a plain
 * function with no hooks, and its elements hold no state, so one tree serves every mount.
 */
const PARSED_MAX = 2000;
const parsed = new Map<string, ReactElement>();

const mentionCacheKey = (mentions: readonly MarkdownMention[] | undefined): string =>
  mentions === undefined || mentions.length === 0
    ? ""
    : `\0${mentions.map((m) => `${m.kind}:${m.name}:${m.self ? "1" : "0"}:${m.href ?? ""}`).join("\0")}`;

/**
 * Plain-prose check: any block with none of Markdown's inline or block metacharacters, no URL/autolink, no entities,
 * and no fleetd id refs renders identically to ReactMarkdown as `<p dir="auto">...</p>` without invoking micromark.
 */
const MD_SPECIAL = /[*_`[\]<>#|~\\!&:@\r\t]|(?:^|\n)[ ]*(?:[-+=]|\d+[.)]|[ ]{4})|[ ]{2,}\n|\n[ ]|www\./iu;

const plainParagraph = (source: string, breaks: boolean): ReactElement | undefined => {
  if (MD_SPECIAL.test(source)) return undefined;
  const trimmed = source.trim();
  if (trimmed === "" || trimmed.includes("\n\n")) return undefined;
  const runs = splitRefs(trimmed);
  if (runs.length !== 1 || typeof runs[0] !== "string") return undefined;
  if (!breaks || !trimmed.includes("\n")) {
    return <p dir="auto">{trimmed}</p>;
  }
  const lines = trimmed.split("\n");
  const children: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) children.push(<br key={i} />);
    const line = lines[i];
    if (line !== undefined && line !== "") children.push(line);
  }
  return <p dir="auto">{children}</p>;
};

export function parsedBlock(source: string, blocks: boolean, breaks = false, mentions?: readonly MarkdownMention[], reports = false): ReactElement {
  const hasMentions = mentions !== undefined && mentions.length > 0;
  const key = `${blocks ? "1" : "0"}${breaks ? "1" : "0"}${reports ? "1" : "0"}${mentionCacheKey(mentions)}${source}`;
  const hit = parsed.get(key);
  if (hit !== undefined) {
    parsed.delete(key);
    parsed.set(key, hit);
    return hit;
  }
  let tree: ReactElement | undefined;
  if (!hasMentions) tree = plainParagraph(source, breaks);
  if (tree === undefined) {
    const plugins = hasMentions
      ? breaks
        ? [remarkGfm, softBreaks, mentionLinks(mentions), refLinks]
        : [remarkGfm, mentionLinks(mentions), refLinks]
      : breaks
        ? REMARK_BREAKS
        : REMARK;
    tree = ReactMarkdown({
      children: source,
      remarkPlugins: plugins,
      components: componentsWithMentions(blocks, mentions, reports),
      urlTransform: (url, key, node) => reports && node.tagName === "img" && key === "src" && /^data:image\//iu.test(url) ? url : defaultUrlTransform(url),
      skipHtml: true,
    });
  }
  parsed.set(key, tree);
  if (parsed.size > PARSED_MAX) {
    const oldest = parsed.keys().next().value;
    if (oldest !== undefined) parsed.delete(oldest);
  }
  return tree;
}

const Block = memo(function Block({
  source,
  blocks,
  breaks,
  mentions,
  reports,
}: {
  source: string;
  blocks: boolean;
  breaks: boolean;
  mentions?: readonly MarkdownMention[] | undefined;
  reports: boolean;
}) {
  return parsedBlock(source, blocks, breaks, mentions, reports);
});

/**
 * First-frame block budget for very long documents (e.g. 70 KB Markdown artifacts): fills multiple screens above the
 * fold immediately while streaming the remaining blocks in chunks over the next animation frames.
 */
const INITIAL_BLOCKS = 40;
const CHUNK_BLOCKS = 60;

/** Block by block: a reply streaming in re-parses only its last block, the one still growing. */
export default function MarkdownBody({
  source,
  blocks = true,
  breaks = false,
  mentions,
  chips,
  reports = false,
}: {
  source: string;
  blocks?: boolean;
  breaks?: boolean;
  mentions?: readonly MarkdownMention[] | undefined;
  chips?: MarkdownProps["chips"];
  reports?: boolean;
}) {
  const parts = useMemo(() => chips?.length ? [] : markdownBlocks(source), [source, chips]);
  const hasRaf = typeof requestAnimationFrame === "function";
  const [shown, setShown] = useState(() => (hasRaf && parts.length > INITIAL_BLOCKS ? INITIAL_BLOCKS : parts.length));
  const [prevParts, setPrevParts] = useState(parts);
  if (parts !== prevParts) {
    setPrevParts(parts);
    // Growing a streaming message keeps everything already shown; swapping to a new huge document starts at INITIAL_BLOCKS.
    const nextShown =
      !hasRaf || parts.length <= INITIAL_BLOCKS
        ? parts.length
        : prevParts.length > 0 && parts[0] === prevParts[0]
          ? Math.max(shown, INITIAL_BLOCKS)
          : INITIAL_BLOCKS;
    if (nextShown !== shown) setShown(nextShown);
  }
  const limit = hasRaf ? Math.min(shown, parts.length) : parts.length;
  useEffect(() => {
    if (limit >= parts.length) return;
    const id = requestAnimationFrame(() => setShown((n) => Math.min(parts.length, n + CHUNK_BLOCKS)));
    return () => cancelAnimationFrame(id);
  }, [limit, parts.length]);
  // By position: a streaming message only grows at its end, so every block before the last keeps its key and text.
  const slice = limit < parts.length ? parts.slice(0, limit) : parts;
  if (chips?.length) return <ReactMarkdown remarkPlugins={[remarkGfm, markChips(source, chips), softBreaks, mentionLinks(mentions ?? []), refLinks]} components={componentsWithMentions(blocks, mentions, reports)} skipHtml>{source}</ReactMarkdown>;
  return slice.map((b, i) => <Block key={i} source={b} blocks={blocks} breaks={breaks} mentions={mentions} reports={reports} />);
}
