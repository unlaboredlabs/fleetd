// A screen asking for you, in the chat where it asked (the phone's screen card, on the desktop and the web; only while
// it asks, screenRows.ts: the rest are in the pill over the composer, ScreensPill.tsx, and on the Screens page): its
// small picture, a few a minute (sessions/feed.ts), whose it is, and why it asks in the warning's colour, with Take
// over, which takes it and opens it in the panel already yours. The picture and words open it in the panel. Once you
// have it, or it ended, it is gone from the chat; the words for those states stay for a render between (screens.ts).
// One that ended while it asked, before you took it over, stays to say so, with Ask again, which tells its agent to open
// a new one and ask you again; that one's card comes where it asks.
import { Globe, Hand, Laptop, Monitor, Play, RotateCcw, Smartphone } from "lucide-react";
import { useState } from "react";
import { Button, StateGlyph, Text, Truncate, cx } from "../../ui";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { useNow } from "../live";
import { setControl, useAskAgain } from "../sessions/live";
import { glyphOf, isLive, type BrowserSession } from "../sessions/model";
import { useSessions } from "../sessions/hub";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { usePoster } from "../sessions/poster";
import { navigate } from "../shell/navigation";
import { panelRoute, toHash, type ProjectKey } from "../shell/routes";
import { cardView } from "./screens";
import s from "./screenCard.module.css";
import v from "./view.module.css";

export const sessionRoute = (x: BrowserSession) => panelRoute(x.projectRef, { tab: "sessions", session: x.id });

/** The bot's name, for whose screen it is: "grokdemo’s browser". */
export const useBotTitle = (project: ProjectKey): string => useData((d) => d.projects[projectKey(project)]?.title ?? "The lead");

/** Takes the screen, then opens it in the panel, yours. */
export function useTakeOver(x: BrowserSession | undefined): { readonly busy: boolean; readonly run: () => void } {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  const run = () => {
    if (x === undefined) return;
    setBusy(true);
    void setControl(layer, x.id, "human").then((ok) => {
      setBusy(false);
      if (ok) navigate(sessionRoute(x));
    });
  };
  return { busy, run };
}

export function ScreenCard({ project, sessionId }: { project: ProjectKey; sessionId: string }) {
  const x = useSessions(project).find((one) => one.id === sessionId);
  const live = x !== undefined && isLive(x);
  useScreenFeed(live);
  const bot = useBotTitle(project);
  // An ended one says how long it ran, which no longer moves; a live one says no time.
  const now = useNow(false);
  const take = useTakeOver(x);
  const again = useAskAgain(x);
  const kept = useThumb(sessionId);
  // Once it ended with no live picture kept: its recording's first picture, which its replay opens on too.
  const poster = usePoster(x, x !== undefined && !live && kept === undefined);
  const thumb = kept ?? poster;
  if (x === undefined) return null;
  const card = cardView(x, bot, now);
  const href = toHash(sessionRoute(x));
  const phone = x.kind === "ios" || x.kind === "android";
  return (
    <div className={v.quietRow} data-entry="screen">
      <div className={cx(s.card, card.asking && s.asking, !card.live && s.ended)} data-screen-card={x.id} data-state={x.state}>
        <div className={s.main}>
          <a className={s.open} href={href} aria-label={`${card.action === "replay" ? "Replay" : "Watch"} ${card.title}: ${card.line}`}>
            <span className={cx(s.picture, phone && s.phone, thumb === undefined && s.blank)} data-kind={x.kind ?? "browser"}>
              {thumb === undefined ? <KindIcon kind={x.kind} /> : <img src={thumb} alt="" draggable={false} />}
              {card.asking ? (
                <span className={s.hand} aria-hidden>
                  <Hand />
                </span>
              ) : null}
            </span>
            <span className={s.words}>
              <span className={s.head}>
                <span className={s.title}>{card.title}</span>
                <span className={s.state}>
                  {card.live && !card.asking ? <StateGlyph state={glyphOf(x.state)} label={card.state} size="sm" phase={x.id.length % 4} /> : null}
                  <Text size="xs" tone={card.tone} strong={card.asking} tabular>
                    {card.state}
                  </Text>
                </span>
              </span>
              <Truncate size="xs" tone={card.asking ? "default" : "quiet"} lines={2} expand="none">
                {card.line}
              </Truncate>
            </span>
          </a>
          {card.action === "takeOver" ? (
            <Button variant="primary" size="sm" icon={<Hand aria-hidden />} disabled={take.busy} onClick={take.run}>
              Take over
            </Button>
          ) : card.action === "watch" ? (
            <Button variant="secondary" size="sm" onClick={() => navigate(sessionRoute(x))}>
              {x.state === "yours" ? "Open" : "Watch"}
            </Button>
          ) : card.action === "askAgain" ? (
            <Button variant="primary" size="sm" icon={<RotateCcw aria-hidden />} disabled={again.busy} onClick={again.run}>
              Ask again
            </Button>
          ) : card.action === "replay" ? (
            <Button variant="secondary" size="sm" icon={<Play aria-hidden />} onClick={() => navigate(sessionRoute(x))}>
              Replay
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function KindIcon({ kind }: { kind: BrowserSession["kind"] }) {
  const Icon = kind === undefined ? Globe : kind === "ios" || kind === "android" ? Smartphone : kind === "mac" ? Laptop : Monitor;
  return <Icon aria-hidden className={s.kindIcon} />;
}
