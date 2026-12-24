// The panel's Phone tab: the real iPhone plugged into a Mac, where an admin let agents borrow it (Settings › Workspace ›
// Machines › the Mac). It joins the row only while a Mac has its phone turned on (ProjectPanel.tsx), apart from the
// Agents tab's screens. For each such Mac, one card: the phone as the Mac sees it (plugged in, locked, why it can't be
// lent now), its setup steps while any is left, who holds it and since when, with End, and who waits, a person first;
// "I'm using it" puts you ahead of every agent and Hand back gives it on. While this bot's agent holds it, its small
// picture, and Watch opens the lend's screen in the tab (SessionView, the Screens viewer: live, take over, its replay
// once it ends). Under the cards, this bot's earlier lends, each opening its replay. Who holds the phone changes on the
// Mac, which says so in its heartbeat, so the tab reads machine_roles again while it shows.
import { Smartphone } from "lucide-react";
import { useLayoutEffect, useMemo, useState } from "react";
import type { MachinePhone, MachineRolesEntry, PhoneAct, PhoneHolder } from "../../../shared/contracts";
import { clock } from "../../../shared/clock";
import { useNoOwnMachine } from "../../src/data/react";
import { Button, StateGlyph, Text, Tooltip, Truncate, cx, toast } from "../../ui";
import { useNow } from "../live/clock";
import { GroupLabel, PanelEmpty } from "../panel/folds";
import type { PaneProps } from "../panel/tabs";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { useSessions } from "../sessions/hub";
import { isLive, type BrowserSession } from "../sessions/model";
import { SessionRow } from "../sessions/SessionRows";
import { SessionView } from "../sessions/SessionView";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { navigate } from "../shell/navigation";
import { listView, panelRoute, type ProjectKey } from "../shell/routes";
import { connectionWords, statusOf } from "./model";
import { usePhoneMacs } from "./usePhones";
import s from "./phone.module.css";

/** How often the open tab reads who holds the phone again: the Mac says it in its heartbeat, with no event. */
const READ_EVERY_MS = 10_000;

/** The tab: the cards and the earlier lends, or one lend's screen. */
export function PhoneTab({ project, view, onWide }: PaneProps) {
  const session = view.tab === "phone" ? view.session : null;
  useLayoutEffect(() => {
    onWide(session !== null);
  }, [session, onWide]);
  useLayoutEffect(() => () => onWide(false), [onWide]);
  if (session !== null) return <SessionView key={session} project={project} id={session} onBack={() => navigate(panelRoute(project, listView("phone")))} />;
  return <PhonePane project={project} />;
}

function PhonePane({ project }: { project: ProjectKey }) {
  const macs = usePhoneMacs(READ_EVERY_MS);
  const ours = useNoOwnMachine();
  const sessions = useSessions(project);
  const phones = useMemo(() => sessions.filter((x) => x.phone === true), [sessions]);
  const ended = phones.filter((x) => !isLive(x));
  const now = useNow(true, 60_000);
  if (macs === undefined) return <div className={s.pane} aria-busy="true" data-screen="phone" />;
  if (macs.length === 0) {
    return (
      <div className={s.pane} data-screen="phone">
        <PanelEmpty title="No iPhone is turned on" line={ours ? "It takes an iPhone plugged into a Mac of your own." : "An admin turns one on on its Mac’s page: Settings › Workspace › Machines."} />
      </div>
    );
  }
  return (
    <div className={s.pane} data-screen="phone">
      <div className={s.list}>
        {macs.map((m) =>
          m.phone === undefined ? null : <PhoneCard key={m.machineId} mac={m} phone={m.phone} live={phones.find((x) => isLive(x) && x.id === m.phone?.holder?.sessionId)} project={project} />,
        )}
        {ended.length === 0 ? null : (
          <>
            <GroupLabel label="Recent uses" count={ended.length} />
            {ended.map((x) => (
              <SessionRow key={x.id} list={`phone:${project.machineId}/${project.projectId}`} session={x} now={now} />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

/** One Mac's phone: what it is and how it stands, its steps left, its holder with End, its line, and your own turn. */
function PhoneCard({ mac, phone, live, project }: { mac: MachineRolesEntry; phone: MachinePhone; live: BrowserSession | undefined; project: ProjectKey }) {
  const act = usePhoneAct(mac.machineId);
  const status = statusOf(phone, mac.online);
  const todo = phone.checks.filter((c) => !c.ok);
  const mine = phone.holder?.you === true;
  const waiting = phone.line.some((p) => p.you === true);
  // A person took the agent's lend over (I'm using it): Hand back gives it back to the agent.
  const taken = phone.holder?.paused === true;
  const about = [phone.model, phone.os === undefined ? undefined : `iOS ${phone.os}`, connectionWords(phone), `on ${mac.name}`].filter((w) => w !== undefined && w !== "").join(" · ");
  return (
    <section className={s.card} aria-label={phone.name ?? `${mac.name}’s iPhone`} data-phone={mac.machineId} data-status={status.word}>
      <div className={s.head}>
        <Smartphone aria-hidden className={s.icon} />
        <div className={s.words}>
          <Text strong>{phone.name ?? "No iPhone plugged in"}</Text>
          <Text size="sm" tone="quiet">
            {about}
          </Text>
        </div>
        <Text size="sm" tone={status.tone} className={s.state}>
          {status.word}
        </Text>
      </div>
      {phone.problem === undefined ? null : (
        <Text size="sm" tone="warning" className={s.problem}>
          {phone.problem}
        </Text>
      )}
      {todo.length === 0 ? null : (
        <ul className={s.steps} aria-label="Setup left">
          {todo.map((c) => (
            <li key={c.id} data-phone-check={c.id}>
              <Text size="sm">{c.label}</Text>
              {c.fix === undefined ? null : (
                <Text size="sm" tone="quiet">
                  {c.fix}
                </Text>
              )}
            </li>
          ))}
        </ul>
      )}
      {phone.holder === undefined ? null : <Holder holder={phone.holder} live={live} project={project} onEnd={() => act.run(mine ? "hand_back" : "end")} busy={act.busy} />}
      {phone.line.length === 0 ? null : (
        <div className={s.line}>
          <Text size="sm" tone="quiet">
            Waiting
          </Text>
          <ol>
            {phone.line.map((p, i) => (
              <li key={`${p.title}:${String(i)}`}>
                <Text size="sm">{p.you === true ? "You" : p.title}</Text>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className={s.actions}>
        {mine || taken || waiting ? (
          <Button size="sm" disabled={act.busy} onClick={() => act.run("hand_back")}>
            {mine || taken ? "Hand back" : "Leave the line"}
          </Button>
        ) : (
          <Tooltip content="You go ahead of every agent: the one holding it now waits while you use it." side="bottom">
            <Button size="sm" disabled={act.busy || !mac.online} onClick={() => act.run("use")}>
              I’m using it
            </Button>
          </Tooltip>
        )}
      </div>
    </section>
  );
}

/** Who holds the phone, since when and for which app; this bot's agent's small picture and Watch; End. */
function Holder({ holder, live, project, onEnd, busy }: { holder: PhoneHolder; live: BrowserSession | undefined; project: ProjectKey; onEnd: () => void; busy: boolean }) {
  useScreenFeed(live !== undefined);
  const thumb = useThumb(live?.id ?? "");
  const since = holder.since === undefined ? undefined : `since ${clock(holder.since)}`;
  const what = [since, holder.paused === true ? "a person has control" : undefined].filter((w) => w !== undefined).join(" · ");
  const watch = live === undefined ? undefined : () => navigate(panelRoute(project, { tab: "phone", session: live.id }));
  return (
    <div className={s.holder} data-holder={holder.person === true ? "person" : "agent"}>
      {watch === undefined ? null : (
        <button type="button" className={cx(s.picture, thumb === undefined && s.empty)} onClick={watch} aria-label="Watch the iPhone">
          {thumb === undefined ? <StateGlyph state="working" label="Live" /> : <img src={thumb} alt="" draggable={false} />}
        </button>
      )}
      <div className={s.words}>
        <Text size="sm" tone="quiet">
          {holder.person === true ? "In use by" : "Held by"}
        </Text>
        <Truncate size="sm" expand="none">
          {holder.you === true ? "You" : holder.title}
        </Truncate>
        {what === "" && holder.app === undefined ? null : (
          <Text size="xs" tone="quiet">
            {what}
            {holder.app === undefined ? null : (
              <>
                {what === "" ? null : " · "}
                <Text size="xs" tone="quiet" mono>
                  {holder.app}
                </Text>
              </>
            )}
          </Text>
        )}
      </div>
      <div className={s.holderActions}>
        {watch === undefined ? null : (
          <Button size="sm" variant="quiet" onClick={watch}>
            Watch
          </Button>
        )}
        {holder.you === true ? null : (
          <Tooltip content="Ends the lend now: the agent’s next phone command says so, and the next in line gets the phone." side="bottom">
            <Button size="sm" variant="quiet" disabled={busy} onClick={onEnd}>
              End
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

/** A person's act on a Mac's phone (phone_set): what the Mac said, as a toast; the phones read again. */
function usePhoneAct(machineId: string): { run: (act: PhoneAct) => void; busy: boolean } {
  const call = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const run = (act: PhoneAct) => {
    setBusy(true);
    call("phone_set", { machineId, act })
      .then(
        (out) => toast({ title: out.next }),
        (e: unknown) => toast({ title: "Not done", description: errorText(e), tone: "danger" }),
      )
      .finally(() => {
        setBusy(false);
        refetch(["machine_roles"]);
      });
  };
  return { run, busy };
}
