// A message as bubbles: the lead's on the left, yours on the right in the accent, a run from one author drawn as one
// stack, its inner corners tight. A lead message the hub split shows one bubble per part, its blocks as
// cards. While the lead writes, its bot stands in the reply's place saying so (WakeRow.tsx) until the text is whole. Hovering a bubble shows its time and, on the
// lead's, Reply; right-clicking one copies it, and on the lead's replies to it too. A reply of yours
// shows the bubble it answers above it, and a lead's bubble the message of yours it answers, when the hub says so. A
// message from another bot's lead, an agent or an integration is an ordinary bubble on the lead's side under one quiet
// centred line saying whom it is from ("Message from [avatar] Shop", FromLabel.tsx); this lead's text to another bot
// says whom it went to.
import { Paperclip, Pin, PinOff, Reply, Send } from "lucide-react";
import { Fragment, lazy, Suspense, useContext, useMemo, useRef, useState, type CSSProperties } from "react";
import type { AttachmentRef, ChatAnswers, ChatClosed, ChatMention, ChatMentionOrigin } from "../../../shared/contracts";
import { PREVIEW_SIDE } from "../../../shared/transfer";
import type { ChatItem } from "../../src/data/chat";
import { useDataIf, useToolQuery } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { useSeen } from "../live";
import {
  Avatar,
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
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { toHash } from "../shell/routes";
import { useBubbleActions } from "./actions";
import { fmtBytes, imageFit, pngDensity } from "./attachments";
import { FileCard } from "./blocks/FileCard";
import { BotRelay, isBotRelay } from "./BotRelay";
import { FromLabel } from "./FromLabel";
import { ChatShotsContext, ImageViewerContext, useOpenImage } from "./viewing";
import { Block } from "./blocks/Block";
import { answersOf, bubblesOf, isWide, quoteOf, unshownOnly, type Bubble } from "./bubbles";
import { MessageReceipt, ReceiptMarkView } from "./Composer";
import { shortClock } from "./format";
import { authorLabel, ENTER_MS, isMineRow, viaOf, type Arrival, type Row } from "./model";
import { Picture } from "./picture";
import { plainText } from "./plain";
import { useLooked } from "./looked";
import { shotsOf, viewerShots } from "./shots";
import { markOf, useShown } from "./shown";
import type { ProjectRef } from "./slots";
import { Message } from "./text";
import { LinkedReports } from "../artifacts/ArtifactCard";
import s from "./view.module.css";

// A turn's stamp and its list, loaded with the first reply that has one: the chat's first load stays as it was.
const TurnStamp = lazy(() => import("./TurnList"));

// The picture viewer comes after the first chat, once the app is idle.
const ImageViewerView = preloadable(() => import("./ImageViewer").then((m) => m.ImageViewer));
preloadWhenIdle(ImageViewerView);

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
      <span ref={box} className={s.attachmentWait} style={known} role="img" aria-busy aria-label={`Loading ${file.name}`} data-picture-wait />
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

function BubbleLine(props: {
  item: ChatItem;
  bubble: Bubble;
  first: boolean;
  last: boolean;
  /** The lead's: it takes replies. */
  lead: boolean;
  answer: string | undefined;
  enter: Arrival | undefined;
  /** Its place in the message, for the stagger as the message enters. */
  step: number;
  /** The message's first bubble. */
  opening: boolean;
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
}) {
  const { item, bubble, first, last, lead, mine } = props;
  const time = <span className={s.time}>{shortClock(item.at)}</span>;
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
  const reply = () => actions?.reply({ id: item.id, part: Number(bubble.key), quote: quoteOf(bubble.text) });
  const words = bubble.text.trim() !== "";
  const answers = lead && actions !== undefined;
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
          data-bubble={block ? bubble.block.kind : "text"}
          data-part={bubble.key}
          data-mentioned={!block && !bare && !mine && props.mentioned === true ? "" : undefined}
        >
          {block ? <Block block={bubble.block} answer={props.answer} /> : jumbo ? bubble.text.trim() : <Message text={bubble.text} project={actions?.project} blocks={blocks} mentions={props.mentions} />}
          {/* The reports its words link, each as its card: publishing one posts nothing in the chat by itself. */}
          {!block && !jumbo && !mine && actions !== undefined ? <LinkedReports project={actions.project} text={bubble.text} /> : null}
        </div>
      </ContextMenu>
      {props.receipt !== undefined ? <ReceiptMarkView item={item} latest={props.receipt} /> : null}
      {props.worked !== undefined ? (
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
        {lead && actions !== undefined ? (
          <>
            <Tooltip content="Reply">
              <Button variant="quiet" iconOnly aria-label="Reply" onClick={reply} tabIndex={-1}>
                <Reply />
              </Button>
            </Tooltip>
          </>
        ) : null}
        {props.worked !== undefined && actions !== undefined ? (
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
}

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

const MINI_AVATAR = 16;

/** A bot chip inside the quiet "Sent to …" / "From …" line under a bubble, opening that bot's chat (or message). */
function BotRefLink({ machineId, projectId, title, messageId }: { machineId: string; projectId: string; title: string; messageId?: string | undefined }) {
  const live = useDataIf((d) => d?.projects[projectKey({ machineId, projectId })]);
  const label = live?.title ?? title;
  const href = toHash({ id: "project", project: { machineId, projectId }, message: messageId ?? null });
  return (
    <a href={href} className={s.sentToBot} title={`Open ${label}`}>
      {live !== undefined ? <ProjectAvatar project={live} size={MINI_AVATAR} /> : <Avatar name={label} size={MINI_AVATAR} bot="idle" />}
      <span>{label}</span>
    </a>
  );
}

/** Quiet line under a bubble naming each bot a mention was delivered to. */
function SentToBots({ bots, enter }: { bots: ReadonlyArray<Extract<ChatMention, { kind: "bot" }>>; enter: { className?: string | undefined; style?: CSSProperties | undefined } }) {
  return (
    <div className={cx(s.sentTo, enter.className)} style={enter.style} data-sent-to="">
      <span>Sent to</span>
      {bots.map((b, idx) => (
        <Fragment key={`${b.machineId}/${b.projectId}`}>
          {idx > 0 ? <span aria-hidden>,</span> : null}
          <BotRefLink machineId={b.machineId} projectId={b.projectId} title={b.title} />
        </Fragment>
      ))}
    </div>
  );
}

/** Quiet line under a cross-bot `@mention` human message in the mentioned bot's chat, linking back to the origin. */
function MentionedFrom({ origin, enter }: { origin: ChatMentionOrigin; enter: { className?: string | undefined; style?: CSSProperties | undefined } }) {
  return (
    <div className={cx(s.sentTo, enter.className)} style={enter.style} data-mention-from="">
      <span>From</span>
      <BotRefLink machineId={origin.machineId} projectId={origin.projectId} title={origin.title} messageId={origin.messageId} />
    </div>
  );
}

export function MessageView({ row: r, project, mineLatest, afterRelay, enter }: { row: Extract<Row, { kind: "message" }>; project?: ProjectRef | undefined; mineLatest: boolean; afterRelay?: boolean | undefined; enter?: Arrival | undefined }) {
  const i = r.item;
  const actions = useBubbleActions();
  const projectRef = project ?? actions?.project;
  const mine = isMineRow(r);
  const lead = i.author === "lead" && !r.history;
  const body = r.reply?.body;
  const bubbles = useMemo((): readonly Bubble[] => (body !== undefined ? [{ kind: "text", key: "0", text: body }] : bubblesOf(i)), [i, body]);
  const typing = i.state === "streaming";
  const files = i.attachments.length > 0;
  const target = r.reply?.target;
  const quote = useEnter(enter);
  const tail = useEnter(enter, bubbles.length);
  const box = useRef<HTMLDivElement>(null);
  useLooked(box, i.id);
  const shots = useMemo(() => shotsOf(i, bubbles), [i, bubbles]);
  // The chat's pictures, where the chat gives them, so the viewer steps on past this message's: read only while open.
  const chatPictures = useContext(ChatShotsContext);
  const via = viaOf(i);
  const me = actions?.me;
  const markdownMentions = useMemo((): readonly MarkdownMention[] | undefined => {
    const list = i.mentions;
    if (list === undefined || list.length === 0) return undefined;
    return list.map((m): MarkdownMention =>
      m.kind === "bot"
        ? {
            kind: "bot",
            name: m.title,
            href: toHash({ id: "project", project: { machineId: m.machineId, projectId: m.projectId }, message: null }),
          }
        : { kind: "person", name: m.name, self: me !== undefined && m.personId === me },
    );
  }, [i.mentions, me]);
  const botMentions = useMemo(
    () => (i.message?.mentionFrom !== undefined ? [] : (i.mentions ?? []).filter((m): m is Extract<ChatMention, { kind: "bot" }> => m.kind === "bot")),
    [i.mentions, i.message?.mentionFrom],
  );
  const humanOrigin = i.author === "human" && !r.history ? i.message?.mentionFrom : undefined;
  // A text between two bots' leads renders as its own compact hairline row, never a speech bubble.
  const relay = isBotRelay(i, r.history);
  // Another bot's mirrored `@mention` reply, an agent or an integration writing in (not past order lines or a bot relay).
  const outside = i.author === "agent" && !r.history && !relay;
  const [viewing, setViewing] = useState<string | undefined>(undefined);
  if (relay && projectRef !== undefined) {
    const fullText = bubbles
      .filter((b) => b.kind === "text")
      .map((b) => b.text)
      .join("\n\n");
    return (
      <ImageViewerContext.Provider value={shots.length > 0 ? setViewing : undefined}>
        <div
          ref={box}
          className={cx(s.message, afterRelay === true ? s.messageRelay : s.messageRelayHead)}
          data-entry="message"
          data-author={i.author}
          data-glide="row"
        >
          <BotRelay row={r} project={projectRef} enter={quote} copyText={fullText}>
            {bubbles.map((b) => (
              <div key={b.key} className={s.relayPart}>
                {b.kind === "block" ? (
                  <Block block={b.block} answer={r.answered?.[b.key]} />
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
                {i.attachments.map((a) => (
                  <Attachment key={a.attachmentId} project={projectRef} file={a} />
                ))}
              </div>
            ) : null}
          </BotRelay>
          {viewing !== undefined ? (
            <Suspense fallback={null}>
              <ImageViewerView project={projectRef} shots={viewerShots(chatPictures?.(), shots, viewing)} at={viewing} onAt={setViewing} />
            </Suspense>
          ) : null}
        </div>
      </ImageViewerContext.Provider>
    );
  }
  return (
    <ImageViewerContext.Provider value={shots.length > 0 ? setViewing : undefined}>
      <div
        ref={box}
        className={cx(s.message, r.run && (outside ? s.messageFrom : s.messageHead), r.history && s.quietMessage, mine && s.mine)}
        data-entry="message"
        data-author={i.author}
        data-mine={mine ? "" : undefined}
        data-glide="row"
      >
        {r.run && outside ? <FromLabel message={i.message} /> : null}
        {r.head && !mine && i.author !== "lead" && !outside ? (
          <div className={s.head} data-head>
            <Text size="xs" tone="quiet">
              {r.by ?? authorLabel(i)}
            </Text>
          </div>
        ) : null}
        {r.reply !== undefined ? (
          <button type="button" className={cx(s.quote, quote.className)} style={quote.style} disabled={target === undefined} onClick={() => target !== undefined && actions?.show(target)} aria-label={`Replying to: ${r.reply.quote}`}>
            <Truncate size="xs" tone="quiet" expand="none" className={s.quoteText}>
              {r.reply.quote}
            </Truncate>
          </button>
        ) : null}
        {/* Streaming, nothing yet: the bot stands in the reply's place saying it writes (WakeRow.tsx), never dots. */}
        {typing ? null : (
          bubbles.map((b, n) => {
            const answers = lead ? answersOf(i, b.key) : undefined;
            // A quote between two bubbles ends the stack above it and starts the one below.
            const quoted = answers !== undefined;
            const nextKey = bubbles[n + 1]?.key;
            const breaksAfter = lead && nextKey !== undefined && answersOf(i, nextKey) !== undefined;
            return [
              answers !== undefined ? <AnswersQuote key={`answers:${b.key}`} answers={answers} after={n > 0} enter={quote} /> : null,
              <BubbleLine
                key={b.key}
                item={i}
                bubble={b}
                first={(r.run && n === 0) || quoted}
                last={(r.end && n === bubbles.length - 1 && !files) || breaksAfter}
                lead={lead}
                answer={r.answered?.[b.key]}
                enter={enter}
                step={n}
                opening={n === 0}
                mine={mine}
                mentioned={r.mentionedMe}
                mentions={markdownMentions}
                receipt={mine && n === bubbles.length - 1 ? mineLatest : undefined}
                worked={n === bubbles.length - 1 ? r.worked : undefined}
                closed={n === bubbles.length - 1 ? i.message?.closed : undefined}
              />,
            ];
          })
        )}
        {files && actions !== undefined ? (
          <div className={cx(s.attachments, tail.className)} style={tail.style}>
            {i.attachments.map((a) => (
              <Attachment key={a.attachmentId} project={actions.project} file={a} />
            ))}
          </div>
        ) : null}
        {botMentions.length > 0 ? <SentToBots bots={botMentions} enter={tail} /> : null}
        {humanOrigin !== undefined ? <MentionedFrom origin={humanOrigin} enter={tail} /> : null}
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
            <ImageViewerView project={actions.project} shots={viewerShots(chatPictures?.(), shots, viewing)} at={viewing} onAt={setViewing} />
          </Suspense>
        ) : null}
      </div>
    </ImageViewerContext.Provider>
  );
}
