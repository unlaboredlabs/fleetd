// The bot's live screens over the composer (decision chat.screens-out-of-chat): one glass capsule in the band, beside
// the island, saying how many are live; the chat itself shows none of them. A click (or Enter) opens a strip above it,
// as wide as the composer: a small live picture per screen (a few a minute while it is open, sessions/feed.ts), whose it
// is and its state, those asking for you first. A picture opens the screen in the panel to watch; one asking has Take
// over under it. While one asks, a small dot in the warning's colour on the capsule says so (its card in the chat says
// why). A second click, a press outside or Escape closes the strip. Floating in the band, it never moves the
// conversation.
import { Hand } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button, StateGlyph, Text, Truncate, cx } from "../../ui";
import { ScreenMark } from "../live";
import { useHref } from "../shell/navigation";
import type { ProjectKey } from "../shell/routes";
import { glyphOf, type BrowserSession } from "../sessions/model";
import { useSessions } from "../sessions/hub";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { cardView, liveScreens } from "./screens";
import { KindIcon, sessionRoute, useBotTitle, useTakeOver } from "./ScreenCard";
import card from "./screenCard.module.css";
import s from "./screensPill.module.css";

export function ScreensPill({ project }: { project: ProjectKey }) {
  const sessions = useSessions(project);
  const bot = useBotTitle(project);
  // A real iPhone's lend is the Phone tab's.
  const live = liveScreens(sessions).filter((x) => x.phone !== true);
  const box = useRef<HTMLDivElement>(null);
  const stripId = useId();
  const [open, setOpen] = useState(false);
  const shown = open && live.length > 0;
  // The pictures come only while the strip shows them.
  useScreenFeed(shown);
  // Open, a press anywhere outside closes it.
  useEffect(() => {
    if (!shown) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [shown]);
  if (live.length === 0) return null;
  const asking = live.filter((x) => x.state === "asking").length;
  const label = `${String(live.length)} live ${live.length === 1 ? "screen" : "screens"}${asking > 0 ? `, ${String(asking)} asking for you` : ""}`;
  return (
    <div
      ref={box}
      className={s.pill}
      data-screens-pill=""
      data-open={shown ? "" : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && shown) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <span className={s.capsule}>
        <button type="button" className={s.press} aria-label={label} aria-expanded={shown} aria-controls={shown ? stripId : undefined} onClick={() => setOpen((o) => !o)}>
          <ScreenMark />
          <span className={s.count}>
            {live.length} <span className={s.word}>live</span>
          </span>
          {asking > 0 ? <span className={s.dot} data-screens-asking="" aria-hidden /> : null}
        </button>
      </span>
      {shown ? (
        <ul id={stripId} className={s.strip} aria-label="Live screens" data-screens-strip="">
          {live.map((x) => (
            <Tile key={x.id} session={x} bot={bot} onOpened={() => setOpen(false)} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** One live screen in the strip: its picture, whose it is and its state; asking, why, and Take over. */
function Tile({ session: x, bot, onOpened }: { session: BrowserSession; bot: string; onOpened: () => void }) {
  const view = cardView(x, bot, 0);
  const thumb = useThumb(x.id);
  const take = useTakeOver(x);
  const href = useHref();
  const phone = x.kind === "ios" || x.kind === "android";
  return (
    <li className={cx(s.tile, view.asking && s.tileAsking)} data-screen-tile={x.id} data-state={x.state}>
      <a className={s.open} href={href(sessionRoute(x))} onClick={onOpened} aria-label={`Watch ${view.title}`}>
        <span className={cx(card.picture, s.picture, phone && card.phone, thumb === undefined && card.blank)} data-kind={x.kind ?? "browser"}>
          {thumb === undefined ? <KindIcon kind={x.kind} /> : <img src={thumb} alt="" draggable={false} />}
        </span>
        <span className={s.title}>{view.title}</span>
        <span className={s.state}>
          {view.asking ? <Hand aria-hidden className={s.hand} /> : <StateGlyph state={glyphOf(x.state)} label={view.state} size="sm" phase={x.id.length % 4} />}
          <Text size="xs" tone={view.tone} strong={view.asking} tabular>
            {view.state}
          </Text>
        </span>
      </a>
      {view.asking ? (
        <>
          <Truncate size="xs" tone="default" lines={2} expand="none">
            {view.line}
          </Truncate>
          <Button
            variant="primary"
            size="sm"
            icon={<Hand aria-hidden />}
            disabled={take.busy}
            onClick={() => {
              take.run();
              onOpened();
            }}
          >
            Take over
          </Button>
        </>
      ) : null}
    </li>
  );
}
