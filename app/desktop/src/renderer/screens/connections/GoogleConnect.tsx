// Connecting Google: the connect step, which says what bots get and who the connection runs through, then Google's own
// page in the browser (google_connect), followed on the row the hub signs in until it is signed in or says why not.
// Only the step's own button opens Google's page. A self-hosted workspace with no working key is asked for its own
// first, in a sealed field; the hub tries it before keeping it.
import { useEffect, useEffectEvent, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { McpServer } from "../../../shared/contracts";
import { CONNECT_STEP } from "../../../shared/contracts/connect";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer } from "../../src/data/react";
import { Button, Field, Input, SecretInput, Text } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { googleOutcome, KEYS_URL, signedInOf, type GoogleMark } from "./google";
import { Problem } from "./SignIn";
import { markOf } from "./signInModel";
import c from "./connections.module.css";

/** A page outside the app, in the middle of a sentence. */
function Out({ href, children }: { href: string; children: ReactNode }) {
  const go = (e: MouseEvent) => {
    e.preventDefault();
    void window.fleetd.openExternal(href);
  };
  return (
    <a href={href} className={c.out} onClick={go}>
      {children}
    </a>
  );
}

type Phase =
  | { readonly kind: "key" }
  | { readonly kind: "saving" }
  | { readonly kind: "ready" }
  | { readonly kind: "starting" }
  | { readonly kind: "waiting"; readonly url: string; readonly returnTo: string | null; readonly from: GoogleMark }
  | { readonly kind: "connected" };

/**
 * The steps in the sheet's place (its head says "Connect Google"). `rows`: the workspace's Google connections as the
 * hub has them now. `server`: the one to sign in again; none adds an account. `several`: whether another can be added
 * now; undefined on a hub from before it kept several, which is told neither.
 */
export function GoogleConnect(props: { rows: ReadonlyArray<McpServer>; server: string | undefined; several: boolean | undefined; needsKey: boolean; admin: boolean; onClose: () => void }) {
  const { rows, server, needsKey, admin, onClose } = props;
  const { hub } = useDataLayer();
  const call = useHubCall();
  const refetch = useRefetch();
  // Where this app reaches the hub: Google's sign-in sends the browser back there.
  const appUrl = useData((st) => (st.hub.phase === "unpaired" ? undefined : st.hub.hub));
  const me = useData((st) => st.me);
  const [phase, setPhase] = useState<Phase>(needsKey ? { kind: "key" } : { kind: "ready" });
  const [problem, setProblem] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [own, setOwn] = useState<string | null>(null);
  // Left before the hub answered: its page doesn't open after all.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const saveKey = () => {
    if (key.trim() === "" || phase.kind !== "key") return;
    setPhase({ kind: "saving" });
    setProblem(null);
    const back = (text: string) => {
      setPhase({ kind: "key" });
      setProblem(text);
    };
    window.fleetd.secret.googleKey(hub, { key, ...(own === null || own.trim() === "" ? {} : { authConfigId: own.trim() }) }).then(
      (out) => {
        if (!out.ok) return back(errorText(new CallError(out.error)));
        setKey("");
        refetch(["mcp_servers_get"]);
        setPhase({ kind: "ready" });
      },
      (e: unknown) => back(errorText(e)),
    );
  };
  const begin = () => {
    setPhase({ kind: "starting" });
    setProblem(null);
    const hubUrl = appUrl === undefined ? {} : { hubUrl: appUrl.includes("://") ? appUrl : `http://${appUrl}` };
    void window.fleetd
      .signInReturn(hub)
      .then((to) => call("google_connect", { ...hubUrl, ...(to === null ? {} : { returnTo: to }), ...(props.several === undefined ? {} : server !== undefined ? { server } : props.several ? { add: true } : {}) }).then((out) => ({ ...out, to })))
      .then(
      ({ url, to, server: on = server ?? "google" }) => {
        if (!here.current) return;
        setPhase({ kind: "waiting", url, returnTo: to, from: { server: on, mark: markOf(rows.find((s) => s.name === on)?.oauth), signedIn: signedInOf(rows) } });
        refetch(["mcp_servers_get"]);
        // Through the app's own address, so that only the browser opened here finishes it.
        void window.fleetd.signInOpen(to, url).then((o) => {
          if (!o.ok) setProblem(o.message);
        });
      },
      (e: unknown) => {
        // The key stopped working since it was saved: the row's read says so, and the key step is next.
        refetch(["mcp_servers_get"]);
        setPhase({ kind: "ready" });
        setProblem(errorText(e));
      },
    );
  };
  if (phase.kind === "ready" && needsKey && key === "" && problem !== null) setPhase({ kind: "key" });
  // The rows as the hub has them move the sign-in on, while rendering.
  if (phase.kind === "waiting") {
    const oauth = rows.find((s) => s.name === phase.from.server)?.oauth;
    const outcome = googleOutcome(rows, phase.from, me);
    if (outcome.kind === "connected") setPhase({ kind: "connected" });
    else if (outcome.kind === "failed") {
      setPhase({ kind: "ready" });
      setProblem(oauth?.status === "connected" && oauth.account !== undefined ? `${outcome.problem} ${oauth.account} is still connected.` : outcome.problem);
    } else if (outcome.mark !== phase.from.mark) setPhase({ ...phase, from: { ...phase.from, mark: outcome.mark } });
  }

  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (phase.kind === "connected") {
      window.fleetd.app.metrics?.(hub, "account_connected");
      close();
    }
  }, [phase.kind, hub]);

  const busy = phase.kind === "saving" || phase.kind === "starting" || phase.kind === "connected";
  if (phase.kind === "key" || phase.kind === "saving") {
    if (!admin)
      return (
        <Step on="key" text="An owner or admin of this workspace needs to add its Composio API key first.">
          <Button onClick={onClose}>Close</Button>
        </Step>
      );
    return (
      <form
        className={c.step}
        onSubmit={(e) => {
          e.preventDefault();
          saveKey();
        }}
      >
        <Step
          on="key"
          text={
            <>
              This workspace needs its own Composio API key. Get one in <Out href={KEYS_URL}>Composio's settings</Out>.
            </>
          }
          fields={
            <>
              <Field label="Composio API key" error={problem ?? undefined}>
                <SecretInput mono autoFocus aria-label="Composio API key" value={key} disabled={busy} onChange={(e) => setKey(e.target.value)} />
              </Field>
              {own === null ? (
                <Button variant="link" className={c.inlineAction} disabled={busy} onClick={() => setOwn("")}>
                  Use your own Google app
                </Button>
              ) : (
                <Field label="Composio auth config ID">
                  <Input mono autoFocus aria-label="Composio auth config ID" placeholder="ac_…" value={own} disabled={busy} onChange={(e) => setOwn(e.target.value)} />
                </Field>
              )}
            </>
          }
        >
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || key.trim() === ""}>
            {busy ? "Checking…" : "Save"}
          </Button>
        </Step>
      </form>
    );
  }
  if (phase.kind === "waiting")
    return (
      <Step on="waiting" text="Finish signing in to Google in your browser. Press Select all where Google lists what to allow." problem={problem}>
        <Button onClick={onClose}>Cancel</Button>
        <Button onClick={() => void window.fleetd.signInOpen(phase.returnTo, phase.url)}>Open Google again</Button>
      </Step>
    );
  return (
    <Step
      on="connect"
      text={CONNECT_STEP.text}
      more={
        <>
          This connection runs through <Out href={CONNECT_STEP.composioUrl}>Composio</Out>. Read their <Out href={CONNECT_STEP.termsUrl}>terms</Out>.
        </>
      }
      problem={problem}
    >
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={begin}>
        {busy ? "Opening…" : "Continue to Google"}
      </Button>
    </Step>
  );
}

/** One step in the sheet's place: its words, what it asks for, and its buttons at the foot. */
function Step(props: { on: string; text: ReactNode; more?: ReactNode; fields?: ReactNode; problem?: string | null; children: ReactNode }) {
  return (
    <>
      <div className={c.body}>
        <div className={c.words} data-google={props.on} role="status">
          <Text size="md">{props.text}</Text>
          {props.more === undefined ? null : <Text size="md">{props.more}</Text>}
        </div>
        {props.fields === undefined ? null : <div className={c.fields}>{props.fields}</div>}
        <Problem text={props.problem ?? null} />
      </div>
      <footer className={c.formFoot}>{props.children}</footer>
    </>
  );
}
