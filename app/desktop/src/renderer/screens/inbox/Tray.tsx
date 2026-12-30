// The button beside the bot's name: how many wait. It comes with the first and goes with the last, the name sliding
// over for it. Kept while the chat shows, it also reads the list and holds the inbox's keys.
import { Inbox as InboxIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { inboxLabel } from "../../../shared/inbox";
import type { ChatItem } from "../../src/data/chat";
import { useReadOf, useToolQuery } from "../../src/data/react";
import { onPhone, Tooltip, usePhone } from "../../ui";
import type { ProjectRef } from "../chat/slots";
import type { Inbox } from "./inbox";
import { useKeys } from "./keys";
import { useInboxView } from "./on";
import { useInbox, useSnapshot } from "./use";
import s from "./inbox.module.css";

export function Tray({ project, items }: { project: ProjectRef; items: readonly ChatItem[] | undefined }) {
  const inbox = useInbox(project);
  const input = useMemo(() => ({ projectRef: project }), [project]);
  const { data } = useToolQuery("inbox_list", input);
  const readNo = useReadOf("inbox_list", input);
  useLayoutEffect(() => inbox.feed(data?.items, readNo), [inbox, data, readNo]);
  useLayoutEffect(() => inbox.feedReplies(items ?? []), [inbox, items]);
  const { count, loaded } = useSnapshot(inbox);
  const view = useInboxView(inbox.key);
  // Another chat, or the switch off: it closes with its bot's.
  useEffect(() => () => inbox.close(), [inbox]);
  const phone = usePhone();
  useKeys(inbox, view !== undefined && !(phone && view.list));

  // The number of the last one stands while its answer is seen.
  const [last, setLast] = useState(count);
  if (count > 0 && count !== last) setLast(count);
  const wanted = count > 0 || view?.run === true;
  // What waits as the chat opens is simply there; what comes later slides in.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!loaded || settled) return;
    const at = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(at);
  }, [loaded, settled]);
  const [there, setThere] = useState(wanted);
  if (wanted && !there) setThere(true);
  if (!there) return null;
  return <Button inbox={inbox} count={count === 0 ? last : count} waiting={count} open={view?.run === true} slides={settled} leaving={!wanted} onGone={() => setThere(false)} />;
}

/** The room it opens and closes is its own width, whatever the number. */
const wide = (slot: HTMLElement | null) => {
  const button = slot?.firstElementChild;
  if (button instanceof HTMLElement) slot?.style.setProperty("--tray-w", `${String(button.offsetWidth)}px`);
};

function Button(props: { inbox: Inbox; count: number; waiting: number; open: boolean; slides: boolean; leaving: boolean; onGone: () => void }) {
  const { inbox, count, open, leaving, onGone } = props;
  const [enters] = useState(props.slides);
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(onGone, 180);
    return () => clearTimeout(t);
  }, [leaving, onGone]);
  const label = inboxLabel(props.waiting);
  return (
    <div ref={wide} className={s.traySlot} data-before="" data-enter={(enters && !leaving) || undefined} data-leave={leaving || undefined}>
      <Tooltip content={label} side="bottom">
        <button type="button" className={s.tray} data-tray="" aria-label={label} aria-pressed={open} tabIndex={leaving ? -1 : undefined} onClick={() => inbox.toggle(onPhone())}>
          <InboxIcon aria-hidden />
          <span className={s.count}>{count}</span>
        </button>
      </Tooltip>
    </div>
  );
}
