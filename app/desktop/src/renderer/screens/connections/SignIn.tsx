// Signing in to an MCP server that offers OAuth (a named service's Connect, a custom MCP's Sign in): mcp_oauth_start
// answers with the service's own page, which opens in the browser; the dialog follows the server's sign-in as the
// hub has it until it is done, then the server is tested. On a self-hosted workspace the browser ends at this app's
// own address (main/signInReturn.ts), which finishes the sign-in with this device's key. A service that lets no app
// register itself asks for the person's own OAuth app (its client secret sealed in main to the hub's key); when the
// address that app must allow has changed, it asks only for that, with the client ID it knows filled in. A named
// service goes straight to its page: there is nothing to read or type first.
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import type { McpOauthKnownClient, McpOauthStartOutput, McpScope, McpServer } from "../../../shared/contracts";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, Dialog, Field, InlineCode, Input, SecretInput, Text } from "../../ui";
import { CommandLine } from "../onboarding/Prose";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import type { Named } from "../settings/namedServers";
import { HttpsFix, needsHttps } from "./SignInAddress";
import { hostOf, markOf, signInOutcome, type SignInMark } from "./signInModel";
import c from "./connections.module.css";

const open = (returnTo: string | null, url: string): void => void window.fleetd.signInOpen(returnTo, url);

type Phase =
  | { readonly kind: "ready" }
  | { readonly kind: "starting" }
  /**
   * The service lets no app register itself: the person's own OAuth app, allowing `redirectUri`. With `known`, the
   * workspace has that app already and only the address it must allow changed.
   */
  | { readonly kind: "client"; readonly redirectUri: string; readonly issuer: string; readonly boxPubKey: string; readonly known?: McpOauthKnownClient }
  /** Its sign-in page is open in the browser. */
  | { readonly kind: "waiting"; readonly authorizeUrl: string; readonly returnTo: string | null; readonly mark: SignInMark }
  /** The hub has the tokens: the server is tested next. */
  | { readonly kind: "connected" };

/**
 * A sign-in to a saved server, from the button to its end: mcp_oauth_start (or the person's own app, sealed in main),
 * the service's page opened in the browser, then the server's sign-in followed until the hub has the tokens.
 */
function useSignIn(scope: McpScope, name: string, onSignedIn: () => void, onKnown: (clientId: string) => void) {
  const { hub } = useDataLayer();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const live = useLive();
  // Where this app reaches the hub: the service sends the browser back there.
  const appUrl = useData((st) => (st.hub.phase === "unpaired" ? undefined : st.hub.hub));
  const read = useToolQuery("mcp_servers_get", scope.kind === "project" ? { project: { machineId: scope.machineId, projectId: scope.projectId } } : {}, { enabled: live });
  // A bot's server that signs in is the team's from its sign-in on (D592): followed there.
  const oauth = [...(read.data?.project ?? []), ...(read.data?.global ?? [])].find((x) => x.name === name && x.oauth !== undefined)?.oauth;
  const [phase, setPhase] = useState<Phase>({ kind: "ready" });
  const [problem, setProblem] = useState<string | null>(null);
  // The service takes only an https sign-in address and the workspace has none: one line and the fix, not its words.
  const [https, setHttps] = useState(false);
  const hubUrl = appUrl === undefined ? {} : { hubUrl: appUrl.includes("://") ? appUrl : `http://${appUrl}` };
  // Where the browser ends once the service sends it back: this app's own address, so only this device finishes it.
  const returnTo = () => window.fleetd.signInReturn(hub).then((to) => (to === null ? {} : { returnTo: to }));
  const opened = (out: McpOauthStartOutput, to: string | null) => {
    if (out.authorizeUrl !== undefined) {
      const url = out.authorizeUrl;
      setPhase({ kind: "waiting", authorizeUrl: url, returnTo: to, mark: markOf(oauth) });
      refetch(["mcp_servers_get"]);
      // Through the app's own address, so that only the browser opened here finishes it.
      void window.fleetd.signInOpen(to, url).then((o) => {
        if (!o.ok) setProblem(o.message);
      });
    } else if (out.needsClient !== undefined) {
      const { issuer, boxPubKey, known } = out.needsClient;
      setPhase({ kind: "client", redirectUri: out.redirectUri, issuer, boxPubKey, ...(known === undefined ? {} : { known }) });
      // The ID is filled in for them; the secret never is, as the workspace keeps the one it has.
      if (known !== undefined) onKnown(known.clientId);
    }
  };
  const failed = (e: unknown, back: Phase) => {
    setPhase(back);
    setHttps(needsHttps(e));
    setProblem(needsHttps(e) ? null : errorText(e));
  };
  const begin = () => {
    setPhase({ kind: "starting" });
    setProblem(null);
    setHttps(false);
    returnTo()
      .then((to) => hubCall("mcp_oauth_start", { scope, name, ...hubUrl, ...to }).then((out) => opened(out, to.returnTo ?? null)))
      .catch((e: unknown) => failed(e, { kind: "ready" }));
  };
  const withClient = (clientId: string, clientSecret: string) => {
    if (phase.kind !== "client") return;
    const back = phase;
    setPhase({ kind: "starting" });
    setProblem(null);
    void returnTo()
      .then((to) =>
        window.fleetd.secret
          .mcpOauthClient(hub, { scope, name, ...hubUrl, ...to, boxPubKey: back.boxPubKey, clientId, clientSecret })
          .then((out) => (out.ok ? opened(out.output as McpOauthStartOutput, to.returnTo ?? null) : failed(new CallError(out.error), back))),
      )
      .catch((e: unknown) => failed(e, back));
  };
  // The server's sign-in as the hub has it moves this one on, while rendering.
  if (phase.kind === "waiting") {
    const outcome = signInOutcome(oauth, phase.mark);
    if (outcome.kind === "connected") setPhase({ kind: "connected" });
    else if (outcome.kind === "failed") {
      setPhase({ kind: "ready" });
      setProblem(outcome.problem);
    } else if (outcome.mark !== phase.mark) setPhase({ ...phase, mark: outcome.mark });
  }
  const signedIn = useEffectEvent(onSignedIn);
  useEffect(() => {
    if (phase.kind === "connected") signedIn();
  }, [phase.kind]);
  return { phase, problem, https, oauth, begin, withClient };
}

type SignIn = ReturnType<typeof useSignIn>;

/** What the sign-in shows: why it signs in again, the person's own app's fields, or that the browser is open. */
function Body({ signIn, url, label, why, client, setClient }: { signIn: SignIn; url: string; label: string; why?: string | undefined; client: { id: string; secret: string }; setClient: (c: { id: string; secret: string }) => void }) {
  const { phase } = signIn;
  if (phase.kind === "connected") {
    return (
      <div role="status">
        <Text size="sm">Signed in. Testing it…</Text>
      </div>
    );
  }
  if (phase.kind === "waiting") {
    return (
      <div className={c.stack} data-signin="waiting">
        <div role="status">
          <Text size="sm">Finish signing in on <InlineCode>{hostOf(signIn.oauth?.issuer ?? url)}</InlineCode> in your browser. This moves on by itself.</Text>
        </div>
        <div>
          <Button size="sm" variant="ghost" onClick={() => open(phase.returnTo, phase.authorizeUrl)}>
            Open the sign-in page again
          </Button>
        </div>
        <Problem text={signIn.problem} />
      </div>
    );
  }
  if (phase.kind === "client") {
    const host = hostOf(phase.issuer);
    const { known } = phase;
    // The secret the workspace holds goes with the ID it knows: another ID is another app, with its own.
    const kept = known?.secretKept === true && client.id.trim() === known.clientId;
    return (
      <div className={c.stack} data-signin={known === undefined ? "client" : "client-address"}>
        {known === undefined ? (
          <Text size="sm"><InlineCode>{host}</InlineCode> doesn't let apps sign up by themselves. Make an OAuth app there that allows this redirect URL, then enter its client ID and secret.</Text>
        ) : (
          <Text size="sm">fleetd's return address changed. Put this one in your app at <InlineCode>{host}</InlineCode> in place of the old one, then continue.</Text>
        )}
        <section className={c.stack} aria-label="Redirect URL">
          <CommandLine command={phase.redirectUri} />
        </section>
        <Field label="Client ID">
          <Input mono aria-label="Client ID" value={client.id} autoComplete="off" spellCheck={false} onChange={(e) => setClient({ ...client, id: e.target.value })} />
        </Field>
        <Field label={kept ? "Client secret" : "Client secret (optional)"} description={kept ? <>fleetd keeps the one it has. Enter one only if <InlineCode>{host}</InlineCode> gave you a new one.</> : undefined}>
          <SecretInput mono aria-label="Client secret" value={client.secret} onChange={(e) => setClient({ ...client, secret: e.target.value })} />
        </Field>
        <Problem text={signIn.problem} />
      </div>
    );
  }
  return (
    <div className={c.stack}>
      {why === undefined ? null : (
        <Text size="sm" tone="danger">
          {words(why)}
        </Text>
      )}
      <Text size="sm">Your browser opens <InlineCode>{hostOf(url)}</InlineCode>'s own sign-in page. You come back here once it's done.</Text>
      {signIn.https ? <HttpsFix label={label} onFixed={signIn.begin} /> : null}
      <Problem text={signIn.problem} />
    </div>
  );
}

function Footer({ signIn, client, onCancel }: { signIn: SignIn; client: { id: string; secret: string }; onCancel: () => void }) {
  const { phase } = signIn;
  const busy = phase.kind === "starting" || phase.kind === "connected";
  return (
    <>
      <Button onClick={onCancel} disabled={busy}>
        {phase.kind === "waiting" ? "Stop waiting" : "Not now"}
      </Button>
      {phase.kind === "waiting" ? null : phase.kind === "connected" ? (
        <Button variant="primary" disabled>
          Testing…
        </Button>
      ) : phase.kind === "client" ? (
        <Button variant="primary" disabled={client.id.trim() === ""} onClick={() => signIn.withClient(client.id, client.secret)}>
          {phase.known === undefined ? "Sign in" : "Continue"}
        </Button>
      ) : (
        <Button variant="primary" disabled={busy} onClick={signIn.begin}>
          {busy ? "Opening…" : "Sign in"}
        </Button>
      )}
    </>
  );
}

/** Signs in to `server`, then calls `onSignedIn` (which tests it). A named service opens its page at once. */
export function SignInDialog(props: { server: McpServer; open?: boolean; named?: Named | undefined; label?: string | undefined; onClose: (waiting: boolean) => void; onSignedIn: () => void }) {
  const { server } = props;
  const [client, setClient] = useState({ id: "", secret: "" });
  const signIn = useSignIn(
    server.scope,
    server.name,
    () => {
      props.onSignedIn();
      props.onClose(false);
    },
    (id) => setClient({ id, secret: "" }),
  );
  const url = server.transport.type === "stdio" ? "" : server.transport.url;
  const again = server.oauth?.signedInAt !== undefined;
  // Once, as a dev build's effects run twice.
  const began = useRef(false);
  const { begin } = signIn;
  const auto = props.named !== undefined;
  useEffect(() => {
    if (!auto || began.current) return;
    began.current = true;
    begin();
  }, [auto, begin]);
  if (props.open === false) return null;
  const close = () => props.onClose(signIn.phase.kind === "waiting");
  // One of several accounts of a service by its own name (notion-work), else the service's.
  const label = props.label ?? props.named?.label ?? server.name;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && signIn.phase.kind !== "starting" && close()}
      title={again && props.named === undefined ? `Sign in to ${label} again` : `Sign in to ${label}`}
      footer={<Footer signIn={signIn} client={client} onCancel={close} />}
    >
      <Body signIn={signIn} url={url} label={label} why={server.oauth?.problem} client={client} setClient={setClient} />
    </Dialog>
  );
}

/** The hub's words, its `code` spans (a host, a command) as code. */
export const words = (text: string): ReactNode[] => {
  const parts = text.split("`");
  return parts.map((part, i) => (i % 2 === 1 && i < parts.length - 1 ? <InlineCode key={i}>{part}</InlineCode> : part));
};

export function Problem({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <span role="alert">
      <Text size="sm" tone="danger">
        {words(text)}
      </Text>
    </span>
  );
}
