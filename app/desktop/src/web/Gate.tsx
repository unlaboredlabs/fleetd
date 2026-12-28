// What the web app shows before the app itself: Sign in when no one is (WorkOS's page by a navigation: Google, GitHub
// or an email code), each invitation to answer, a workspace's own company sign-in when it is due again, or why there's no team to open. In Get started's own look
// (screens/start): the bot and the title where that page has them, and under them one soft box holding the screen's
// one thing to do, as that page's open step does, so signing in, joining and setting up read as one page.
import { lazy, StrictMode, Suspense, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { invitationLine } from "../shared/accounts";
import { LEGAL_PAGES } from "../shared/legal";
import { REPORT_PROBLEM, reportMail } from "../shared/support";
import type { BotState } from "../shared/bot";
import type { AccountPreviewOutcome, DeleteAccountOutcome } from "../shared/cloud";
import { addLaterFonts } from "../renderer/ui/laterFonts";
import { cx } from "../renderer/ui/lib/cx";
import { Bot } from "../renderer/ui/primitives/Bot";
import { Button } from "../renderer/ui/primitives/Button";
import { Text } from "../renderer/ui/text/Text";
import { ThemeProvider } from "../renderer/ui/theme";
import st from "../renderer/screens/start/start.module.css";
import s from "./gate.module.css";
import type { WebFailure, WebInvitation, WebRenewal } from "./session";

let gateRoot: Root | null = null;

/** Mounts or updates the gate in `element` without loading Radix overlays, icons, or the signed-in shell. */
export const renderGate = (element: HTMLElement, view: GateView, actions: GateActions): (() => void) => {
  // Its title and the box's line are medium weight: with no chat to make room for, those faces load now, rather than
  // the browser bolding Regular (smeared stems) on the first page a new person sees. The app's later call does nothing.
  addLaterFonts("block");
  gateRoot ??= createRoot(element);
  gateRoot.render(
    <StrictMode>
      <ThemeProvider>
        <Gate view={view} actions={actions} />
      </ThemeProvider>
    </StrictMode>,
  );
  return () => {
    gateRoot?.unmount();
    gateRoot = null;
  };
};

// Loaded only in the no-workspace view, never on the signed-out sign-in page.
const DeleteAccountDialog = lazy(() =>
  import("../renderer/screens/settings/DeleteAccountDialog").then((m) => ({ default: m.DeleteAccountDialog })),
);

export type GateView =
  /** `deleted`: the person just deleted their account here (shell.ts deleteAccount), which the page says first. */
  | { readonly at: "signed-out"; readonly deleted?: true }
  | { readonly at: "failed"; readonly failure: WebFailure }
  | { readonly at: "invited"; readonly email: string; readonly invitations: readonly WebInvitation[]; readonly removed?: string }
  /** `others`: the person has other workspaces to go on to, or to sign in to again. */
  | { readonly at: "renew"; readonly team: WebRenewal; readonly others: boolean }
  | { readonly at: "no-team"; readonly email: string; readonly removed?: string };

export interface GateActions {
  readonly signIn: () => void;
  /** WorkOS's page on its sign-up form: the site's Sign up lands here, so making an account is a button, not a link under Sign in. */
  readonly signUp: () => void;
  readonly retry: () => void;
  /** Joins one invitation; its refusal, or null once joined. */
  readonly join: (invitation: WebInvitation) => Promise<WebFailure | null>;
  /** On to the app, with the invitations left for another time. */
  readonly later: () => void;
  /** To a workspace's own company sign-in and back here, and on without that workspace for now. */
  readonly renew: (team: WebRenewal) => void;
  readonly renewLater: (team: WebRenewal) => void;
  /** A team of the person's own (someone who came by an invitation has none); its refusal, or null once made. */
  readonly makeTeam: () => Promise<WebFailure | null>;
  readonly signOut: () => void;
  /** The account whose session ended while the app was open (ended.ts): Sign in says so, and signs back in as it. */
  readonly ended?: string | undefined;
  /** What deleting the account would take, and the delete: for one in no workspace, with nowhere else to do it. */
  readonly accountPreview: () => Promise<AccountPreviewOutcome>;
  readonly deleteAccount: (email: string) => Promise<DeleteAccountOutcome>;
  /** The account is gone: the page starts over, signed out. */
  readonly deleted: () => void;
}

/** The page: the bot and its title where Get started has them (under the app's top bar's height), then the box, and
 * under it `foot`. */
function Stage({ id, bot, title, children, foot }: { id: string; bot: BotState; title: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <div className={s.frame}>
      <div className={st.screen} data-screen={id}>
        <div className={st.column}>
          <div className={st.head}>
            <Bot state={bot} size={64} />
            <Text as="h1" size="xl" strong className={st.title}>
              {title}
            </Text>
          </div>
          <div className={s.box}>{children}</div>
          {foot}
        </div>
      </div>
    </div>
  );
}

export function Gate({ view, actions }: { view: GateView; actions: GateActions }) {
  if (view.at === "signed-out") {
    return (
      <Stage
        id="web.sign-in"
        bot="idle"
        title="Welcome to fleetd"
        foot={
          <>
            <Legal />
            <Report where="Signing in to fleetd's web app" />
          </>
        }
      >
        {view.deleted === true ? (
          // After Delete account the page was only the welcome, with no word that the account was gone (S10).
          <div role="status" className={s.deleted} data-deleted="">
            <Text strong>Your fleetd account is deleted, with its workspaces.</Text>
            <Text tone="quiet">A machine you joined stops fleetd by itself. To remove fleetd there, run fleetd uninstall on it.</Text>
          </div>
        ) : null}
        <Text strong>{actions.ended === undefined ? "Sign in, or make an account" : "Your session ended"}</Text>
        <Text tone="quiet">{actions.ended === undefined ? "With Google, GitHub, Apple or a code by email." : `Sign in again as ${actions.ended} to go on where you were.`}</Text>
        <div className={st.actions}>
          <Button variant="primary" size="md" onClick={actions.signIn}>
            Sign in
          </Button>
          <Button size="md" onClick={actions.signUp}>
            Make an account
          </Button>
        </div>
      </Stage>
    );
  }
  if (view.at === "failed") {
    return (
      <Stage id="web.failed" bot="error" title="Can't open fleetd" foot={<Report where={`fleetd's web app didn't open: ${view.failure.message}`} />}>
        <Text strong>{view.failure.message}</Text>
        {view.failure.fix === undefined ? null : <Text tone="quiet">{view.failure.fix}</Text>}
        <div className={st.actions}>
          <Button variant="primary" size="md" onClick={actions.retry}>
            Try again
          </Button>
        </div>
      </Stage>
    );
  }
  if (view.at === "renew") {
    return (
      <Stage id="web.renew" bot="idle" title={`Sign in to ${view.team.name} again`} foot={<><Owners onSignIn={actions.signIn} /><Report where="Signing in again through a company's sign-in" /></>}>
        <Text strong>Your company asks for this now and then</Text>
        <Text tone="quiet">You go on where you were, and nothing you wrote here is lost.</Text>
        <div className={st.actions}>
          <Button variant="primary" size="md" onClick={() => actions.renew(view.team)}>
            Continue with your company's sign-in
          </Button>
          {view.others ? (
            <Button size="md" variant="quiet" onClick={() => actions.renewLater(view.team)}>
              Not now
            </Button>
          ) : (
            <Button size="md" variant="quiet" onClick={actions.signOut}>
              Sign out
            </Button>
          )}
        </div>
      </Stage>
    );
  }
  if (view.at === "no-team") return <NoTeam email={view.email} removed={view.removed} actions={actions} />;
  return <Invitations view={view} actions={actions} />;
}

/** A mail to support from the gate, which has no app to say more: where it is, and the browser. */
const gateReport = (where: string) => reportMail(`${where}\n${typeof navigator === "undefined" ? "" : navigator.userAgent}`);

/** Owners are let in however they sign in, so a company sign-in that is broken or isn't theirs is no dead end; anyone else is refused there in plain words. */
function Owners({ onSignIn }: { onSignIn: () => void }) {
  return (
    <Text as="p" size="sm" tone="quiet" className={s.foot}>
      Are you an owner?{" "}
      <Button variant="link" className={s.link} onClick={onSignIn}>
        Sign in another way
      </Button>
    </Text>
  );
}

/** Report a problem, quiet under the box: someone whose sign-in code never comes has somewhere to turn. */
function Report({ where }: { where: string }) {
  return (
    <Text as="p" size="sm" tone="quiet" className={cx(s.foot, s.report)}>
      Stuck?{" "}
      <a className={s.link} href={gateReport(where)} data-report="">
        {REPORT_PROBLEM}
      </a>
    </Text>
  );
}

/**
 * fleetd's terms and privacy policy, under Sign in: what making an account agrees to, before WorkOS's page, with the
 * terms' age (18 or older) said here, where the account is made. Then Report a problem.
 */
function Legal() {
  const link = (id: "terms" | "privacy", words: string) => (
    <a className={s.link} href={LEGAL_PAGES.find((p) => p.id === id)?.url} target="_blank" rel="noreferrer">
      {words}
    </a>
  );
  return (
    <Text as="p" size="sm" tone="quiet" className={s.foot}>
      You must be 18 or older to use fleetd. By signing in, you accept fleetd's {link("terms", "terms of service")} and {link("privacy", "privacy policy")}.
    </Text>
  );
}

/** Each invitation in turn, Join or Not now; then the app, or no team when none was joined and there was none. */
function Invitations({ view, actions }: { view: GateView & { at: "invited" }; actions: GateActions }) {
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<WebFailure | null>(null);
  const invitation = view.invitations[index];
  if (invitation === undefined) return null;
  const next = () => {
    setRefused(null);
    if (index + 1 < view.invitations.length) setIndex(index + 1);
    else actions.later();
  };
  const join = () => {
    setBusy(true);
    void actions.join(invitation).then((failure) => {
      setBusy(false);
      if (failure === null) next();
      else setRefused(failure);
    });
  };
  return (
    <Stage id="web.invited" bot="idle" title={`Join ${invitation.name}`}>
      {view.removed === undefined ? null : <Text tone="quiet">{view.removed}</Text>}
      <Text strong>{`Invited by ${invitation.invitedBy}`}</Text>
      <Text tone="quiet">{invitationLine(invitation)}</Text>
      {refused === null ? null : (
        <span role="alert">
          <Text size="sm" tone="danger">
            {refused.fix === undefined ? refused.message : `${refused.message} ${refused.fix}`}
          </Text>
        </span>
      )}
      <div className={st.actions}>
        <Button variant="primary" size="md" disabled={busy} onClick={join}>
          {busy ? "Joining…" : "Join"}
        </Button>
        <Button size="md" variant="quiet" disabled={busy} onClick={next}>
          Not now
        </Button>
      </div>
    </Stage>
  );
}

/**
 * In no team (one who came by an invitation and said Not now, or was removed from theirs): a team of their own, a
 * teammate's invite, or deleting the account. A removal is the page's headline: it is why there is no workspace.
 */
function NoTeam({ email, removed, actions }: { email: string; removed: string | undefined; actions: GateActions }) {
  const [deleting, setDeleting] = useState(false);
  // Undefined while it is being made, and once made while the app opens on it (a second press would make another);
  // a refusal says why in place of the line.
  const [refused, setRefused] = useState<WebFailure | null | undefined>(null);
  // "You’re no longer in Lantern Workshop. Ask its owner …": what happened heads the page, whom to ask goes under it.
  const at = removed?.search(/\. Ask /u) ?? -1;
  const headline = (at < 0 ? removed : removed?.slice(0, at)) ?? "";
  const ask = at < 0 ? "" : removed?.slice(at + 2);
  const make = () => {
    setRefused(undefined);
    void actions.makeTeam().then((failure) => setRefused(failure ?? undefined));
  };
  return (
    <Stage id="web.no-team" bot="idle" title={removed === undefined ? "No workspace yet" : headline}>
      <Text strong>{removed === undefined ? `${email} isn't in a fleetd workspace` : `Signed in as ${email}`}</Text>
      <Text tone="quiet">
        {refused
          ? `${refused.message} ${refused.fix ?? ""}`.trim()
          : removed === undefined
            ? "Make one of your own, or ask a teammate to invite this email."
            : `${ask} Or make a workspace of your own.`}
      </Text>
      <div className={st.actions}>
        <Button variant="primary" size="md" disabled={refused === undefined} onClick={make}>
          Make a workspace
        </Button>
        <Button size="md" onClick={actions.signOut}>
          Sign out
        </Button>
        <Button size="md" variant="quiet" disabled={refused === undefined} onClick={() => setDeleting(true)}>
          Delete account…
        </Button>
      </div>
      <Suspense fallback={null}>
        <DeleteAccountDialog
          email={email}
          open={deleting}
          onClose={() => setDeleting(false)}
          preview={actions.accountPreview}
          remove={actions.deleteAccount}
          onDeleted={actions.deleted}
        />
      </Suspense>
    </Stage>
  );
}
