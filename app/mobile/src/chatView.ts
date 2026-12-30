// A chat as the phone lays it out, iMessage's way: a lead message of several parts is several bubbles, and its blocks
// are cards (a pull request, a checklist, a table, a chart, an ask with its buttons, a file, a share link's preview; a diff or clip is for the desktop,
// said in words). Messages from one side in a burst group, tight; a time line goes over a group once time passed;
// and the desktop's turn line shows while the lead works. Pure, so it is unit-tested.
import { botLine, connectAsk, type ConnectAsk, CONNECTS, isArchived, emptyChat, greeting, holds, openWindow, pageWindow, proposal, questionParts, streamWords as unmarked, windowJoins, workedFor, type Chat, type ChatHistoryOutput, type ChatItem, type ChatMessage, type ChatWindow, type HubError, type ProjectSummary } from "./desktop";
import { fenceView, parseMarkdown, previewText, UNSHOWN } from "./markdown";
import { keyOf } from "./projectKey";

/** What a chat offers to say first: about its code once a repo of it has a remote, else (and in Simple view) not. */
export const chatStarters = (bot: Pick<ProjectSummary, "repos" | "simpleMode"> | undefined): readonly string[] =>
  bot?.simpleMode !== true && bot?.repos?.some((repo) => repo.repoKey !== undefined) === true
    ? ["What are you working on?", "Show me the open pull requests", "What failed in CI?"]
    : ["Build me a small tool I can open in the browser", "Research something and write it up for me", "Draft a launch checklist"];

/** A bot nobody can write to: archived, or deleted by someone else while its chat was open. */
export const isPutAway = (bot: ProjectSummary | undefined, deletedByOther: boolean): boolean => (bot === undefined ? deletedByOther : isArchived(bot));

/**
 * Who an agent message is from: another bot's lead texting this one ("Lead of Shop"), this bot's lead texting
 * another's ("Lead to Shop"), or the agent that wrote it.
 */
export const agentName = (m: ChatMessage | undefined): string =>
  m?.lead === undefined ? (m?.by ?? "Agent") : m.lead.to !== undefined ? `Lead to ${m.lead.to}` : `Lead of ${m.by ?? "another bot"}`;

export type Bubble =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "ask"; readonly question: string; readonly options: readonly string[]; readonly dismissed?: boolean; readonly connect?: ConnectAsk; readonly connected?: boolean }
  | { readonly kind: "pr"; readonly repo: string; readonly number: number; readonly title: string | undefined }
  | { readonly kind: "checklist"; readonly title: string | undefined; readonly items: ReadonlyArray<{ readonly done: boolean; readonly text: string }> }
  | { readonly kind: "table"; readonly title: string | undefined; readonly columns: readonly string[]; readonly rows: ReadonlyArray<readonly string[]> }
  // `source`: the chart as a report's block spells it, which the reports' own chart reads (ui/report/ReportBlock).
  | { readonly kind: "chart"; readonly title: string; readonly source: string }
  | { readonly kind: "block"; readonly text: string }
  // `aspect`: its width over its height as the hub read them from the file, so its box is its own size before the picture comes.
  | { readonly kind: "image"; readonly attachmentId: string; readonly name: string; readonly caption?: string | undefined; readonly aspect?: number | undefined }
  | { readonly kind: "file"; readonly attachmentId: string; readonly name: string; readonly mime: string; readonly bytes: number }
  | { readonly kind: "preview"; readonly name: string; readonly label: string | undefined; readonly port: number | undefined };

const BLOCK_WORDS: Readonly<Record<string, string>> = {
  diff: "A diff",
  agent: "An agent",
  clip: "A clip",
};

export const bubbles = (item: Pick<ChatItem, "text" | "message">): readonly Bubble[] => partBubbles(item).map((b) => b.bubble);

type OpenParts = ReadonlyMap<string, ReadonlySet<number>>;

/** The parts of the lead's messages that still wait for an answer, by message, of those `asks` names in each. */
const openParts = (items: readonly ChatItem[], asks: (message: ChatMessage) => readonly number[]): OpenParts => {
  const open = new Map<string, Set<number>>();
  const owners = new Map<string, string>();
  for (const item of items) {
    if (item.message?.history) continue;
    if (item.author === "human" && item.state !== "failed") {
      const target = item.message?.replyTo ?? item.replyTo;
      if (target) open.get(target.messageId)?.delete(target.part);
      else for (const id of open.keys()) {
        if (!owners.has(id) || owners.get(id) === item.message?.person?.personId) open.delete(id);
      }
    } else if (item.author === "lead" && item.message !== undefined) {
      const parts = asks(item.message);
      if (parts.length === 0) continue;
      if (item.message.for) owners.set(item.id, item.message.for.personId);
      open.set(item.id, new Set(parts));
    }
  }
  return open;
};

/** The cards that still take an answer. */
export const openAskParts = (items: readonly ChatItem[]): OpenParts =>
  openParts(items, (m) => (m.parts ?? []).flatMap((part, index) => (part.block?.kind === "ask" && !part.dismissed ? [index] : [])));

/** What the lead asked in its own words and still waits for, as the hub counts it (rules.ts unanswered). */
export const openWordParts = (items: readonly ChatItem[]): OpenParts => {
  const hello = greeting(items.flatMap((item) => item.message ?? []));
  return openParts(items, (m) => (m.messageId === hello || m.state !== "final" || m.history !== undefined || m.item !== undefined || m.vaultImport !== undefined ? [] : questionParts(m.text, m.parts).flatMap(({ part }) => (m.parts?.[part]?.block === undefined ? [part] : []))));
};

/** A message's bubbles, each with the part it came from. */
export const partBubbles = (item: Pick<ChatItem, "text" | "message">): ReadonlyArray<{ readonly bubble: Bubble; readonly part: number }> => {
  const parts = item.message?.parts;
  if (parts === undefined || parts.length === 0 || item.message?.state === "streaming") {
    // While it streams the hub hasn't taken out yet the mark a bubble opens with to say which ask it answers.
    const text = item.message?.state === "streaming" ? unmarked(item.text) : item.text;
    return text.trim() === "" ? [] : [{ bubble: { kind: "text", text }, part: 0 }];
  }
  return parts.flatMap((p, part) => partBubble(item.text, p).map((bubble) => ({ bubble, part })));
};

// Older hubs may still send the raw stream.
export { unmarked };

const partBubble = (text: string, p: NonNullable<NonNullable<ChatItem["message"]>["parts"]>[number]): Bubble[] => {
  const block = p.block;
  if (block === undefined) {
    const words = text.slice(p.start, p.end).trim();
    // A block that didn't show, alone in its part, holding no words to show instead: a card saying so, as for a kind
    // the phone doesn't draw. One with words shows them, as its markdown does (`fenceView`).
    const [only, ...more] = parseMarkdown(words);
    if (only !== undefined && more.length === 0 && fenceView(only, { blocks: true }) === "unshown") return [{ kind: "block", text: UNSHOWN }];
    return words === "" ? [] : [{ kind: "text", text: words }];
  }
  switch (block.kind) {
    case "ask": {
      const connect = block.connect !== undefined && block.connect in CONNECTS ? connectAsk(block) : undefined;
      return [{ kind: "ask", question: block.question, options: block.options ?? ["Approve", "Deny"], ...(p.dismissed ? { dismissed: true } : {}), ...(connect !== undefined ? { connect } : {}), ...(p.connected ? { connected: true } : {}) }];
    }
    case "pr":
      return [{ kind: "pr", repo: block.repo, number: block.number, title: block.title }];
    case "checklist":
      return [{ kind: "checklist", title: block.title, items: block.items }];
    case "table":
      return [{ kind: "table", title: block.title, columns: block.columns, rows: block.rows }];
    case "chart":
      return [{ kind: "chart", title: block.title, source: JSON.stringify({ title: block.title, chart: block.chart, unit: block.unit, x: block.x, series: block.series }) }];
    case "image":
      return [{ kind: "image", attachmentId: block.attachmentId, name: block.caption ?? "Image", caption: block.caption, aspect: aspectOf(block.width, block.height) }];
    case "file":
      return [{ kind: "file", attachmentId: block.attachmentId, name: block.name ?? block.caption ?? "File", mime: block.mime ?? "", bytes: block.bytes ?? 0 }];
    case "preview":
      return [{ kind: "preview", name: block.name, label: block.label, port: block.port }];
    default:
      return [{ kind: "block", text: `${BLOCK_WORDS[block.kind] ?? "Something"} the desktop app shows.` }];
  }
};

/**
 * A message's files, as bubbles of their own after its words: pictures shown, anything else as a file to open. One a
 * workspace sent without its type or size (a newer or an older one than this build) is a file, never a throw: this
 * draws in every chats list row.
 */
export const attachmentBubbles = (item: Pick<ChatItem, "attachments">): readonly Bubble[] =>
  (item.attachments ?? []).map((a): Bubble => {
    const mime = typeof a.mime === "string" ? a.mime : "";
    const name = typeof a.name === "string" ? a.name : "File";
    return mime.startsWith("image/") ? { kind: "image", attachmentId: a.attachmentId, name, aspect: aspectOf(a.width, a.height) } : { kind: "file", attachmentId: a.attachmentId, name, mime, bytes: typeof a.bytes === "number" ? a.bytes : 0 };
  });

/** A picture a strip shows and the viewer pages through. */
export type Picture = { readonly attachmentId: string; readonly name: string; readonly caption?: string | undefined };

const pictureOf = (b: Bubble): Picture | undefined => (b.kind === "image" ? { attachmentId: b.attachmentId, name: b.name, caption: b.caption } : undefined);

/** The pictures sent with a message as one strip (ui/Media.tsx ImageStrip), where there are two or more; else none. */
export const sentStrip = (files: readonly Bubble[]): readonly Picture[] | undefined => {
  const pictures = files.flatMap((b) => pictureOf(b) ?? []);
  return pictures.length > 1 ? pictures : undefined;
};

/**
 * A message's bubbles as they show: two or more pictures in a row fold into one strip, the run's first standing for it.
 * `breaks` says an item starts a stack of its own (a quote of the person's message over it), which ends a run.
 */
export const foldPictures = <T>(items: readonly T[], bubbleOf: (t: T) => Bubble, breaks: (t: T) => boolean = () => false): ReadonlyArray<{ readonly item: T; readonly n: number; readonly strip?: readonly Picture[] }> => {
  const out: Array<{ readonly item: T; readonly n: number; readonly strip?: readonly Picture[] }> = [];
  for (let n = 0; n < items.length; n++) {
    const item = items[n]!;
    let end = n + 1;
    if (bubbleOf(item).kind === "image") while (end < items.length && bubbleOf(items[end]!).kind === "image" && !breaks(items[end]!)) end++;
    if (end - n < 2) out.push({ item, n });
    else {
      out.push({ item, n, strip: items.slice(n, end).flatMap((x) => pictureOf(bubbleOf(x)) ?? []) });
      n = end - 1;
    }
  }
  return out;
};

/** A picture's width over its height, from the hub's numbers: undefined unless both are there and sound. */
export const aspectOf = (width: unknown, height: unknown): number | undefined =>
  typeof width === "number" && typeof height === "number" && width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : undefined;

/** A file's size as Files words it. */
export const fileSize = (n: number): string => (n < 1024 ? `${String(n)} bytes` : n < 1_048_576 ? `${String(Math.round(n / 1024))} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

// Replies, as the desktop app writes them (screens/chat/bubbles.ts): the quoted bubble's first line as a markdown
// quote, a blank line, then your words, so every client shows it; chat_send's replyTo names the bubble for the lead.

const QUOTE_MAX = 90;

/** A bubble's first line as plain words, for its quote: markdown marks and fences out, cut to a line. */
export const quoteOf = (text: string): string => {
  const line =
    text
      .replace(/```[\s\S]*?(```|$)/gu, " ")
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,2}[.)]\s+)/u, "")
          .replace(/[*_~`]/gu, "")
          .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
          .trim(),
      )
      .find((l) => l !== "") ?? "";
  return line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX - 1).trimEnd()}…` : line;
};

/** Another teammate who wrote this human message in a shared chat; undefined for your own messages or hubs before people. */
export const otherPersonOf = (item: Pick<ChatItem, "author" | "message">, me?: string): { readonly personId: string; readonly name: string } | undefined => {
  const p = item.author === "human" ? item.message?.person : undefined;
  return p !== undefined && me !== undefined && p.personId !== me ? p : undefined;
};

/**
 * Whether a message is a text between two bots' leads (`project_message`): rendered as just its quiet centred
 * "Message to / Message from" label until tapped to expand in place, rather than as a speech bubble.
 */
export const isBotRelay = (item: Pick<ChatItem, "author" | "message">): boolean =>
  item.author === "agent" && item.message?.lead !== undefined;

export const directReplyOf = (item: Pick<ChatItem, "author" | "message">) =>
  item.author === "agent" && item.message?.lead === undefined ? item.message?.mentionFrom : undefined;

/**
 * Who else wrote in the chat: another bot's lead texting this one, this bot's lead texting another's (its copy, "to"),
 * or an agent or integration. Undefined for the chat's own lead and human messages (use `otherPersonOf` for teammates).
 */
export const senderOf = (item: Pick<ChatItem, "author" | "message">): { readonly way: "from" | "to"; readonly name: string } | undefined => {
  if (item.author !== "agent") return undefined;
  const m = item.message;
  if (m?.lead?.to !== undefined) return { way: "to", name: m.lead.to };
  return { way: "from", name: m?.by ?? (m?.lead === undefined ? "an agent" : "another bot") };
};

/**
 * The person's message a lead's bubble answers (`answers`, on the part, or on the message when it is one bubble), for
 * the quote over it. The hub keeps one only where it says something: never for the person's latest message before the
 * reply, so the phone draws whatever it finds.
 */
export interface Answers {
  readonly messageId: string;
  readonly quote: string;
  /** Who asked, by first name: only in a chat more than one person writes in. */
  readonly by?: string;
}
type WithAnswers = { readonly answers?: Answers };

export const answersOf = (m: ChatMessage | undefined, part: number): Answers | undefined => {
  if (m === undefined) return undefined;
  const parts = m.parts;
  const a = parts === undefined || parts.length === 0 ? (part === 0 ? (m as WithAnswers).answers : undefined) : (parts[part] as WithAnswers | undefined)?.answers;
  if (a === undefined || typeof a.messageId !== "string" || typeof a.quote !== "string" || a.quote.trim() === "") return undefined;
  return typeof a.by === "string" && a.by.trim() !== "" ? { messageId: a.messageId, quote: a.quote, by: a.by } : { messageId: a.messageId, quote: a.quote };
};

/** Your words as a reply to a bubble: its quote, a blank line, then what you wrote. */
export const replyText = (quote: string, text: string): string => (quote === "" ? text : `> ${quote}\n\n${text}`);

/**
 * What a send carries: the words without blank lines or spaces at their ends (the first line's indent kept in a message
 * of more lines), under the quote of the bubble it replies to, and which bubble that is; null with nothing to send. A
 * photo goes with no words. A quick answer names its own bubble without quoting it.
 */
export const outgoing = (
  body: string,
  files: number,
  reply: { readonly id: string; readonly part: number; readonly quote: string } | undefined,
): { readonly text: string; readonly replyTo: { readonly messageId: string; readonly part: number } | undefined } | null => {
  // Blank lines at either end go; in a message of more lines, its first line's indent (a code block's) stays.
  const lines = body.replace(/^\s*\n/u, "").trimEnd();
  const words = lines.includes("\n") ? lines : lines.trim();
  if (words === "" && files === 0) return null;
  if (reply === undefined) return { text: words, replyTo: undefined };
  return { text: words === "" ? replyText(reply.quote, "").trim() : replyText(reply.quote, words), replyTo: { messageId: reply.id, part: reply.part } };
};

/**
 * Whether a send keeps the thread where it is: a reply sent from further up does, so the next older bubble can be
 * answered too, and the button down shows it went. Any other send, and a reply at the newest end, goes to the newest.
 */
export const sendStays = (reply: boolean, away: boolean): boolean => reply && away;

/**
 * Whether the button down still says such a reply was sent: until the lead answers after it (`sinceSent`, counted from
 * the reply's own send, not from where the reader scrolled up) or the reader is down.
 */
export const sentSays = (atNewest: boolean, sinceSent: number): boolean => !atNewest && sinceSent === 0;

/** A message that replies to a bubble: the quote and the words under it; undefined for any other text. */
export const replyOf = (text: string): { readonly quote: string; readonly body: string } | undefined => {
  const m = /^> ([^\n]+)\n\n(?!>)([\s\S]*\S[\s\S]*)$/u.exec(text);
  return m === null ? undefined : { quote: m[1] ?? "", body: m[2] ?? "" };
};

/**
 * The line under a row of the person's own, for what stays: a send that didn't go (its ! offers Try Again and Delete).
 * A lead that can't take it yet is the bot's to say, in the reply's place (WakeRow.tsx). Nothing while it goes, as in
 * Messages: a line that came and went under each send would bounce the thread. A slow one has its mark beside the
 * bubble instead (sendWait).
 */
export const sendNote = (item: Pick<ChatItem, "state" | "error">): string | undefined => {
  switch (item.state) {
    case "pending":
    case "queued":
    case "reconnecting":
      return undefined;
    case "unanswered":
      return "Not sent: the workspace didn't answer.";
    case "failed":
      return `Not sent: ${item.error?.message ?? "the workspace refused it."}`;
    default:
      return undefined;
  }
};

/** How long a send goes before it says so: one the hub takes sooner shows nothing at all. */
export const SLOW_SEND_MS = 1_000;

/**
 * A send still on its way: what its mark beside the bubble says (VoiceOver reads it), and how long until it shows, 0
 * once it has gone SLOW_SEND_MS. Undefined once the hub has it, or it failed. The mark sits out of the row's layout, so
 * neither its coming nor its going moves the thread; the bar under the chat's name says when the link is down.
 */
export const sendWait = (item: Pick<ChatItem, "state" | "at">, nowMs: number): { readonly words: string; readonly inMs: number } | undefined => {
  const words =
    item.state === "pending"
      ? "Sending…"
      : item.state === "queued"
        ? "Not connected: it sends when the workspace is back."
        : item.state === "reconnecting"
          ? "The connection dropped: it sends again when the workspace is back."
          : undefined;
  return words === undefined ? undefined : { words, inMs: Math.max(0, msOf(item.at) + SLOW_SEND_MS - nowMs) };
};

/** Where a person's message came from when it wasn't typed in an app or the CLI, as the desktop says it. */
const VIA: Partial<Record<string, string>> = { share: "the Share Sheet", shortcuts: "Shortcuts" };

/** The quiet line under a person's message sent from outside the app: "via Shortcuts", "via the Share Sheet". */
export const viaNote = (item: Pick<ChatItem, "author" | "message">): string | undefined => {
  const via = item.author === "human" && item.message?.client !== undefined ? VIA[item.message.client] : undefined;
  return via === undefined ? undefined : `via ${via}`;
};

/** A message as the chats list's one line: its text without markdown, or what its card is. */
export const previewOf = (item: Pick<ChatItem, "text" | "message" | "author"> & Partial<Pick<ChatItem, "attachments">>): string => {
  const inline = item.message?.item;
  if (inline?.kind === "command_approval") {
    // A proposed bot's card stays in the chat once it is answered, and the line says how it went, as the card does.
    const made = inline.permission?.preview === undefined ? undefined : proposal(inline.permission.preview);
    return made === undefined ? (inline.state === "open" ? "Asks for your approval" : "") : botLine(made, inline);
  }
  if (inline?.kind === "secret_request") return "Asks for a secret";
  const reply = item.author === "human" ? replyOf(item.text) : undefined;
  const shown = reply === undefined ? item : { ...item, text: reply.body };
  const line = [...bubbles(shown), ...attachmentBubbles({ attachments: item.attachments ?? [] })]
    .map((b) => {
      switch (b.kind) {
        case "text":
          return previewText(b.text, { blocks: item.author !== "human", streaming: item.message?.state === "streaming" });
        case "ask":
          return b.question;
        case "pr":
          return `Pull request #${String(b.number)}${b.title === undefined ? "" : `: ${b.title}`}`;
        case "checklist":
        case "table":
          return b.title ?? (b.kind === "table" ? "A table" : "A checklist");
        case "chart":
          return b.title;
        case "block":
          return b.text;
        case "image":
          return b.caption ?? "Photo";
        case "file":
          return b.name;
        case "preview":
          return b.label ?? "A preview";
      }
    })
    .filter((s) => s !== "")
    .join(" ");
  return item.author === "human" && line !== "" ? `You: ${line}` : line;
};

/** The message whose card answers a request (an approval, a secret, a sign-in): where a tapped one opens its chat. Undefined: not in what's read. */
export const cardOf = (items: readonly Pick<ChatItem, "message">[], requestId: string): string | undefined =>
  items.find((i) => i.message?.item !== undefined && "requestId" in i.message.item && i.message.item.requestId === requestId)?.message?.messageId;

/**
 * Where a chat opened at a message (a search hit) or an approval (its notification) lands: the message, once it is
 * read; `older` while an approval's card is further back than the pages read, so one more is read; undefined when
 * there is nothing to land on (the card isn't in the chat, or its page can't be read now), so the chat opens as usual.
 */
export const landingOf = (
  items: readonly Pick<ChatItem, "message">[],
  want: { readonly messageId?: string | undefined; readonly requestId?: string | undefined },
  chat: { readonly hasOlder: boolean; readonly failed: boolean },
): string | "older" | undefined => {
  if (want.messageId !== undefined) return want.messageId;
  if (want.requestId === undefined) return undefined;
  const card = cardOf(items, want.requestId);
  if (card !== undefined) return card;
  return chat.hasOlder && !chat.failed ? "older" : undefined;
};

/** Which side a row sits on: your own on the right, the lead's, agents' and teammates' on the left, the rest centred. */
type Side = "me" | "them" | "center";

const sideOf = (item: Pick<ChatItem, "author" | "kind" | "message">, me?: string): Side =>
  item.kind !== "message" ? "center" : item.author === "human" ? (otherPersonOf(item, me) === undefined ? "me" : "them") : item.author === "system" ? "center" : "them";

export type ThreadRow =
  /** Time passed: a new day starts, or an hour since the message before (TIME_GAP_MS). Worded by timeLine. */
  | { readonly t: "time"; readonly id: string; readonly at: string }
  /**
   * `worked`: the reply a turn ended with, how long the turn took ("4m 12s"), shown with its time (ui/Reveal.tsx).
   * `afterRelay`: the row right before this one was also a bot-to-bot relay, so consecutive relays stack tightly.
   * `relays`: one of two or more texts back to back with the same bot (relayRuns), drawn as one line until opened.
   * `head`: an incoming bubble whose sender's header (avatar and name) goes over it: the sender changed (headOf).
   */
  | { readonly t: "item"; readonly id: string; readonly item: ChatItem; readonly side: Side; readonly first: boolean; readonly worked?: string; readonly afterRelay?: boolean; readonly relays?: RelayRun; readonly head?: boolean }
  /** Where what you haven't read starts, as chat apps' "Unread Messages" bar. */
  | { readonly t: "unread"; readonly id: string }
  /** A screen asking for the person now, where it asked: its card (screens/ScreenCards.tsx). */
  | { readonly t: "screen"; readonly id: string; readonly sessionId: string };

/**
 * Whether two rows draw the same: the thread makes its rows anew with each change (a streamed word), and a row that is
 * the same draws nothing again. A row's message is made anew too, from the same hub message and fields.
 */
export const sameRow = (a: ThreadRow, b: ThreadRow): boolean => {
  if (a === b) return true;
  if (a.t !== b.t || a.id !== b.id) return false;
  if (a.t === "item" && b.t === "item")
    return a.side === b.side && a.first === b.first && a.head === b.head && a.worked === b.worked && a.afterRelay === b.afterRelay && sameRun(a.relays, b.relays) && sameItem(a.item, b.item);
  if (a.t === "time" && b.t === "time") return a.at === b.at;
  return true;
};

/**
 * Texts back to back with one bot, sent or received: drawn as one line, "3 messages with Shop", that opens to each.
 * `key`: the first text's row, so the run stays open as it grows; `head`: this row is that first one, which draws the
 * line; `ids`: every text's message, to open them all with it.
 */
export interface RelayRun {
  readonly key: string;
  readonly bot: string;
  readonly head: boolean;
  readonly ids: readonly string[];
}

const sameRun = (a: RelayRun | undefined, b: RelayRun | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.key === b.key && a.bot === b.bot && a.head === b.head && a.ids.length === b.ids.length);

/** The other bot a lead-to-lead text is with, sent or received; undefined for any other message. */
const relayWith = (item: ChatItem): string | undefined => (isBotRelay(item) ? (senderOf(item)?.name ?? "another bot") : undefined);

/**
 * The rows with each run of two or more texts back to back with the same bot marked as one; any row between breaks it
 * (a screen card too: withScreens marks them again, unmarking a text left alone).
 */
const relayRuns = (rows: ThreadRow[]): ThreadRow[] => {
  const out: ThreadRow[] = [];
  let run: Array<Extract<ThreadRow, { t: "item" }>> = [];
  let bot: string | undefined;
  const flush = () => {
    const [head] = run;
    const other = bot;
    if (head !== undefined && other !== undefined && run.length > 1) {
      const ids = run.map((r) => r.item.id);
      out.push(...run.map((r, n) => ({ ...r, relays: { key: head.id, bot: other, head: n === 0, ids } })));
    } else out.push(...run.map(({ relays: _, ...alone }) => alone));
    run = [];
  };
  for (const row of rows) {
    const other = row.t === "item" && row.side === "them" ? relayWith(row.item) : undefined;
    if (other === undefined || other !== bot) flush();
    bot = other;
    if (other !== undefined && row.t === "item") run.push(row);
    else out.push(row);
  }
  flush();
  return out;
};

/**
 * The rows with each given screen's card where it stands (the few asking for the person now: screen.ts chatScreens):
 * after the last message before it, the newest after the newest message. One before the oldest message
 * read waits for its page, unless there are no older ones. Nothing pins a screen over the composer: the thread scrolls
 * it away as any message, and the chat's bar says how many are live (screens/ScreenCards.tsx ScreensLive).
 */
export const withScreens = (
  rows: readonly ThreadRow[],
  screens: readonly { readonly id: string; readonly at: string }[],
  hasOlder: boolean,
): ThreadRow[] => {
  if (screens.length === 0) return [...rows];
  const byTime = [...screens].sort((a, b) => msOf(a.at) - msOf(b.at));
  // Each row's next message (its own, or the one a time line or the unread bar stands over): a card goes before the
  // lines over the message after it.
  const ahead: (ChatItem | undefined)[] = [];
  for (let i = rows.length - 1, after: ChatItem | undefined; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.t === "item") after = row.item;
    ahead[i] = after;
  }
  const firstItem = rows.find((r) => r.t === "item");
  const out: ThreadRow[] = [];
  let next = 0;
  for (const [i, row] of rows.entries()) {
    const item = ahead[i];
    while (item !== undefined && next < byTime.length && msOf(byTime[next]!.at) < msOf(item.at)) {
      const s = byTime[next]!;
      if (firstItem?.t !== "item" || item !== firstItem.item || !hasOlder) out.push({ t: "screen", id: `screen:${s.id}`, sessionId: s.id });
      next += 1;
    }
    out.push(row);
  }
  for (const s of byTime.slice(next)) out.push({ t: "screen", id: `screen:${s.id}`, sessionId: s.id });
  return relayRuns(out);
};

const sameItem = (a: ChatItem, b: ChatItem): boolean =>
  a === b ||
  (a.id === b.id &&
    a.author === b.author &&
    a.kind === b.kind &&
    a.text === b.text &&
    a.at === b.at &&
    a.attachments === b.attachments &&
    a.state === b.state &&
    a.error === b.error &&
    a.clientRequestId === b.clientRequestId &&
    a.delivery === b.delivery &&
    a.leadWaiting === b.leadWaiting &&
    a.mentions === b.mentions &&
    a.chips === b.chips &&
    a.message === b.message);

/** Messages this close together are one burst. */
const GROUP_MS = 5 * 60_000;

/** This long since the message before, the thread says the time again over the next (the desktop's rule too). */
export const TIME_GAP_MS = 60 * 60_000;

const parsedMs = new Map<string, number>();
const msOf = (at: string): number => {
  const hit = parsedMs.get(at);
  if (hit !== undefined) return hit;
  const ms = Date.parse(at);
  const out = Number.isNaN(ms) ? 0 : ms;
  if (parsedMs.size >= 10_000) parsedMs.clear();
  parsedMs.set(at, out);
  return out;
};

/** Who wrote it, as grouping sees it: two agents' or two teammates' messages don't group, nor the lead's with theirs. */
const voice = (item: ChatItem): string => {
  if (directReplyOf(item) !== undefined) return `direct:${item.id}`;
  return `${item.author}:${item.author === "agent" ? agentName(item.message) : item.author === "human" ? (item.message?.person?.personId ?? "") : ""}`;
};

/**
 * Who an incoming bubble's header names, by identity, never by display name: the lead, a teammate by person id, an agent
 * by the key that wrote it, a visiting bot by its project (each reply still carries its own source link). Undefined
 * for what draws no header: your own, the centred lines, bot-to-bot texts and the cards a message can be.
 */
const headOf = (item: ChatItem, me?: string): string | undefined => {
  if (sideOf(item, me) !== "them" || isBotRelay(item)) return undefined;
  const m = item.message;
  if (m?.item !== undefined || m?.skillSaved !== undefined || m?.setupChanged !== undefined || m?.artifact !== undefined || m?.vaultImport !== undefined || m?.remembered?.hold === "waiting") return undefined;
  const origin = directReplyOf(item);
  return origin === undefined ? voice(item) : `direct:${keyOf(origin)}`;
};

const joins = (a: ChatItem | undefined, b: ChatItem | undefined, me?: string): boolean =>
  a !== undefined && b !== undefined && sideOf(a, me) !== "center" && sideOf(a, me) === sideOf(b, me) && voice(a) === voice(b) && msOf(b.at) - msOf(a.at) < GROUP_MS;

/** A turn's reply is written just before it ends; the hub may stamp the two a moment apart either way. */
const REPLY_SLACK_MS = 2_000;

/**
 * The rows to draw, oldest first. What the lead is doing is no row: it is a line over the composer (screens/TurnLine.tsx),
 * so the thread never moves for it. `worked`: the lead's latest turn seen to its end, whose reply (its newest message
 * written in it) wears how long it took; a reply whose run closed an order wears the order's whole time instead. `readSeq`: what was read when the chat opened; the unread bar goes before the
 * first message from the other side after it. A time line goes over the first message, where a new day starts in the
 * clock's zone, and where an hour passed since the message before: one quiet centred line, never one per bubble.
 */
export const threadRows = (
  items: readonly ChatItem[],
  worked?: { readonly since: number; readonly until: number; readonly ms?: number },
  readSeq?: number,
  clock: Pick<Clock, "timeZone"> = {},
  me?: string,
): ThreadRow[] => {
  const rows: ThreadRow[] = [];
  const reply =
    worked === undefined
      ? -1
      : items.findLastIndex((i) => i.author === "lead" && i.kind === "message" && i.state !== "streaming" && msOf(i.at) >= worked.since && msOf(i.at) <= worked.until + REPLY_SLACK_MS);
  // How long it worked toward the reply, the cut runs it carried on from included (store.ts turnWorked.ms).
  const stamp = worked === undefined ? undefined : workedFor(worked.ms ?? worked.until - worked.since);
  let prev: ChatItem | undefined;
  // The header over the bubbles before, to repeat it only where the sender changes: a time line alone doesn't.
  let prevHead: string | undefined;
  let prevDay = 0;
  let any = false;
  const firstUnread = readSeq === undefined ? -1 : items.findIndex((i) => sideOf(i, me) === "them" && i.kind === "message" && (i.message?.seq ?? 0) > readSeq);
  for (const [i, item] of items.entries()) {
    if (i === firstUnread) rows.push({ t: "unread", id: "unread" });
    const day = dayAt(item.at, clock);
    const timed = !any || day !== prevDay || (prev !== undefined && msOf(item.at) - msOf(prev.at) >= TIME_GAP_MS);
    if (timed) rows.push({ t: "time", id: `time:${item.at}`, at: item.at });
    any = true;
    prevDay = day;
    const side = sideOf(item, me);
    // Under a time line a group starts afresh, so the line has a group's space below it as above.
    const first = timed || i === firstUnread || !joins(prev, item, me);
    // The reply that closed an order, whenever it was: the order's whole time, as the hub stored it with the message, never
    // the last turn's seconds. A duration, as every stamp in the time column is: the column is as wide as "12:59 PM"
    // (reveal.ts), too narrow for the desktop's words.
    const closed = item.message?.closed;
    const worn = closed !== undefined ? workedFor(closed.ms) : i === reply ? stamp : undefined;
    const afterRelay = !timed && i !== firstUnread && prev !== undefined && isBotRelay(prev) && isBotRelay(item);
    const sender = headOf(item, me);
    const head = sender !== undefined && sender !== prevHead;
    prevHead = sender;
    rows.push({
      t: "item",
      id: item.clientRequestId ?? item.id,
      item,
      side,
      first,
      ...(worn !== undefined ? { worked: worn } : {}),
      ...(afterRelay ? { afterRelay: true } : {}),
      ...(head ? { head: true } : {}),
    });
    prev = item;
  }
  return relayRuns(rows);
};

const linksReport = (item: ChatItem) => item.author !== "human" && item.text.includes("artifact:");

export function selectThread(
  worked: Parameters<typeof threadRows>[1],
  readSeq: number | undefined,
  me: string | undefined,
  screens: Parameters<typeof withScreens>[1],
  hasOlder: boolean,
) {
  let arrivalItems: readonly ChatItem[] = [];
  let earlierReport = false;
  let newestFirst: ThreadRow[] = [];
  let openAsks: OpenParts = new Map();
  let openWords: OpenParts = new Map();
  return (items: readonly ChatItem[]) => {
    const index = newestFirst.findIndex((row) => row.t !== "screen");
    const newest = newestFirst[index];
    const last = items.at(-1);
    if (
      newest?.t === "item" && last?.state === "streaming" && last.author === "lead" &&
      sameItem(newest.item, { ...last, text: newest.item.text }) &&
      items.length === arrivalItems.length && items.every((item, index) => index === items.length - 1 || item === arrivalItems[index])
    ) {
      newestFirst = newestFirst.slice();
      newestFirst[index] = { ...newest, item: last };
    } else {
      newestFirst = withScreens(threadRows(items, worked, readSeq, {}, me), screens, hasOlder).reverse();
      openAsks = openAskParts(items);
      openWords = openWordParts(items);
      earlierReport = items.some((item, index) => index < items.length - 1 && linksReport(item));
      arrivalItems = items;
    }
    return { newestFirst, openAsks, openWords, arrivalItems, linksReports: earlierReport || (last !== undefined && linksReport(last)) };
  };
}

export interface Clock {
  readonly nowMs: number;
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}

const DAY_MS = 86_400_000;

/**
 * Formatters, made once each by static format slot (no JSON.stringify per call): making one is slow on the phone, and a
 * thread asks for two per message each time it draws.
 */
type FormatSlot = "day" | "time" | "year" | "fullDate" | "weekday" | "shortDate" | "wdm" | "wdmy";
const SLOT_OPTIONS: Readonly<Record<FormatSlot, Intl.DateTimeFormatOptions>> = {
  day: { year: "numeric", month: "numeric", day: "numeric" },
  time: { hour: "numeric", minute: "2-digit" },
  year: { year: "numeric" },
  fullDate: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
  weekday: { weekday: "long" },
  shortDate: { day: "numeric", month: "numeric", year: "2-digit" },
  wdm: { weekday: "short", day: "numeric", month: "short" },
  wdmy: { weekday: "short", day: "numeric", month: "short", year: "numeric" },
};
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (slot: FormatSlot, locale: string | undefined, timeZone: string | undefined): Intl.DateTimeFormat => {
  const key = `${slot}|${locale ?? ""}|${timeZone ?? ""}`;
  let made = formatters.get(key);
  if (made === undefined) {
    made = new Intl.DateTimeFormat(locale, timeZone === undefined ? SLOT_OPTIONS[slot] : { ...SLOT_OPTIONS[slot], timeZone });
    formatters.set(key, made);
  }
  return made;
};

/** The calendar day `ms` falls on in the clock's zone, as the UTC midnight of that date. */
const dayOf = (ms: number, clock: Pick<Clock, "timeZone">): number => {
  const parts = formatterFor("day", "en-US", clock.timeZone).formatToParts(ms);
  let y = 0;
  let m = 1;
  let d = 1;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.type === "year") y = Number(p.value);
    else if (p.type === "month") m = Number(p.value);
    else if (p.type === "day") d = Number(p.value);
  }
  return Date.UTC(y, m - 1, d);
};

/** A message's day by its time as the hub wrote it, worked out once per zone: a thread asks for each with every word streamed. */
const days = new Map<string, number>();
const dayAt = (at: string, clock: Pick<Clock, "timeZone">): number => {
  const key = clock.timeZone === undefined ? at : `${clock.timeZone}|${at}`;
  let day = days.get(key);
  if (day === undefined) {
    if (days.size >= 10_000) days.clear();
    day = dayOf(msOf(at), clock);
    days.set(key, day);
  }
  return day;
};

/** Days from `ms` to now, by the calendar in the clock's zone: 0 today, 1 yesterday. */
const daysAgo = (ms: number, clock: Clock): number => Math.round((dayOf(clock.nowMs, clock) - dayOf(ms, clock)) / DAY_MS);

const fmtSlot = (ms: number, clock: Pick<Clock, "locale" | "timeZone">, slot: FormatSlot): string => formatterFor(slot, clock.locale, clock.timeZone).format(ms);

const clockTime = (ms: number, clock: Pick<Clock, "locale" | "timeZone">): string => fmtSlot(ms, clock, "time");

/**
 * A thread's time line, small and centred over a group: "Today 10:27 AM", "Yesterday 9:02 PM", then the weekday, day and
 * month ("Mon, Dec 7 4:15 PM" in en-US), with the year when it isn't this one. Its parts in the phone's locale's order.
 */
export const timeLine = (at: string, clock: Clock): string => {
  const ms = msOf(at);
  const daysDiff = daysAgo(ms, clock);
  const time = clockTime(ms, clock);
  if (daysDiff <= 0) return `Today ${time}`;
  if (daysDiff === 1) return `Yesterday ${time}`;
  const thisYear = fmtSlot(ms, clock, "year") === fmtSlot(clock.nowMs, clock, "year");
  return `${fmtSlot(ms, clock, thisYear ? "wdm" : "wdmy")} ${time}`;
};

const bubbleTimeCache = new Map<string, string>();
const fullTimeCache = new Map<string, string>();

/** A bubble's own time, small in its corner: "9:41". */
export const bubbleTime = (at: string, clock: Pick<Clock, "locale" | "timeZone"> = {}): string => {
  if (clock.locale === undefined && clock.timeZone === undefined) {
    const hit = bubbleTimeCache.get(at);
    if (hit !== undefined) return hit;
    const out = clockTime(msOf(at), clock);
    if (bubbleTimeCache.size >= 5_000) bubbleTimeCache.clear();
    bubbleTimeCache.set(at, out);
    return out;
  }
  return clockTime(msOf(at), clock);
};

/** When a message was sent, in full, for its menu: "Thursday, 29 October 2026 at 9:41". */
export const fullTime = (at: string, clock: Pick<Clock, "locale" | "timeZone"> = {}): string => {
  if (clock.locale === undefined && clock.timeZone === undefined) {
    const hit = fullTimeCache.get(at);
    if (hit !== undefined) return hit;
    const ms = msOf(at);
    const out = `${fmtSlot(ms, clock, "fullDate")} at ${clockTime(ms, clock)}`;
    if (fullTimeCache.size >= 5_000) fullTimeCache.clear();
    fullTimeCache.set(at, out);
    return out;
  }
  const ms = msOf(at);
  return `${fmtSlot(ms, clock, "fullDate")} at ${clockTime(ms, clock)}`;
};

/** A chats list row's time: the time today, then "Yesterday", the weekday this week, else the date. */
export const listTime = (at: string, clock: Clock): string => {
  const ms = msOf(at);
  const daysDiff = daysAgo(ms, clock);
  if (daysDiff <= 0) return clockTime(ms, clock);
  if (daysDiff === 1) return "Yesterday";
  if (daysDiff < 7) return fmtSlot(ms, clock, "weekday");
  return fmtSlot(ms, clock, "shortDate");
};

// Where the thread lands and what counts as read. The list is upside down: its offset 0 is the newest end, and a row's
// offset is how far its newest edge is from there.

/**
 * scrollToIndex's viewOffset that puts a row at `viewPosition` (0 the newest end, 1 the oldest) of what shows between
 * the composer and the bar over the thread, rather than of the whole list: VirtualizedList subtracts it from the
 * offset, so a row at the far end goes `top` less far, under the bar, and one at the near end clears the composer.
 */
export const viewOffsetOf = (viewPosition: number, top: number, composer: number): number => (1 - viewPosition) * composer - viewPosition * top;

/**
 * scrollToIndex's viewPosition and viewOffset for a row: at `viewPosition` of what shows between the bar and the
 * composer (viewOffsetOf), or, once measured (`length`) and taller than that, starting just under the bar rather than
 * under it. Measured, the bar and the composer go into the viewPosition with no viewOffset: VirtualizedList keeps the
 * offset from going past the newest end before it takes the viewOffset off, so a row near the newest end lands there,
 * not a little older or past it.
 */
export const aimOf = (viewPosition: number, length: number | undefined, visible: number, top: number, composer: number): { viewPosition: number; viewOffset: number } => {
  const at = length !== undefined && length > visible - top - composer ? 1 : viewPosition;
  const viewOffset = viewOffsetOf(at, top, composer);
  if (length === undefined || Math.abs(visible - length) < 1) return { viewPosition: at, viewOffset };
  return { viewPosition: at + viewOffset / (visible - length), viewOffset: 0 };
};

/**
 * Whether the unread bar threadRows draws for `readSeq` is the real one: the messages held reach back to one already
 * read. A run of the newest ones (a warm chat's kept run) that is all unread puts the bar before its oldest, which is
 * not where the unread ones start, so the thread lands on the bar only once its page holds the start.
 */
export const barHeld = (items: readonly ChatItem[], readSeq: number): boolean => items.some((i) => i.message?.seq !== undefined && i.message.seq <= readSeq);

/**
 * Where an upside-down thread `visible` tall opens to show a row `y` from its newest end and `length` tall at
 * `viewPosition` (aimOf), as scrollToIndex would put it, but within the `content` already drawn: set before its first
 * frame, it opens there rather than at the newest end and then moving.
 */
export const offsetTo = (y: number, length: number, viewPosition: number, visible: number, content: number, top: number, composer: number): number => {
  const a = aimOf(viewPosition, length, visible, top, composer);
  return Math.max(0, Math.min(y - a.viewPosition * (visible - length) - a.viewOffset, content - visible));
};

/**
 * Where the status bar's tap takes the thread: most of a screen (`room`, what shows between the bar and the composer)
 * older than `y`, no further than the oldest end of `length`, in a list `height` tall.
 */
export const olderOffset = (y: number, length: number, room: number, height: number): number => Math.max(0, Math.min(y + room * 0.85, length - height));

/**
 * Where to scroll the upside-down thread from `y` so a card typed in shows between its bar and its composer (`room`, on
 * the screen as the card is): the card's end, its answers, over the composer, but never its `start` (the field, or all of it) above the bar.
 * Undefined where it shows already; never past `newest`, the thread's newest end.
 */
export const typedOffset = (y: number, newest: number, card: { readonly start: number; readonly end: number }, room: { readonly top: number; readonly end: number }): number | undefined => {
  const over = card.start - room.top;
  const up = over < 0 ? over : Math.max(0, Math.min(card.end - room.end, over));
  const to = Math.max(newest, y - up);
  return Math.abs(to - y) < 1 ? undefined : to;
};

/**
 * Where a chat come back to is put, from `y`: its newest end where it was there (not `held` up the thread), and never
 * past it, over the room a keyboard since gone had made. Undefined where it stands right.
 */
export const returnOffset = (y: number, newest: number, held: boolean): number | undefined => (y < newest - 1 || (!held && y > newest + 1) ? newest : undefined);

/** The newest message among the rows on screen: read once seen, as chat apps mark it. */
export const seenSeq = (rows: readonly ThreadRow[]): number | undefined => {
  let seq: number | undefined;
  for (const r of rows) {
    const s = r.t === "item" ? r.item.message?.seq : undefined;
    if (s !== undefined && (seq === undefined || s > seq)) seq = s;
  }
  return seq;
};

/** A mounted FlatList cell's vertical box in the inverted list's content coordinates (`y` = newest/bottom edge). */
export interface CellBox {
  readonly y: number;
  readonly height: number;
}

/** A mounted message row's geometry in the inverted list, used to compute the reader's place. */
export interface ScrollCell extends CellBox {
  readonly id: string;
  readonly seq: number;
  readonly index: number;
}

/** Heights of the top bar and bottom composer framing the readable area of the thread. */
export interface ScrollBars {
  readonly top: number;
  readonly composer: number;
}

/**
 * Where the reader is in an inverted thread: the message covering most of the readable area between the top bar and
 * the composer, plus `edge` — the signed distance in px from the viewport's top edge (`offset + viewport`) down to
 * that row's top edge (`y + height`). Saving the top-edge distance restores the exact same line at the exact same
 * height on screen even when new rows arrive below, other rows resize, older rows trim, or this reply itself grows.
 */
export interface ReadingPlace {
  readonly anchorId: string;
  readonly oldestSeq: number;
  readonly rows: number;
  readonly edge: number;
}

/** Maps live thread rows to their mounted cell boxes (`key` = `row.id`). */
export const threadCells = (rows: readonly ThreadRow[], boxes: ReadonlyMap<string, CellBox>): ScrollCell[] => {
  const out: ScrollCell[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.t !== "item" || row.item.message === undefined) continue;
    const box = boxes.get(row.id);
    if (box === undefined) continue;
    out.push({ id: row.item.message.messageId, seq: row.item.message.seq, index, y: box.y, height: box.height });
  }
  return out;
};

/**
 * Computes the reader's current place from mounted cell geometry, scroll offset, viewport height, and bar heights.
 * Picks the message covering most of the readable band `[offset + composer, offset + viewport - top]`, falling back
 * to the full viewport `[offset, offset + viewport]` when bars fill the viewport or no row enters the readable band.
 */
export const readingPlace = (
  cells: readonly ScrollCell[],
  offset: number,
  viewport: number,
  bars: ScrollBars,
): ReadingPlace | null => {
  if (viewport <= 0 || cells.length === 0) return null;
  const vpStart = offset;
  const vpEnd = offset + viewport;
  const bandStart = offset + Math.max(0, bars.composer);
  const bandEnd = Math.max(bandStart, vpEnd - Math.max(0, bars.top));

  let best: ScrollCell | undefined;
  let bestBand = -1;
  let bestVp = -1;
  let rows = 0;
  let oldestSeq: number | undefined;

  for (const c of cells) {
    const start = c.y;
    const end = c.y + c.height;
    const vpOverlap = Math.max(0, Math.min(end, vpEnd) - Math.max(start, vpStart));
    if (vpOverlap <= 0) continue;
    rows = Math.max(rows, c.index + 1);
    if (oldestSeq === undefined || c.seq < oldestSeq) oldestSeq = c.seq;
    const bandOverlap = Math.max(0, Math.min(end, bandEnd) - Math.max(start, bandStart));
    const better =
      best === undefined ||
      bandOverlap > bestBand ||
      (bandOverlap === bestBand && (vpOverlap > bestVp || (vpOverlap === bestVp && c.index > best.index)));
    if (better) {
      best = c;
      bestBand = bandOverlap;
      bestVp = vpOverlap;
    }
  }
  if (best === undefined || oldestSeq === undefined) return null;
  return {
    anchorId: best.id,
    oldestSeq,
    rows,
    edge: vpEnd - (best.y + best.height),
  };
};

/**
 * Inverted-list scroll offset that puts `cell`'s top edge (`y + height`) back at `edge` px below the viewport's top
 * edge (`offset + viewport`), clamped to `[0, contentHeight - viewport]` when `contentHeight` covers `cell`.
 */
export const restoreOffset = (
  cell: CellBox,
  edge: number,
  viewport: number,
  contentHeight?: number,
): number => {
  const clamped = Math.max(0, cell.y + cell.height - viewport + edge);
  if (contentHeight === undefined || contentHeight < cell.y + cell.height) return clamped;
  return Math.min(clamped, Math.max(0, contentHeight - viewport));
};

/** Filters cached read-receipt rows against mounted cell geometry so a deferred flush never marks offscreen rows read. */
export const visibleRowsIn = (
  rows: readonly ThreadRow[],
  boxes: ReadonlyMap<string, CellBox>,
  offset: number,
  viewport: number,
): readonly ThreadRow[] => {
  if (boxes.size === 0 || viewport <= 0) return rows;
  const vpEnd = offset + viewport;
  return rows.filter((r) => {
    const box = boxes.get(r.id);
    return box !== undefined && box.y + box.height > offset && box.y < vpEnd;
  });
};

/**
 * Where the reply streaming in sits among the rows, newest first, while it's the newest: the thread follows it until
 * its first line reaches the bar, then holds it there.
 */
export const streamingAt = (newestFirst: readonly ThreadRow[]): number | undefined => {
  const r = newestFirst[0];
  return r?.t === "item" && r.item.message?.state === "streaming" ? 0 : undefined;
};

/** Further than this from the newest end, px, the reader has scrolled away from it. */
export const AT_NEWEST = 1;

/**
 * The first row, newest first, that keeps its place as rows come in and grow (maintainVisibleContentPosition's
 * minIndexForVisible), or none, when the thread rides with the newest end. Scrolled away from it (`away`), however
 * little, every row keeps its place: within the button down's distance a new reply used to move the rows you were
 * reading and spring them, so a slow scroll up from the newest end kept sliding back. At the newest end, a long reply
 * streaming in (`tall`) is followed until its first line reaches the bar, then held there.
 */
export const holdFrom = (away: boolean, tall: boolean, streamAt: number | undefined): number | undefined =>
  away ? 0 : tall && streamAt !== undefined ? streamAt + 1 : undefined;

/** The lead's messages that came in after `seq` (the button down's count), or none without one. */
export const arrivedSince = (items: readonly ChatItem[], seq: number | null): number =>
  seq === null ? 0 : items.filter((i) => i.author !== "human" && i.kind === "message" && (i.message?.seq ?? 0) > seq).length;

// A chat opened at a message far back (a search hit, a pin), as Telegram opens one: the hub's page around it
// (chat_history `around`), not every page down to it, in the desktop's window (desktop.ts openWindow, pageWindow,
// windowJoins, joinWindow). The chat keeps its newest messages and live ones as always; the thread shows the window
// while it is open, pages it older and newer from its ends, and once it reaches the chat's oldest held message (or the
// newest end) it joins the chat and goes, so one thread scrolls on down to the newest. The phone keeps it with what the
// desktop's has no room for: the message asked for before its page comes, and why a page didn't.

export interface FarWindow {
  /** The message it was opened at. */
  readonly at: string;
  /** The desktop's window, once the page around the message has come; undefined while it's on its way, or failed. */
  readonly window: ChatWindow | undefined;
  /** Why a page didn't come, and at which end: the first (`around`), or one older or newer. */
  readonly error?: { readonly end: "around" | "older" | "newer"; readonly error: HubError } | undefined;
}

/** A window asked for at `at`, before its page comes: nothing shown yet. */
export const openingFar = (at: string): FarWindow => ({ at, window: undefined });

/** Whether its first page is still on its way. */
export const farOpening = (f: FarWindow): boolean => f.window === undefined && f.error === undefined;

/** A page folded in: the one around its message, or one older or newer. */
export const farPage = (f: FarWindow, page: ChatHistoryOutput, end: "around" | "older" | "newer"): FarWindow => ({
  at: f.at,
  window: end === "around" || f.window === undefined ? openWindow(f.at, page) : pageWindow(f.window, page, end === "older"),
});

/** A page asked for at one end. */
export const farLoading = (f: FarWindow, end: "older" | "newer"): FarWindow =>
  f.window === undefined ? f : { at: f.at, window: { ...f.window, ...(end === "older" ? { loadingOlder: true } : { loadingNewer: true }) } };

/** A page that didn't come: said where it would be; the window's messages stay. */
export const farFailed = (f: FarWindow, end: "around" | "older" | "newer", error: HubError): FarWindow => ({
  at: f.at,
  window: f.window === undefined ? undefined : { ...f.window, loadingOlder: false, loadingNewer: false },
  error: { end, error },
});

/** Where the next page goes from: the seq before the oldest (`before`) or after the newest (`after`); one at a time. */
export const farPageFrom = (f: FarWindow, end: "older" | "newer"): number | undefined => {
  const w = f.window;
  if (w === undefined || w.loadingOlder || w.loadingNewer || (end === "older" ? !w.hasOlder : !w.hasNewer)) return undefined;
  return end === "older" ? w.messages[0]?.seq : w.messages.at(-1)?.seq;
};

/** Whether the window has met the chat's own loaded messages, and joins them (desktop.ts windowJoins). */
export const farJoins = (f: FarWindow, chat: Chat): boolean => f.window !== undefined && f.window.messages.length > 0 && chat.loaded && windowJoins(f.window, chat);

/** The window the thread draws: one with messages in it. One still reading its first page, or whose page failed, isn't. */
export const shownWindow = (f: FarWindow | undefined): ChatWindow | undefined => (f?.window !== undefined && f.window.messages.length > 0 ? f.window : undefined);

/** The window as a chat the thread draws (desktop.ts chatItems): its messages alone, nothing streaming or on its way. */
export const windowChat = (w: ChatWindow): Chat => ({ ...emptyChat, messages: w.messages, hasOlder: w.hasOlder, loadingOlder: w.loadingOlder, loaded: true });

/**
 * What a landing or a jump does with a message, as the thread shows it (`shown`): lands on it; closes the window, when
 * the chat's own messages hold it; reads the page around it; waits for that page; or, the page come or failed without
 * it, says it didn't open.
 */
export const farStep = (chat: Chat, f: FarWindow | undefined, messageId: string, shown: boolean): "land" | "close" | "open" | "wait" | "failed" => {
  if (shown) return "land";
  if (holds(chat, messageId)) return f === undefined ? "land" : "close";
  if (f?.at !== messageId) return "open";
  if (farOpening(f)) return "wait";
  return "failed";
};

/** Why a message far back didn't open, as its alert says. */
export const farFailure = (f: FarWindow | undefined): string => {
  const error = f?.error?.error;
  return error === undefined || error.code === "not_found" ? "It isn't in the chat any more." : error.message;
};
