// An HTML artifact, in a frame of its own (main/artifactFrames.ts): main keeps the page and answers its frame at a
// one-off fleetd-artifact:// address with a CSP that lets its inline scripts run and nothing load. The frame is
// sandboxed here too, allow-scripts alone: an opaque origin, so it can't reach this page, its storage or the bridge.
// Its page draws on white unless it sets its own background, as a page in a browser would. A link a person clicks in it
// comes here as a message (ARTIFACT_LINK) with the page's key, which only main's first script in the page holds, and
// opens in the browser as a Markdown link does: the page's own scripts can't open anything. A file the page saves comes
// the same way, as its bytes (ARTIFACT_SAVE): the frame itself may download nothing. The app's window sees
// none of a frame's input, so the page tells here when it is used: an update's restart waits for someone reading it, and,
// once they entered something in it, for as long as it stays open (src/held.ts).
import { useEffect, useRef, useState } from "react";
import type { ArtifactSource } from "../../../preload/api";
import { imageOf, linkOf, saveOf, usedIn } from "../../../shared/artifactLink";
import { RESTART_AFTER_S } from "../../../shared/updates";
import { useDataLayer } from "../../src/data/react";
import { holdOnReload } from "../../src/held";
import { Button, Text, toast } from "../../ui";
import s from "./artifacts.module.css";
import { pageImageMenu, savePageFile } from "./pageFile";

/** The pages shown that the person used, by their key: until when each holds (always, once something was entered). */
const used = new Map<string, number>();
holdOnReload(() => [...used.values()].some((until) => until > Date.now()));

export function HtmlFrame({ html, title, source }: { html: string; title: string; source?: ArtifactSource }) {
  // The address main gave for the page it was handed; none while it answers for a new one.
  const [framed, setFramed] = useState<{ html: string; url: string; key: string } | { html: string; failed: true } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const { hub } = useDataLayer();
  useEffect(() => {
    let live = true;
    window.fleetd.artifactFrame(html, hub, source).then(
      ({ url, key }) => {
        if (live) setFramed({ html, url, key });
      },
      () => {
        if (live) setFramed({ html, failed: true });
      },
    );
    return () => {
      live = false;
    };
    // `source` names the same page as `html`: a new one comes with new html.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, hub, attempt]);
  const shown = framed?.html === html ? framed : null;
  const key = shown !== null && "key" in shown ? shown.key : null;
  useEffect(() => {
    if (key === null) return;
    const onMessage = (e: MessageEvent) => {
      if (frame.current === null || e.source !== frame.current.contentWindow) return;
      const use = usedIn(e.data, key);
      if (use !== undefined) used.set(key, Math.max(used.get(key) ?? 0, use === "entered" ? Infinity : Date.now() + RESTART_AFTER_S * 1000));
      const href = linkOf(e.data, key);
      if (href !== undefined) void window.fleetd.openExternal(href);
      const picture = imageOf(e.data, key);
      if (picture === null) toast({ tone: "danger", title: "Couldn’t read this image", description: "The browser blocked it or it’s too large to draw." });
      else if (picture !== undefined) void pageImageMenu(picture.name || title, picture.file);
      const made = saveOf(e.data, key);
      if (made !== undefined) void savePageFile(made.name, made.file);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      used.delete(key);
    };
  }, [key, title]);
  return (
    <div className={s.frameWrap}>
      {shown === null ? (
        <div className={s.frame} aria-busy="true" />
      ) : "failed" in shown ? (
        <div className={s.note} role="alert">
          <Text tone="quiet">Couldn’t show this page.</Text>
          <Button onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
        </div>
      ) : (
        <iframe ref={frame} className={s.frame} src={shown.url} sandbox="allow-scripts" referrerPolicy="no-referrer" title={title} />
      )}
    </div>
  );
}
