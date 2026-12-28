import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode, type SyntheticEvent } from "react";
import { CLOUD_TEAM_LINK, inDomain } from "../../../shared/accounts";
import { ASK_OWNER, notInWorkspace, overHere, type HubState } from "../../../shared/hub";
import { cleanLabel, LABEL_MAX, type HubColor, type PairTarget } from "../../../shared/hubs";
import { keyStoreLine } from "../../../shared/keyStoreLine";
import { LOCAL_HUB, protocolFit, type PairFailure, type PairOutcome, type SetupOutcome } from "../../../shared/pairing";
import { Button, Field, Input, Text } from "../../ui";
import { useHub, useHubs, useSeveralHubs } from "../../src/data/react";
import { ColorPick } from "../shell/ColorPick";
import { askedOn } from "../shell/workspaceAsk";
import { formatCodeAt, initialForm, KEY_CREATE, misplaced, mismatchFailure, missingField, needsOnboarding, reduce, type Reaching } from "./form";
import { useHubState, useKeyStore, useReaching, useSecondsUntil } from "./hooks";
import { InviteLink } from "./InviteLink";
import { Mark } from "./Mark";
import { CommandLine, Failure, Prose } from "./Prose";
import { TAGLINE } from "./setup";
import { useCloud } from "./cloud";
import { AfterBrowser, Again, BackToWays, useSignIn, Waiting, Ways } from "./SignIn";
import s from "./onboarding.module.css";

export interface OnboardingProps {
  /** Overrides `#/onboarding?hub=&code=` (a fleetd://pair link), which fills the form and never submits it. */
  readonly hub?: string | undefined;
  readonly code?: string | undefined;
  /** Open on the key path (`#/onboarding?key`). */
  readonly useKey?: boolean | undefined;
  /** Pair the hub on screen again (`#/onboarding?another`, from Settings): the form stays up while it is connected. */
  readonly another?: boolean | undefined;
  /**
   * Add a hub beside the ones paired (`#/onboarding?add`, from the workspaces' menu and Settings › Hubs & devices): the
   * first screen's two ways in while none of fleetd cloud's is here, else the form, under a name and colour the person
   * picks. Back and Escape return to where they were. A pairing link that comes while a hub is in use adds one too.
   */
  readonly add?: boolean | undefined;
}

const subscribeHash = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};

const useHashQuery = (): URLSearchParams => {
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash);
  return new URLSearchParams(hash.split("?")[1] ?? "");
};

/**
 * #/onboarding: connect to a hub, or see why the app can't use the one it has. What it shows follows the
 * connection: no key or a refused key → the connect form, or fleetd cloud's sign-in again for a workspace of its own;
 * on the way to the hub → connecting; a hub on another protocol → which side to update; connected → on to the board.
 * Pairing with another hub shows the form throughout, and the current hub stays connected until the new one gives a key.
 */
export function OnboardingScreen(props: OnboardingProps) {
  const state = useHubState();
  const reach = useReaching(state);
  const self = useHub();
  const cloud = useCloud();
  const query = useHashQuery();
  const hub = props.hub ?? query.get("hub") ?? undefined;
  const code = props.code ?? query.get("code") ?? undefined;
  const useKey = props.useKey ?? query.has("key");
  const another = props.another ?? query.has("another");
  const add = props.add ?? (query.has("add") || (code !== undefined && !needsOnboarding(state)));
  if (hub !== undefined && code !== undefined) {
    return (
      <InviteLink key={`${hub} ${code}`} hub={hub} code={code} onLeave={() => (window.location.hash = needsOnboarding(state) ? "#/onboarding" : "#/")}>
        <ConnectForm state={state} link={{ hub, code, useKey, another: another || add, add }} />
      </InviteLink>
    );
  }
  // A link to pair with a hub, or pairing with another one, shows the form whatever the connection is doing.
  if (code === undefined && !another && !add) {
    if (state.phase === "live") {
      const fit = protocolFit(state.protocol);
      return fit === "ok" ? <Connected hub={state.hub} /> : <Mismatch failure={mismatchFailure(fit, state.hub)} />;
    }
    if (reach !== null) return <Connecting reach={reach} />;
    if (notInWorkspace(state)) return <NotIn />;
    if (state.phase === "refused" && !overHere(state) && self.cloud === true && self.codePaired !== true) {
      if (!cloud.known) return null;
      if (cloud.state.available) return <SignInAgain name={self.label} />;
    }
  }
  // Remounts on a new phase or link, so a refused key or a fresh link starts a fresh form.
  return (
    <ConnectForm
      key={`${add ? "add" : another ? "another" : state.phase}:${hub ?? ""}:${code ?? ""}:${String(useKey)}`}
      state={state}
      link={{ hub, code, useKey, another: another || add, add }}
    />
  );
}

/** Out of adding a workspace: the page before this one, the chat or Settings; the home where there is none. */
const leave = (): void => {
  if (window.history.length > 1) window.history.back();
  else window.location.hash = "#/";
};

function Page({ id, title, back, children }: { id: string; title: string; back?: ReactNode; children: ReactNode }) {
  return (
    <div className={s.screen} data-screen={id}>
      <div className={s.column}>
        {back}
        <Text as="h1" size="xl" strong>
          {title}
        </Text>
        {children}
      </div>
    </div>
  );
}

/** Taken out of the app's one workspace: no code brings it back, so it says whom to ask, and the way to another. */
function NotIn() {
  const hub = useHub();
  return (
    <Page id="onboarding.not-in" title={`You’re no longer in ${hub.label}`}>
      <Text as="p" tone="quiet">
        {ASK_OWNER}
      </Text>
      <div className={s.actions}>
        <Button variant="primary" size="md" onClick={() => void window.fleetd.hub.forget(hub.id)}>
          Use another workspace
        </Button>
      </div>
    </Page>
  );
}

/** The app's one workspace is fleetd cloud's and takes this app's key no more: its person signs in again, as Settings has it. */
function SignInAgain({ name }: { name: string }) {
  const signIn = useSignIn();
  if (signIn.step.at === "waiting") return <Waiting onCancel={signIn.cancel} />;
  if (signIn.step.at !== "start") return <AfterBrowser signIn={signIn} />;
  return <Again name={name} note={signIn.step.note} onSignIn={signIn.start} onOwn={() => (window.location.hash = "#/onboarding?add")} />;
}

/** First run: what fleetd is, where you are in setting it up, and the two ways in (set it up here, or pair). */
function Welcome({ id, back, children }: { id: string; back?: ReactNode; children: ReactNode }) {
  return (
    <div className={s.screen} data-screen={id}>
      <div className={s.column}>
        {back}
        <div className={s.welcome}>
          <Mark />
          <Text as="h1" size="xl" strong>
            Welcome to fleetd
          </Text>
          <Text as="p" tone="quiet">
            {TAGLINE}
          </Text>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * "Set up fleetd on this Mac" opens `fleetd init` in the system terminal: the wizard asks for logins and installs a
 * background service, so it runs where the person can answer it. When it has paired this app's code, the form picks
 * that up the next time the window is focused. Where no terminal opens, the command is there to copy.
 */
function SetupHere() {
  const mac = window.fleetd.platform === "darwin";
  const [outcome, setOutcome] = useState<SetupOutcome | "opening" | null>(null);
  const open = () => {
    setOutcome("opening");
    void window.fleetd.pair.setup().then(setOutcome);
  };
  return (
    <section className={s.section} aria-label="Set up fleetd here">
      <Text as="p" tone="quiet">
        New to fleetd? Setup runs in a terminal and asks a few questions, then this window connects by itself.
      </Text>
      <div className={s.actions}>
        <Button variant="primary" size="md" disabled={outcome === "opening"} onClick={open}>
          {outcome === "opening" ? "Opening a terminal…" : `Set up fleetd on ${mac ? "this Mac" : "this computer"}`}
        </Button>
      </div>
      {outcome === null || outcome === "opening" ? null : outcome.ok ? (
        <Prose text={`Opened ${outcome.terminal} with \`fleetd init\`. Finish setup there; this window connects when it's done.`} tone="quiet" />
      ) : (
        <div className={s.hint} role="status">
          <Text tone="quiet">{outcome.message}</Text>
          <CommandLine command={outcome.command} />
        </div>
      )}
    </section>
  );
}

/** A request main refused before it reached the hub: nothing was sent, so trying again is safe. */
const UNSENT: PairFailure = { code: "", message: "This app couldn't send that request.", fix: "Check the address and code, then connect again." };

const isPaste = (e: { nativeEvent: Event }): boolean => /^insertFrom/u.test((e.nativeEvent as InputEvent).inputType);

function ConnectForm({ state, link }: { state: HubState; link: OnboardingProps }) {
  const [form, dispatch] = useReducer(reduce, undefined, () => initialForm(state, link));
  const self = useHub();
  const several = useSeveralHubs();
  const adding = link.add === true;
  // fleetd cloud, where this build has it: the first screen offers Sign in, and Use your own hub opens this form.
  const cloud = useCloud();
  const cloudHere = askedOn(useHubs(), self.id) !== null;
  const signIn = useSignIn();
  const [way, setWay] = useState<"own" | "ways" | null>(null);
  // A new hub's name and colour, when adding one.
  const [name, setName] = useState("");
  const [color, setColor] = useState<HubColor | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const target = (): PairTarget | null => {
    if (!adding) return { hub: self.id };
    const label = cleanLabel(name);
    return label === null ? null : { label, ...(color === null ? {} : { color }) };
  };
  const hubField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const keyField = useRef<HTMLInputElement>(null);
  // Formatting a code mid-edit would send the caret to the end; it goes back after the same characters.
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    codeField.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  // Adding a workspace is a step aside: Back and Escape go one step back, in the end to the chat or page they came from.
  const waiting = signIn.step.at === "waiting";
  const offersWays = adding && link.code === undefined && cloud.state.available && !cloudHere;
  const back = offersWays && way === "own" ? () => setWay("ways") : leave;
  const cancelSignIn = signIn.cancel;
  const escape = !adding || (signIn.step.at !== "start" && !waiting) ? undefined : waiting ? cancelSignIn : back;
  const onEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || escape === undefined) return;
    e.preventDefault();
    escape();
  });
  useEffect(() => {
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, []);

  const done = useCallback(() => {
    // Drop a link's code from the route, so the screen follows the connection from here; a hub added goes to the list.
    window.location.hash = adding ? "#/settings/hubs" : "#/onboarding";
  }, [adding]);

  const pair = useCallback(async (request: () => Promise<PairOutcome>) => {
    dispatch({ type: "submitting" });
    // A request main refuses throws rather than answering: it ends as a plain failure, never as a button left busy.
    const outcome = await request().catch((): PairOutcome => ({ ok: false, failure: UNSENT }));
    if (outcome.ok) {
      dispatch({ type: "paired", hubName: outcome.hubName });
      done();
    } else {
      dispatch({ type: "failed", failure: outcome.failure });
      codeField.current?.focus();
    }
    return outcome.ok;
  }, [done]);

  // Asked again each time the window comes back to the front: on first run that is usually from the terminal
  // where `fleetd init` just finished, and the code it left pairs with no typing.
  useEffect(() => {
    let current = true;
    const look = () =>
      void window.fleetd.pair.start().then((start) => {
        if (current) dispatch({ type: "started", start });
      });
    look();
    window.addEventListener("focus", look);
    return () => {
      current = false;
      window.removeEventListener("focus", look);
    };
  }, []);

  // app-pair.json: main reads the code and pairs; this page only asked.
  useEffect(() => {
    if (form.autoPending) void pair(() => window.fleetd.pair.auto());
  }, [form.autoPending, pair]);

  /** An edit of the address or the code; what belongs in the other field goes there, and a whole link opens. */
  const typed = (field: "hub" | "code", value: string, pasted: boolean): boolean => {
    const found = misplaced(field, value);
    if (found === null) return false;
    if ("link" in found) window.location.hash = `#/onboarding?hub=${encodeURIComponent(found.link.hub)}&code=${found.link.code}`;
    else {
      dispatch({ type: "moved", to: found.to, value: found.value });
      // Pasted whole, the field it was meant for is still to fill; typed, the typing goes on where it went.
      const next = pasted ? field : found.to;
      requestAnimationFrame(() => (next === "hub" ? hubField : codeField).current?.focus());
    }
    return true;
  };

  const fail = (failure: PairFailure, field: HTMLInputElement | null) => {
    dispatch({ type: "failed", failure });
    field?.focus();
  };

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (form.busy) return;
    const into = target();
    if (into === null) {
      return fail({ code: "", message: `Name the workspace, in up to ${String(LABEL_MAX)} characters.`, fix: "Any name you like: Personal, Acme, Side project." }, nameField.current);
    }
    const missing = missingField(form);
    if (missing !== null) {
      return fail(missing.failure, missing.field === "hub" ? hubField.current : missing.field === "key" ? keyField.current : codeField.current);
    }
    if (!form.useKey) {
      const request = { hub: form.hub, code: form.code, target: into };
      const fromLink = form.linkCode !== null && form.linkCode === form.code;
      const before = fromLink ? await window.fleetd.app.linkHandler(null) : null;
      const ok = await pair(() => window.fleetd.pair.redeem(request));
      // The link may have been meant for another install that holds fleetd://; main claims it back when it should.
      if (!ok && before !== null) dispatch({ type: "linkChecked", before, after: await window.fleetd.app.linkHandler("pair-failed") });
      return;
    }
    const key = form.key.trim();
    dispatch({ type: "submitting" });
    const outcome = await window.fleetd.hub.connect(form.hub.trim(), key, into).catch(() => ({ ok: false as const, message: UNSENT.message }));
    if (outcome.ok) {
      dispatch({ type: "paired", hubName: form.hub.trim() });
      done();
    } else {
      fail({ code: "", message: outcome.message, fix: `Check the address, or create a key on the workspace with \`${KEY_CREATE}\`.` }, keyField.current);
    }
  };

  const welcome = form.firstRun && link.code === undefined && link.another !== true;
  // A link to a team of fleetd cloud: its address reads as fleetd's own, so the form says whose it may be.
  const cloudTeam = link.code !== undefined && link.hub !== undefined && inDomain(link.hub, cloud.state.domain);
  const connect = (
    <>
      {cloudTeam ? <Prose text={CLOUD_TEAM_LINK} /> : null}
      {form.notice === null ? null : <Prose text={form.notice} />}
      {form.status === null ? null : <Prose text={form.status} tone="quiet" />}
      <form className={s.fields} onSubmit={(e) => void submit(e)} noValidate>
        {adding ? (
          <>
            <Field label="Name" description="Shown above its bots in the sidebar.">
              <Input ref={nameField} value={name} maxLength={LABEL_MAX} onChange={(e) => setName(e.target.value)} placeholder="Personal, Acme, Side project…" autoComplete="off" />
            </Field>
            <ColorPick value={color} onChange={setColor} />
          </>
        ) : null}
        <Field label="Workspace address or invite link">
          <Input
            ref={hubField}
            mono
            value={form.hub}
            onChange={(e) => {
              if (!typed("hub", e.target.value, isPaste(e))) dispatch({ type: "edit", field: "hub", value: e.target.value });
            }}
            placeholder={form.setupHere ? "http://your-workspace:4790" : LOCAL_HUB}
            autoComplete="off"
          />
        </Field>
        {form.useKey ? (
          <Field label="Key">
            <Input
              ref={keyField}
              mono
              type="password"
              value={form.key}
              onChange={(e) => dispatch({ type: "edit", field: "key", value: e.target.value })}
              placeholder="fld_…"
              autoComplete="off"
              autoFocus
            />
          </Field>
        ) : (
          <Field label="Pairing code">
            <Input
              ref={codeField}
              mono
              value={form.code}
              onChange={(e) => {
                if (typed("code", e.target.value, isPaste(e))) return;
                const next = formatCodeAt(e.target.value, e.target.selectionStart ?? e.target.value.length);
                caret.current = next.caret;
                dispatch({ type: "edit", field: "code", value: next.value });
              }}
              placeholder="ABCD-2345"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              autoFocus
            />
          </Field>
        )}
        <div className={s.actions}>
          <Button type="submit" variant={form.setupHere ? "secondary" : "primary"} size="md" disabled={form.busy}>
            {form.busy ? "Connecting…" : form.useKey ? "Connect with key" : "Connect"}
          </Button>
        </div>
      </form>
      {form.error === null ? null : <Failure failure={form.error} />}
      {form.linkNote === null ? null : <Prose text={form.linkNote} />}
      <div className={s.hint}>
        <Text tone="quiet">{form.useKey ? "On the workspace, create a key for this device:" : "No code yet? On the workspace, run this and type the code it prints:"}</Text>
        <CommandLine command={form.useKey ? KEY_CREATE : "fleetd pair"} />
      </div>
      <div className={s.toggle}>
        <Button variant="quiet" aria-expanded={form.useKey} onClick={() => dispatch({ type: "toggleKey" })}>
          {form.useKey ? "Use a pairing code instead" : "Use a key instead"}
        </Button>
      </div>
      <KeyStoreLine />
    </>
  );
  const id = form.useKey ? "onboarding.key" : "onboarding";
  if (adding) {
    if (!cloud.known) return null;
    if (offersWays) {
      if (signIn.step.at === "waiting") return <Waiting onCancel={signIn.cancel} />;
      if (signIn.step.at !== "start") return <AfterBrowser signIn={signIn} />;
      if (way !== "own") return <Ways note={signIn.step.note} onSignIn={signIn.start} onOwn={() => setWay("own")} onBack={leave} />;
    }
    return (
      <Page id={id} title="Add a workspace" back={<BackToWays onBack={back} />}>
        <Prose text="Pair this app with one more workspace. The workspaces you have stay connected, each under its own name." tone="quiet" />
        {connect}
      </Page>
    );
  }
  if (link.another === true) {
    const current = state.phase === "unpaired" ? null : state.hub;
    return (
      <Page id={id} title={several ? `Pair ${self.label} again` : "Pair with another workspace"}>
        {current === null ? null : (
          <Prose text={`This app stays on \`${current}\` until the new workspace pairs.`} tone="quiet" />
        )}
        {connect}
        <div>
          <Button
            variant="secondary"
            onClick={() => {
              window.location.hash = "#/settings/hubs";
            }}
          >
            {current === null ? "Back to settings" : "Keep this workspace"}
          </Button>
        </div>
      </Page>
    );
  }
  if (!welcome) {
    return (
      <Page id={id} title="Connect to your fleetd workspace">
        {connect}
      </Page>
    );
  }
  if (!cloud.known) return null;
  if (cloud.state.available) {
    if (signIn.step.at === "waiting") return <Waiting onCancel={signIn.cancel} />;
    if (signIn.step.at !== "start") return <AfterBrowser signIn={signIn} />;
    // A hub found on this computer, or a code `fleetd init` left, opens on its form; Back still shows both ways.
    const foundHere = form.status !== null || form.autoPending || form.busy || form.error !== null;
    if (way === "ways" || (way === null && !foundHere)) return <Ways note={signIn.step.note} onSignIn={signIn.start} onOwn={() => setWay("own")} />;
  }
  return (
    <Welcome id={id} back={cloud.state.available ? <BackToWays onBack={() => setWay("ways")} /> : null}>
      {form.setupHere ? <SetupHere /> : null}
      <section className={s.section} aria-labelledby="connect-here">
        <Text as="h2" id="connect-here" size="md" strong>
          {form.setupHere ? "Or connect to a workspace on another computer" : "Pair with your workspace"}
        </Text>
        {connect}
      </section>
    </Welcome>
  );
}

/** Where the key is kept, as it really is: encrypted by the OS, or a private file and how to change that. */
function KeyStoreLine() {
  const store = useKeyStore();
  return store === null ? null : <Prose text={keyStoreLine(store)} tone="quiet" size="xs" />;
}

function Connecting({ reach }: { reach: Reaching }) {
  const seconds = useSecondsUntil(reach.retryAt);
  return (
    <Page id="onboarding.connecting" title={reach.reason === null ? "Connecting to your workspace" : "Can't reach your workspace"}>
      <Text tone="quiet" mono size="sm">
        {reach.hub}
      </Text>
      {reach.reason === null ? null : (
        <Failure
          failure={{
            code: "",
            message: reach.reason,
            fix: reach.fix ?? "Check the workspace is running (`fleetd doctor` on the workspace) and that this computer can reach it.",
          }}
        />
      )}
      <Text tone="quiet" tabular>
        {reach.reason === null ? "Connecting…" : seconds === null || seconds === 0 ? "Trying again now…" : `Trying again in ${seconds} s.`}
      </Text>
      <ForgetHub />
    </Page>
  );
}

function Mismatch({ failure }: { failure: PairFailure }) {
  return (
    <Page id="onboarding.mismatch" title={failure.code === "hub_too_old" ? "Your workspace needs an update" : "This app needs an update"}>
      <Failure failure={failure} />
      <ForgetHub />
    </Page>
  );
}

function Connected({ hub }: { hub: string }) {
  useEffect(() => {
    window.location.hash = "#/";
  }, []);
  return (
    <Page id="onboarding.connected" title="Connected to your workspace">
      <Text tone="quiet" mono size="sm">
        {hub}
      </Text>
    </Page>
  );
}

/** Drops the saved key; the connect form follows from the state change. */
function ForgetHub() {
  const { id } = useHub();
  return (
    <div>
      <Button variant="secondary" onClick={() => void window.fleetd.hub.forget(id)}>
        Connect to another workspace
      </Button>
    </div>
  );
}
