// A screen asking for you, in the chat where it asked (the phone's screen card, on the desktop and the web), laid out as
// every card that asks for something is (inline/Ask.tsx): its picture, a few a minute (sessions/feed.ts), whose it is,
// why it asks in its agent's words, and Take over, which takes it and opens it in the panel already yours. The picture
// opens it in the panel. While you have it there the card says so; with its panel closed, or the page opened again, it is
// Take over again, as its agent still waits for you. Once you handed it back, or it ended, the card stays as it was with
// how it went in the button's place while the chat is open, and is gone from it after (screenRows.ts): the rest are in the pill over the composer
// (ScreensPill.tsx) and on the Screens page. One that ended while it asked, before you took it over, stays to say so,
// with Ask again, which tells its agent to open a new one and ask you again; that one's card comes where it asks.
import { Globe, Laptop, Monitor, Smartphone } from "lucide-react";
import { useState } from "react";
import { Button, cx } from "../../ui";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Ask, Decide, Quote, Said } from "../inline/Ask";
import { marks } from "../inline/Exact";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { setControl, useAskAgain } from "../sessions/live";
import { isLive, type BrowserSession } from "../sessions/model";
import { useSessions } from "../sessions/hub";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { usePoster } from "../sessions/poster";
import { navigate, useHref, useRoute } from "../shell/navigation";
import { panelRoute, sameProject, type ProjectKey } from "../shell/routes";
import { cardView, isLeads, KIND_WORD } from "./screens";
import g from "../inline/GoogleAsk.module.css";
import s from "./screenCard.module.css";
import v from "./view.module.css";

export const sessionRoute = (x: BrowserSession) => panelRoute(x.projectRef, { tab: "sessions", session: x.id });

/** The bot's name, for whose screen it is: "grokdemo’s browser". */
export const useBotTitle = (project: ProjectKey): string => useData((d) => d.projects[projectKey(project)]?.title ?? "The bot");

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
  const owner = useData((d) => d.projects[projectKey(project)]);
  const bot = useBotTitle(project);
  const take = useTakeOver(x);
  const href = useHref();
  const again = useAskAgain(x);
  const route = useRoute();
  const kept = useThumb(sessionId);
  // Once it ended with no live picture kept: its recording's first picture, which its replay opens on too.
  const poster = usePoster(x, x !== undefined && !live && kept === undefined);
  const thumb = kept ?? poster;
  if (x === undefined) return null;
  const card = cardView(x, bot, 0);
  const open = route.id === "project" && sameProject(route.project, project) && route.panel?.tab === "sessions" && route.panel.session === sessionId;
  const takes = card.action === "takeOver" || (x.state === "yours" && x.openedBy === undefined && !open);
  const waits = takes || card.action === "askAgain";
  const phone = x.kind === "ios" || x.kind === "android";
  const kind = KIND_WORD[x.kind ?? "browser"];
  const need = waits ? "needs" : "needed";
  return (
    <div className={v.quietRow} data-entry="screen">
      <section className={g.card} data-screen-card={x.id} data-state={x.state} data-answered={!waits || undefined} aria-label={card.title}>
        <Ask
          who={bot}
          face={owner === undefined ? null : <ProjectAvatar project={owner} size={20} />}
          wants={
            isLeads(x) ? (
              <>{need} you in its {kind}</>
            ) : (
              <>{need} you in the {kind} of <Quote text={x.agent.title} /></>
            )
          }
          bar={
            <a className={s.open} href={href(sessionRoute(x))} aria-label={`${card.action === "replay" ? "Replay" : "Watch"} ${card.title}: ${card.line}`}>
              <span className={cx(s.picture, s.wide, phone && s.phone, thumb === undefined && s.blank, !live && s.ended)} data-kind={x.kind ?? "browser"}>
                {thumb === undefined ? <KindIcon kind={x.kind} /> : <img src={thumb} alt="" draggable={false} />}
              </span>
            </a>
          }
          decide={
            takes ? (
              <Decide>
                <Button variant="primary" disabled={take.busy} onClick={take.run}>
                  Take over
                </Button>
              </Decide>
            ) : card.action === "askAgain" ? (
              <Decide said={card.line}>
                <Button variant="primary" disabled={again.busy} onClick={again.run}>
                  Ask again
                </Button>
              </Decide>
            ) : (
              <Decide said={x.endedAsking !== undefined ? card.line : x.state === "yours" ? "You’re in control" : live ? "Handed back" : "Ended"} />
            )
          }
        >
          <Said text={x.handoff?.reason ?? x.asked?.reason ?? x.purpose} draw={marks} />
        </Ask>
      </section>
    </div>
  );
}

export function KindIcon({ kind }: { kind: BrowserSession["kind"] }) {
  const Icon = kind === undefined ? Globe : kind === "ios" || kind === "android" ? Smartphone : kind === "mac" ? Laptop : Monitor;
  return <Icon aria-hidden className={s.kindIcon} />;
}
