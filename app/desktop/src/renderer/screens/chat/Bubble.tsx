// A message as bubbles: the lead's on the left, yours on the right in the accent, a run from one author drawn as one
// stack, its inner corners tight. A lead message the hub split shows one bubble per part, its blocks as
// cards. While the lead writes, its bot stands in the reply's place saying so (WakeRow.tsx) until the text is whole. Hovering a bubble shows its time and, on the
// lead's and yours, Reply; right-clicking one copies it, and on those replies to it too. A reply of yours
// shows the bubble it answers above it, and a lead's bubble the message of yours it answers, when the hub says so. A
// mirrored reply carries the visiting bot's avatar and name; texts between two bots stay in BotRelay.
import { Paperclip, Pin, PinOff, Reply, Send } from "lucide-react";
import { lazy, memo, Suspense, useMemo, useRef, useState, type CSSProperties } from "react";
import { clock } from "../../../shared/clock";
import { showBlock } from "../../../shared/simpleBot";
import type { AttachmentRef, ChatAnswers, ChatClosed, ChatMention, ChatMentionOrigin } from "../../../shared/contracts";
import { PREVIEW_SIDE } from "../../../shared/transfer";
import { ENTER_MS, type Arrival, type ChatItem } from "../../src/data/chat";
import { useToolQuery } from "../../src/data/react";
import { useSeen } from "../live";
import {
  Button,
  ContextMenu,
  ContextMenuCopy,
  ContextMenuItem,
  ContextMenuSeparator,
  cx,
  preloadable,
  preloadWhenIdle,
  Text,
  Tooltip,
  Truncate,
  type MarkdownMention,
} from "../../ui";
import { useBubbleActions } from "./actions";
import { fmtBytes, imageFit, pngDensity } from "./attachments";
import { FileCard } from "./blocks/FileCard";
import { DirectSource, fromOf, SenderHeader } from "./FromLabel";
import { ImageViewerContext, useOpenImage } from "./viewing";
import { Block } from "./blocks/Block";
import { answersOf, bubblesOf, isWide, mayAsk, quoteOf, unshownOnly, type Bubble } from "./bubbles";
import { MessageReceipt, ReceiptMarkView } from "./Composer";
import { shortClock } from "./format";
import { isBotRelay, isMineRow, viaOf, type Row } from "./model";
import { Picture } from "./picture";
import { plainText } from "../../../shared/plain";
import { useLooked } from "./looked";
import { foldImages, sentStrip, STRIP_BOX, type Shot } from "./shots";
import { BotRelayWaiting } from "./RelayLabel";
import { InboxAsk } from "../inbox/on";
import { markOf, useShown } from "./shown";
import type { ProjectRef } from "./slots";
import { Message } from "./text";
import { LinkedReports } from "../artifacts/ArtifactCard";
import { useHref } from "../shell/navigation";
import s from "./view.module.css";

const CLOCK_SPACE = [10, 22].map((hour) => clock(new Date(2000, 0, 1, hour))).join("\n");

// A turn's stamp and its list, loaded with the first reply that has one: the chat's first load stays as it was.
const TurnStamp = lazy(() => import("./TurnList"));

// The picture viewer, bot-relay row and bot-mention target line come after the first chat, once the app is idle.
const ImageViewerView = preloadable(() => import("./ImageViewer").then((m) => m.ImageViewer));
const BotRelayView = preloadable(() => import("./BotRelay").then((m) => m.BotRelay));
const MentionLineView = preloadable(() => import("./MentionLine").then((m) => m.MentionLine));
// Several pictures' strip too: until it has come, its box, the same size, so nothing below it moves.
const ImageStripView = preloadable(() => import("./ImageStrip").then((m) => m.ImageStrip));
preloadWhenIdle(ImageViewerView);
preloadWhenIdle(ImageStripView);
preloadWhenIdle(BotRelayView);
preloadWhenIdle(MentionLineView);

const ImageStrip = ({ project, shots }: { project: ProjectRef; shots: readonly Shot[] }) => (
  <Suspense fallback={<div style={STRIP_BOX} />}>
    <ImageStripView project={project} shots={shots} />
  </Suspense>
);

/**
 * An attachment as a chip. A file name is a machine token (pasted-1.txt, receipt-dates.png): the code voice, cut to
 * fit.
 */
function FileChip({ file, box }: { file: AttachmentRef; box?: (el: Element | null) => void }) {
  return (
    <span ref={box} className={s.attachment}>
      <Paperclip className={s.attachmentIcon} aria-hidden />
      <span className={s.attachmentName} data-text="code">
        <Truncate size="sm" mono>
          {file.name}
        </Truncate>
      </span>
      <Text size="xs" tone="quiet" tabular>
        {fmtBytes(file.bytes)}
      </Text>
    </span>
  );
}

// An image shows its preview, fetched once its chip has been on screen (the list mounts rows it drops again at once
// while it measures, and those never read), and opens large when clicked; its own button and menu save or copy it
// (picture.tsx). Until then, and if it can't be read, it is a file like any other.
// It shows at its size in points (a Retina screenshot at half its pixels) within IMAGE_MAX, whatever its pixels, so it
// sits in its side's corner like the bubble above it. A preview fits PREVIEW_SIDE.desktop, twice the box, so it fills
// the box as the picture would, sharp on a Retina screen; a picture smaller than that comes as itself. When the hub
// says its size, its box is there from the start, so nothing moves as the preview comes (a small Retina shot then
// settles to half once its density is read).
function ImageAttachment({ project, file }: { project: ProjectRef; file: AttachmentRef }) {
  const [seen, box] = useSeen();
  const got = useToolQuery("attachment_get", { projectRef: project, attachmentId: file.attachmentId, maxSide: PREVIEW_SIDE.desktop }, { enabled: seen });
  const open = useOpenImage();
  const known = file.width !== undefined && file.height !== undefined ? imageFit(file.width, file.height) : undefined;
  const [size, setSize] = useState<{ width: number; height: number } | undefined>(undefined);
  const dataB64 = got.data?.dataB64;
  const density = useMemo(() => (dataB64 !== undefined && got.data?.mime === "image/png" ? pngDensity(dataB64) : 1), [dataB64, got.data?.mime]);
  if (got.data === undefined) {
    return known === undefined || got.isError ? (
      <FileChip file={file} box={box} />
    ) : (
      <span ref={box} className={s.attachmentWait} style={{ ...known, aspectRatio: `${String(known.width)} / ${String(known.height)}` }} role="img" aria-busy aria-label={`Loading ${file.name}`} data-picture-wait />
    );
  }
  const img = (
    <img
      className={s.attachmentImage}
      src={`data:${got.data.mime};base64,${got.data.dataB64}`}
      alt={file.name}
      title={file.name}
      style={file.width !== undefined && file.height !== undefined ? imageFit(file.width, file.height, density) : size}
      onLoad={(e) => setSize(imageFit(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight, density))}
    />
  );
  return (
    <Picture project={project} file={file}>
      {open === undefined ? (
        img
      ) : (
        <button type="button" className={s.attachmentOpen} onClick={() => open(file.attachmentId)} aria-label={`Open ${file.name}`}>
          {img}
        </button>
      )}
    </Picture>
  );
}

// Any other file is a card that opens or saves it, as a lead's own files are.
function Attachment({ project, file }: { project: ProjectRef; file: AttachmentRef }) {
  return file.mime.startsWith("image/") ? <ImageAttachment project={project} file={file} /> : <FileCard project={project} file={file} />;
}

/** What was sent with a message: two or more pictures fold into one strip ahead of the other files; one shows as itself. */
function Attachments({ project, files, strip }: { project: ProjectRef; files: readonly AttachmentRef[]; strip: readonly Shot[] | undefined }) {
  return (
    <>
      {strip !== undefined ? <ImageStrip project={project} shots={strip} /> : null}
      {files.map((a) => (strip !== undefined && a.mime.startsWith("image/") ? null : <Attachment key={a.attachmentId} project={project} file={a} />))}
    </>
  );
}

/** A reply's bubbles enter a step apart, up to this many steps: a long one doesn't keep you waiting for its last. */
const MAX_STEP = 5;

/**
 * A line that came in while the chat was open (arrivalsOf) enters as it mounts, `step` places into its message. One
 * remounted soon after (the list dropping and remounting it) picks the motion up where it was; one mounted later
 * (scrolled back to) is still. Your send keeps its row as the hub confirms it (rowKeyOf), so it enters once.
 */
export function useEnter(arrival: Arrival | undefined, step = 0): { className?: string | undefined; style?: CSSProperties | undefined } {
  const [since] = useState(() => (arrival === undefined ? undefined : Date.now() - arrival.at));
  if (arrival === undefined || since === undefined || since >= ENTER_MS) return {};
  const style = { "--enter-step": Math.min(arrival.step + step, MAX_STEP), "--enter-since": `${String(since)}ms` } as CSSProperties;
  return { className: s.enter, style };
}

/** One to three emoji and nothing else: shown large, without a bubble, as a messaging app does. */
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*\s*){1,3}$/u;

const BubbleLine = memo(function BubbleLine(props: {
  item: ChatItem;
  bubble: Bubble;
  first: boolean;
  last: boolean;
  /** The lead's, or yours once the hub has it: it takes replies. */
  replies: boolean;
  answer: string | undefined;
  enter: Arrival | undefined;
  /** Its place in the message, for the stagger as the message enters. */
  step: number;
  /** The message's first bubble. */
  opening: boolean;
  source?: ChatMentionOrigin | undefined;
  /** Yours: drawn as your side of the chat. */
  mine: boolean;
  /** Another person's message that `@mentioned` you: subtly marked on the bubble. */
  mentioned?: boolean | undefined;
  /** Structured mentions to render as inline chips inside the bubble prose. */
  mentions?: readonly MarkdownMention[] | undefined;
  /** Your message's last bubble: its receipt mark goes beside it; true when it's your latest message. */
  receipt?: boolean | undefined;
  /** The last bubble of the reply a turn ended with: how long the turn took, a quiet stamp beside it. */
  worked?: string | undefined;
  /** And the order its run closed, which the stamp opens with the run. */
  closed?: ChatClosed | undefined;
  /** A run of image blocks this one stands for, folded into one strip. */
  strip?: readonly Shot[] | undefined;
}) {
  const { item, bubble, first, last, replies, mine } = props;
  const time = <span className={s.time} data-clock-space={mine ? CLOCK_SPACE : undefined}>{shortClock(item.at)}</span>;
  const actions = useBubbleActions();
  const enter = useEnter(props.enter, props.step);
  const block = bubble.kind === "block";
  const wide = isWide(bubble);
  const jumbo = !block && EMOJI_ONLY.test(bubble.text.trim());
  // A lead's block that didn't show: its chip, without a bubble around it.
  // Only a lead's or agent's words hold blocks; a person's fleetd-block fence is code they wrote.
  const blocks = item.author !== "human";
  const bare = jumbo || (blocks && !block && unshownOnly(bubble.text));
  // A mark on the message as a whole (a nudge's Show) rings its first bubble.
  const mark = markOf(actions?.shown, item.id, bubble.key) ?? (props.opening ? markOf(actions?.shown, item.id) : undefined);
  const box = useRef<HTMLDivElement>(null);
  const shown = useShown(box, mark);
  const reply = () => actions?.reply({ id: item.id, part: Number(bubble.key), quote: quoteOf(bubble.text), mine });
  const words = bubble.text.trim() !== "";
  const answers = replies && actions !== undefined && actions.closed !== true;
  // Any message the hub has, yours or the lead's, once its words are final.
  const pins = actions?.pins;
  const pinnable = pins !== undefined && item.message !== undefined && item.state === "sent";
  const pinned = pinnable && pins.pinned.has(item.id);
  const menu = () => (
    <>
      {words ? (
        <>
          <ContextMenuCopy text={plainText(bubble.text)}>Copy text</ContextMenuCopy>
          <ContextMenuCopy text={bubble.text.trim()}>Copy as Markdown</ContextMenuCopy>
        </>
      ) : null}
      {words && answers ? <ContextMenuSeparator /> : null}
      {answers ? (
        <>
          <ContextMenuItem icon={<Reply />} onSelect={reply}>
            Reply
          </ContextMenuItem>
        </>
      ) : null}
      {pinnable && (words || answers) ? <ContextMenuSeparator /> : null}
      {pinnable ? (
        <ContextMenuItem icon={pinned ? <PinOff /> : <Pin />} onSelect={() => pins.set(item.id, !pinned)}>
          {pinned ? "Unpin" : "Pin"}
        </ContextMenuItem>
      ) : null}
    </>
  );
  return (
    <div className={cx(s.line, wide && s.wide, enter.className)} style={enter.style} data-line="">
      <ContextMenu menu={menu} disabled={!words && !answers && !pinnable}>
        <div
          ref={box}
          // Focusable from script (Show, and the list's arrow keys: keys.ts), never a Tab stop of its own.
          tabIndex={-1}
          className={cx(
            !block && !bare && s.bubble,
            !block && !bare && (mine ? s.mineBubble : s.theirs),
            !block && !bare && !mine && props.mentioned === true && s.mentioned,
            first && s.first,
            last && s.last,
            wide && s.wide,
            block && s.blockBubble,
            jumbo && s.jumbo,
            shown && s.waited,
          )}
          data-bubble={props.strip !== undefined ? "images" : block ? bubble.block.kind : "text"}
          data-part={bubble.key}
          data-mentioned={!block && !bare && !mine && props.mentioned === true ? "" : undefined}
        >
          {props.strip !== undefined && actions !== undefined ? (
            <ImageStrip project={actions.project} shots={props.strip} />
          ) : block ? (
            <Block block={bubble.block} answer={props.answer} {...(replies ? { messageId: item.id, part: Number(bubble.key) } : {})} />
          ) : jumbo ? bubble.text.trim() : <Message text={bubble.text} project={actions?.project} blocks={blocks} mentions={props.mentions} chipMessage={!blocks && item.chips?.length ? item : undefined} />}
          {/* The reports its words link, each as its card: publishing one posts nothing in the chat by itself. */}
          {!block && !jumbo && !mine && actions !== undefined ? <LinkedReports project={actions.project} text={bubble.text} /> : null}
        </div>
      </ContextMenu>
      {props.receipt !== undefined ? <ReceiptMarkView item={item} latest={props.receipt} /> : null}
      {props.source !== undefined ? <DirectSource origin={props.source} /> : null}
      {props.worked !== undefined && !actions?.simple ? (
        // Beside the bubble's last line, over the room its actions keep: it takes none, so nothing moves as it comes.
        <span className={s.workedSlot}>
          <span className={s.worked}>
            {actions !== undefined ? (
              <Suspense fallback={props.worked}>
                <TurnStamp project={actions.project} worked={props.worked} closed={props.closed} />
              </Suspense>
            ) : (
              props.worked
            )}
          </span>
        </span>
      ) : null}
      {/* Not Tab stops: → from the bubble reaches them (keys.ts). */}
      <span className={s.aside} data-line-actions="">
        {answers ? (
          <Tooltip content="Reply">
            <Button variant="quiet" iconOnly aria-label="Reply" onClick={reply} tabIndex={-1}>
              <Reply />
            </Button>
          </Tooltip>
        ) : mine && actions !== undefined && item.state !== "sent" ? (
          <span className={s.replySpace} aria-hidden />
        ) : null}
        {props.worked !== undefined && actions !== undefined && !actions.simple ? (
          // Under the pointer a turn's stamp stands in its time's place, and opens what the turn did; the time until it loads.
          <Suspense fallback={time}>
            <TurnStamp project={actions.project} worked={props.worked} closed={props.closed} time={time} />
          </Suspense>
        ) : (
          time
        )}
      </span>
    </div>
  );
});

/**
 * The message of yours a lead bubble answers, quoted small above it, after its writer's first name where the hub gives
 * one (a chat more than one person writes in); pressed, the chat goes to it.
 */
function AnswersQuote({ answers, after, enter }: { answers: ChatAnswers; after: boolean; enter: { className?: string | undefined; style?: CSSProperties | undefined } }) {
  const actions = useBubbleActions();
  return (
    <button
      type="button"
      className={cx(s.quote, after && s.quoteAfter, enter.className)}
      style={enter.style}
      onClick={() => actions?.show(answers.messageId)}
      aria-label={`Answering${answers.by === undefined ? "" : ` ${answers.by}`}: ${answers.quote}`}
      data-answers={answers.messageId}
    >
      {answers.by !== undefined ? <span className={s.quoteBy}>{answers.by}</span> : null}
      <Truncate size="xs" tone="quiet" expand="none" className={s.quoteText}>
        {answers.quote}
      </Truncate>
    </button>
  );
}

export const MessageView = memo(function MessageView({ row: r, project, mineLatest, afterRelay, enter }: { row: Extract<Row, { kind: "message" }>; project?: ProjectRef | undefined; mineLatest: boolean; afterRelay?: boolean | undefined; enter?: Arrival | undefined }) {
  const i = r.item;
  const actions = useBubbleActions();
  const projectRef = project ?? actions?.project;
  const mine = isMineRow(r);
  const lead = i.author === "lead" && !r.history;
  // Yours as the lead's, once the hub has it: the hub takes a reply to the lead's messages and to your own.
  const replies = lead || (mine && !r.history && i.state === "sent");
  const body = r.reply?.body;
  const simple = actions?.simple;
  const bubbles = useMemo((): readonly Bubble[] => {
    if (body !== undefined) return [{ kind: "text", key: "0", text: body }];
    const all = bubblesOf(i);
    return simple ? all.filter((bubble) => bubble.kind !== "block" || showBlock(bubble.block.kind, simple)) : all;
  }, [i, body, simple]);
  const typing = i.state === "streaming";
  const files = i.attachments.length > 0;
  const target = r.reply?.target;
  const quote = useEnter(enter);
  const tail = useEnter(enter, bubbles.length);
  const box = useRef<HTMLDivElement>(null);
  useLooked(box, i.id);
  // A quote of your message over a bubble starts a stack of its own: a run of pictures folds only within one.
  const lines = useMemo(() => foldImages(bubbles, (key) => lead && answersOf(i, key) !== undefined), [bubbles, lead, i]);
  const sent = useMemo(() => sentStrip(i), [i]);
  const via = viaOf(i);
  const me = actions?.me;
  const href = useHref();
  const markdownMentions = useMemo((): readonly MarkdownMention[] | undefined => {
    const list = i.mentions;
    if (list === undefined || list.length === 0) return undefined;
    return list.map((m): MarkdownMention =>
      m.kind === "bot"
        ? {
            kind: "bot",
            name: m.title,
            href: href({ id: "project", project: { machineId: m.machineId, projectId: m.projectId }, message: null }),
          }
        : { kind: "person", name: m.name, self: me !== undefined && m.personId === me },
    );
  }, [i.mentions, me, href]);
  const botMentions = useMemo(
    () => (i.message?.mentionFrom !== undefined ? [] : (i.mentions ?? []).filter((m): m is Extract<ChatMention, { kind: "bot" }> => m.kind === "bot")),
    [i.mentions, i.message?.mentionFrom],
  );
  const humanOrigin = i.author === "human" && !r.history ? i.message?.mentionFrom : undefined;
  // A text between two bots' leads renders as its own compact hairline row, never a speech bubble.
  const relay = isBotRelay(i, r.history);
  const source = r.head ? undefined : r.direct;
  const [viewing, setViewing] = useState<string | undefined>(undefined);
  if (simple && !bubbles.length && !files && !typing) return null;
  if (relay && projectRef !== undefined) {
    const fullText = bubbles
      .filter((b) => b.kind === "text")
      .map((b) => b.text)
      .join("\n\n");
    return (
      <ImageViewerContext.Provider value={setViewing}>
        <div
          ref={box}
          className={cx(s.message, afterRelay === true ? s.messageRelay : s.messageRelayHead)}
          data-entry="message"
          data-author={i.author}
          data-glide="row"
        >
          <Suspense fallback={<BotRelayWaiting {...fromOf(i.message)} />}>
            <BotRelayView row={r} project={projectRef} enter={quote} copyText={fullText}>
              {lines.map(({ bubble: b, strip }) => (
                <div key={b.key} className={s.relayPart}>
                  {strip !== undefined ? (
                    <ImageStrip project={projectRef} shots={strip} />
                  ) : b.kind === "block" ? (
                    <Block block={b.block} answer={r.answered?.[b.key]} messageId={i.id} part={Number(b.key)} />
                  ) : (
                    <>
                      <Message text={b.text} project={projectRef} blocks />
                      <LinkedReports project={projectRef} text={b.text} />
                    </>
                  )}
                </div>
              ))}
              {files ? (
                <div className={s.attachments}>
                  <Attachments project={projectRef} files={i.attachments} strip={sent} />
                </div>
              ) : null}
            </BotRelayView>
          </Suspense>
          {viewing !== undefined ? (
            <Suspense fallback={null}>
              <ImageViewerView project={projectRef} item={i} bubbles={bubbles} strips={[...lines.map((l) => l.strip), sent]} at={viewing} onAt={setViewing} />
            </Suspense>
          ) : null}
        </div>
      </ImageViewerContext.Provider>
    );
  }
  return (
    <ImageViewerContext.Provider value={setViewing}>
      <div
        ref={box}
        className={cx(s.message, r.run && s.messageHead, r.history && s.quietMessage, mine && s.mine)}
        data-entry="message"
        data-author={i.author}
        data-mine={mine ? "" : undefined}
        data-glide="row"
      >
        {r.head && !mine && !typing ? <SenderHeader row={r} project={projectRef} /> : null}
        {r.reply !== undefined ? (
          <button type="button" className={cx(s.quote, quote.className)} style={quote.style} disabled={target === undefined} onClick={() => target !== undefined && actions?.show(target)} aria-label={`Replying to: ${r.reply.quote}`}>
            <Truncate size="xs" tone="quiet" expand="none" className={s.quoteText}>
              {r.reply.quote}
            </Truncate>
          </button>
        ) : null}
        {/* Streaming, nothing yet: the bot stands in the reply's place saying it writes (WakeRow.tsx), never dots. */}
        {typing ? null : (
          lines.map(({ bubble: b, strip }, n) => {
            const answers = lead ? answersOf(i, b.key) : undefined;
            // A quote between two bubbles ends the stack above it and starts the one below.
            const quoted = answers !== undefined;
            const nextKey = lines[n + 1]?.bubble.key;
            const breaksAfter = lead && nextKey !== undefined && answersOf(i, nextKey) !== undefined;
            const line = (bubble: Bubble, ends = false) => (
              <BubbleLine
                key={b.key}
                item={i}
                bubble={bubble}
                first={(r.run && n === 0) || quoted}
                last={ends || (r.end && n === lines.length - 1 && !files) || breaksAfter}
                replies={replies}
                answer={r.answered?.[b.key]}
                enter={enter}
                step={n}
                opening={n === 0}
                source={n === 0 ? source : undefined}
                mine={mine}
                mentioned={r.mentionedMe}
                mentions={markdownMentions}
                receipt={mine && n === lines.length - 1 ? mineLatest : undefined}
                worked={n === lines.length - 1 ? r.worked : undefined}
                closed={n === lines.length - 1 ? i.message?.closed : undefined}
                strip={strip}
              />
            );
            return [
              answers !== undefined ? <AnswersQuote key={`answers:${b.key}`} answers={answers} after={n > 0} enter={quote} /> : null,
              actions?.inbox !== undefined && lead && mayAsk(i, b) ? (
                <Suspense key={b.key} fallback={line(b)}>
                  <InboxAsk item={i} bubble={b} only={actions.inbox.only} answered={r.answered?.[b.key]} line={line} />
                </Suspense>
              ) : (
                line(b)
              ),
            ];
          })
        )}
        {files && actions !== undefined ? (
          <div className={cx(s.attachments, tail.className)} style={tail.style}>
            <Attachments project={actions.project} files={i.attachments} strip={sent} />
            {lines.length === 0 && source !== undefined ? <DirectSource origin={source} /> : null}
          </div>
        ) : null}
        {botMentions.length > 0 || humanOrigin !== undefined ? (
          <Suspense fallback={null}>
            {botMentions.length > 0 ? <MentionLineView label="Sent to" bots={botMentions} enter={tail} /> : null}
            {humanOrigin !== undefined ? <MentionLineView label="From" bots={[humanOrigin]} enter={tail} origin /> : null}
          </Suspense>
        ) : null}
        {via !== undefined ? (
          <div className={cx(s.via, tail.className)} style={tail.style} data-via={i.message?.client}>
            <Send size={12} aria-hidden />
            <Text size="xs" tone="quiet">
              {via}
            </Text>
          </div>
        ) : null}
        {mine && actions !== undefined ? <MessageReceipt project={actions.project} item={i} latest={mineLatest} /> : null}
        {viewing !== undefined && actions !== undefined ? (
          <Suspense fallback={null}>
            <ImageViewerView project={actions.project} item={i} bubbles={bubbles} strips={[...lines.map((l) => l.strip), sent]} at={viewing} onAt={setViewing} />
          </Suspense>
        ) : null}
      </div>
    </ImageViewerContext.Provider>
  );
});
