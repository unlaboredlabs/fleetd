// An opened fleetd://pair link. The workspace is asked what it leads to first: an invite says who sent it, to which
// workspace and as what, with Join; one that no longer works says so. The address and the code stay out of sight. A
// code from `fleetd pair` (or a workspace too old to say) goes on to the connect form, filled in.
import { useEffect, useState, type ReactNode } from "react";
import { inviteLine, inviteTitle, type PairFailure, type PairLook } from "../../../shared/pairing";
import { cleanLabel, defaultLabel } from "../../../shared/hubs";
import { Bot, Button, Text } from "../../ui";
import { navigate } from "../shell/navigation";
import { HOME } from "../shell/routes";
import { showHub } from "../shell/sidebarLayout";
import { writeKept } from "../start/kept";
import { linkNote } from "./form";
import { Failure, Prose } from "./Prose";
import { Stage } from "./SignIn";
import s from "./signin.module.css";

/** Into the workspace, off this screen even when the route already names it, as a first one's does. */
const enter = (hub: string): void => {
  navigate({ ...HOME, at: hub });
  showHub(hub);
};

/** Past this with no answer, the wait says what it's doing. */
const SAY_MS = 500;

interface Asked {
  readonly look: PairLook;
  readonly note: string | null;
}

/** What the link leads to and, when it's no good, whether another install holds fleetd:// links. */
const askAbout = async (hub: string, code: string): Promise<Asked> => {
  const look = await window.fleetd.pair.look({ hub, code }).catch((): PairLook => ({ kind: "code" }));
  if (look.kind !== "failed" || !look.reached) return { look, note: null };
  // The link may have been meant for another install that holds fleetd://; main claims it back when it should.
  const before = await window.fleetd.app.linkHandler(null);
  const after = await window.fleetd.app.linkHandler("pair-failed");
  return { look, note: after.packaged ? linkNote(before, after) : null };
};

export function InviteLink({ hub, code, onLeave, children }: { hub: string; code: string; onLeave: () => void; children: ReactNode }) {
  const [asked, setAsked] = useState<Asked | null>(null);
  const [slow, setSlow] = useState(false);
  const [joining, setJoining] = useState(false);
  const [failure, setFailure] = useState<PairFailure | null>(null);
  useEffect(() => {
    void askAbout(hub, code).then(setAsked);
    const timer = setTimeout(() => setSlow(true), SAY_MS);
    return () => clearTimeout(timer);
  }, [hub, code]);

  if (asked === null) return slow ? <Panel id="onboarding.invite" state="thinking" title="Opening your invite" /> : null;
  const { look, note } = asked;
  if (look.kind === "code") return children;
  if (look.kind === "failed") {
    return (
      <Panel id="onboarding.invite" state="error" title={look.failure.message.replace(/\.$/u, "")} line={look.failure.fix}>
        {note === null ? null : <Prose text={note} />}
        <div className={s.waitActions}>
          {look.reached ? null : (
            <Button
              variant="primary"
              size="md"
              onClick={() => {
                setAsked(null);
                void askAbout(hub, code).then(setAsked);
              }}
            >
              Try again
            </Button>
          )}
          <Button variant={look.reached ? "primary" : "quiet"} size="md" onClick={onLeave}>
            {look.reached ? "Close" : "Not now"}
          </Button>
        </div>
      </Panel>
    );
  }
  const { invite, here } = look;
  if (here !== undefined && invite.state === "open") {
    return (
      <Panel id="onboarding.invite" state="idle" title={`You're already in ${here.label}`} line={`This invite is for ${invite.person}, to open on their own computer.`}>
        <div className={s.waitActions}>
          <Button variant="primary" size="md" onClick={() => enter(here.id)}>
            {`Open ${here.label}`}
          </Button>
        </div>
      </Panel>
    );
  }
  const join = async () => {
    setJoining(true);
    setFailure(null);
    const label = cleanLabel(invite.workspace ?? "") ?? defaultLabel(hub);
    const out = await window.fleetd.pair.redeem({ hub, code, target: { label } }).catch(() => null);
    if (out?.ok === true) {
      // They came to work with a team: its bots open, never the steps that set a workspace up (start/firstOpen.tsx).
      if (out.hub !== undefined) writeKept(out.hub, { opened: true });
      return out.hub === undefined ? onLeave() : enter(out.hub);
    }
    // Used or taken back since it was opened: the workspace says which.
    if (out !== null && out.failure.code.startsWith("pair_code_")) setAsked(await askAbout(hub, code));
    else setFailure(out?.failure ?? { code: "", message: "This app couldn't join.", fix: "Open the link again." });
    setJoining(false);
  };
  const open = invite.state === "open";
  return (
    <Panel id="onboarding.invite" state={open ? (joining ? "thinking" : "idle") : "error"} title={inviteTitle(invite)} line={inviteLine(invite)}>
      {failure === null ? null : <Failure failure={failure} />}
      <div className={s.waitActions}>
        {open ? (
          <>
            <Button variant="primary" size="md" disabled={joining} onClick={() => void join()}>
              {joining ? "Joining…" : "Join"}
            </Button>
            <Button variant="quiet" size="md" disabled={joining} onClick={onLeave}>
              Not now
            </Button>
          </>
        ) : (
          <Button variant="primary" size="md" onClick={onLeave}>
            Close
          </Button>
        )}
      </div>
    </Panel>
  );
}

function Panel({ id, state, title, line, children }: { id: string; state: "idle" | "thinking" | "error"; title: string; line?: string | undefined; children?: ReactNode }) {
  return (
    <Stage id={id}>
      <Bot state={state} size={64} />
      <Text as="h1" size="xl" strong className={s.title}>
        {title}
      </Text>
      {line === undefined ? null : (
        <Text as="p" tone="quiet" className={s.lede}>
          {line}
        </Text>
      )}
      {children}
    </Stage>
  );
}
