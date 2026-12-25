// The guided setup of the workspace's own app on GitCafe or Origin, on the host's page in Settings › Connections: make the
// app's key, make the app on the host, save its ids and key (sealed in the main process), install it, test it. Every
// address, field name and value on the host's side comes from the hub (host_app_guide). What is saved stays saved: a
// guide left half-way opens again at the step that is left.
import { Check, ExternalLink } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { HostApp, HostAppGuideInput, HostAppHost } from "../../../shared/contracts";
import { installationIn, installPage, installReturn, wayBack } from "../../../shared/hostInstall";
import { CallError } from "../../src/data/queries";
import { useDataLayer, useHub, useNoOwnMachine, useToolQuery } from "../../src/data/react";
import { Button, Field, Input, Text, Textarea } from "../../ui";
import { Failed, useSignIns } from "../connections/SignInAddress";
import { appName } from "../github/AdminGithub";
import { useHubState } from "../onboarding/hooks";
import { Problem } from "../settings/claudeParts";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { GroupNote, Notice } from "../settings/parts";
import { Part, Values } from "../setup/Guide";
import { hostName, idFields, inFormWords, needsReturn, pasteValues, withNext, type IdField } from "./model";
import { TestLine } from "./TestLine";
import { HOST_READS } from "./useHostApps";
import g from "../github/github.module.css";
import s from "../settings/settings.module.css";
import u from "../setup/setup.module.css";

/** The hub asks the host, which has 30 s to answer each time. */
export const HOST_CALL_MS = 60_000;
/** An organization's name, as host_app_guide takes it. */
const ORG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;

const STEP_KEY = "Make a key for the app";
const stepApp = (name: string): string => `Make the app on ${name}`;
const STEP_SAVE = "Save its ids and key";

const external = (url: string): void => void window.fleetd.openExternal(url);

export function HostGuide({ host, app }: { host: HostAppHost; app: HostApp | undefined }) {
  const name = hostName(host);
  const { label } = useHub();
  const state = useHubState();
  const address = state.phase === "unpaired" ? "" : state.hub;
  const signIns = useSignIns();
  const [org, setOrg] = useState("");
  // The ids and key again, over ones already saved.
  const [again, setAgain] = useState(false);
  const back = signIns.state === undefined ? undefined : installReturn(signIns.state, address);
  const redirect = app?.redirect ?? back;
  const orgText = org.trim();
  const orgGood = ORG.test(orgText);
  const input: HostAppGuideInput = {
    host,
    name: appName(label, address),
    ...(host === "gitcafe" && orgGood ? { organization: orgText } : {}),
    ...(redirect === undefined ? {} : { redirect }),
  };
  // The address the host comes back to is among the values to paste: asked once it is known.
  const guide = useToolQuery("host_app_guide", input, { enabled: signIns.state !== undefined, keepPrevious: true });
  if (guide.data === undefined) return guide.error === null ? <GroupNote>Loading…</GroupNote> : <Problem text={errorText(guide.error)} />;
  const { page, values, keyCommands } = guide.data;
  // Saved without a way back where the install link needs one: its ids and key again, with it.
  const stuck = app?.state === "setup" && app.redirect === undefined && needsReturn(host);
  const saved = app !== undefined && !again && !stuck;
  return (
    <div className={u.guide} data-host-guide={host}>
      {saved ? (
        <>
          <Part n={1} title={STEP_KEY}>
            <Done>Made.</Done>
          </Part>
          <Part n={2} title={stepApp(name)}>
            <Done>{`Made: app ${app.appId}.`}</Done>
          </Part>
          <Part n={3} title={STEP_SAVE}>
            <Saved app={app} onAgain={() => setAgain(true)} />
          </Part>
        </>
      ) : (
        <>
          <Part n={1} title={STEP_KEY}>
            <Text as="p" size="sm" tone="quiet">
              Run these on your own computer. The first writes the private key to a file, the second prints its public half.
            </Text>
            <Values
              values={keyCommands.map((value, i) => ({ label: i === 0 ? "Write the key file" : "Print the public key", value, copied: "Command copied" }))}
            />
          </Part>
          <Part n={2} title={stepApp(name)}>
            {host === "gitcafe" ? (
              <div className={g.fields}>
                <Field label="Organization" error={orgText !== "" && !orgGood ? "The organization's name, as in its address." : null}>
                  <Input mono value={org} autoComplete="off" spellCheck={false} placeholder="acme" onChange={(e) => setOrg(e.target.value)} />
                </Field>
              </div>
            ) : null}
            <Text as="p" size="sm" tone="quiet">
              {`Fill in ${name}'s form with these, and register the public key from step 1 on the app.`}
            </Text>
            <div className={u.links}>
              <Button icon={<ExternalLink size={14} />} onClick={() => external(page)}>
                {`Open ${name}`}
              </Button>
            </div>
            <Values values={pasteValues(values)} />
            {redirect === undefined ? <NoWayBack name={name} signIns={signIns} address={address} /> : null}
          </Part>
          <Part n={3} title={STEP_SAVE}>
            <KeyForm
              key={guide.data.needs.join()}
              host={host}
              fields={idFields(guide.data)}
              redirect={redirect}
              blocked={redirect === undefined && needsReturn(host)}
              app={app}
              onSaved={() => setAgain(false)}
              onCancel={again && !stuck ? () => setAgain(false) : undefined}
            />
          </Part>
        </>
      )}
      <Part n={4} title={`Install it on ${name}`}>
        <Install host={host} app={saved ? app : undefined} back={redirect} />
      </Part>
      <Part n={5} title="Test">
        <Test host={host} app={saved ? app : undefined} />
      </Part>
    </div>
  );
}

function Done({ children }: { children: ReactNode }) {
  return (
    <Text size="sm" className={g.tested}>
      <Check size={14} aria-hidden />
      <span>{children}</span>
    </Text>
  );
}

/** The app as it is kept, in place of the steps that made it. */
function Saved({ app, onAgain }: { app: HostApp; onAgain: () => void }) {
  return (
    <>
      <Done>{app.keyId === undefined ? "Saved, and the key is sealed." : `Saved, and the key ${app.keyId} is sealed.`}</Done>
      {app.state === "setup" ? (
        <div>
          <Button variant="link" onClick={onAgain}>
            Use another app or key
          </Button>
        </div>
      ) : (
        <Text as="p" size="sm" tone="quiet">
          To use another app or key, disconnect first.
        </Text>
      )}
    </>
  );
}

/** The host returns only to an https address: without one, the way to get it, before the app is registered without it. */
function NoWayBack({ name, signIns, address }: { name: string; signIns: ReturnType<typeof useSignIns>; address: string }) {
  if (signIns.state === undefined) return null;
  if (wayBack(signIns.state, address) === "https") {
    return (
      <>
        <Notice
          tone="warning"
          action={
            <Button size="sm" disabled={signIns.busy !== null} onClick={() => void signIns.addHttps()}>
              {signIns.busy === "https" ? "Giving it one…" : "Give the workspace an https address"}
            </Button>
          }
        >
          {`${name} can't send you back here with the installation's id: it needs an https address, and ${address} isn't one. Give the workspace one before you make the app.`}
        </Notice>
        <Failed text={signIns.problem} />
      </>
    );
  }
  return (
    <>
      <Notice
        tone="warning"
        action={
          <Button size="sm" disabled={signIns.busy !== null} onClick={() => signIns.setReturnPage(true)}>
            Turn it on
          </Button>
        }
      >
        {`${name} can't send you back here with the installation's id: the sign-in return page is off. Turn it on before you make the app.`}
      </Notice>
      <Problem text={signIns.problem} />
    </>
  );
}

/** The app's ids, typed back from the host, and its private key: pasted as it is, shown as dots, sealed by main. */
function KeyForm(props: { host: HostAppHost; fields: readonly IdField[]; redirect: string | undefined; blocked: boolean; app: HostApp | undefined; onSaved: () => void; onCancel: (() => void) | undefined }) {
  const { hub } = useDataLayer();
  const refetch = useRefetch();
  const [ids, setIds] = useState<Readonly<Partial<Record<IdField["id"], string>>>>(() =>
    Object.fromEntries(props.fields.map((f) => [f.id, props.app?.[f.id] ?? f.value])),
  );
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ours = useNoOwnMachine();
  const typed = (id: IdField["id"]) => (ids[id] ?? "").trim();
  const ready = !props.blocked && key.trim() !== "" && props.fields.every((f) => typed(f.id) !== "");
  const save = async () => {
    setBusy(true);
    setProblem(null);
    const out = await window.fleetd.secret
      .hostAppKey(hub, {
        host: props.host,
        appId: typed("appId"),
        ...(typed("keyId") === "" ? {} : { keyId: typed("keyId") }),
        ...(typed("slug") === "" ? {} : { slug: typed("slug") }),
        ...(props.redirect === undefined ? {} : { redirect: props.redirect }),
        key,
      })
      .catch((e: unknown) => ({ ok: false as const, error: { code: "failed", message: errorText(e) } }));
    setBusy(false);
    if (!out.ok) return setProblem(withNext(props.host, inFormWords(errorText(new CallError(out.error))), ours));
    setKey("");
    refetch(HOST_READS);
    props.onSaved();
  };
  return (
    <>
      <div className={g.fields}>
        {props.fields.map((f) => (
          <Field key={f.id} label={f.label}>
            <Input mono value={ids[f.id] ?? ""} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => setIds({ ...ids, [f.id]: e.target.value })} />
          </Field>
        ))}
        <Field label="Private key">
          <Textarea
            mono
            className={s.secretValue}
            data-secret=""
            value={key}
            minRows={2}
            maxRows={6}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            placeholder="The whole file from step 1"
            onChange={(e) => setKey(e.target.value)}
          />
        </Field>
      </div>
      <div className={g.links}>
        <Button variant="primary" disabled={busy || !ready} onClick={() => void save()}>
          {busy ? "Saving…" : "Save"}
        </Button>
        {props.onCancel === undefined ? null : (
          <Button variant="ghost" disabled={busy} onClick={props.onCancel}>
            Cancel
          </Button>
        )}
      </div>
      {props.blocked ? (
        <Text as="p" size="sm" tone="quiet">
          {`You can save once ${hostName(props.host)} can send you back here: see step 2.`}
        </Text>
      ) : null}
      <Problem text={problem} />
    </>
  );
}

/** The host's install page, and the id it comes back with. While connected it moves fleetd to another installation. */
function Install({ host, app, back }: { host: HostAppHost; app: HostApp | undefined; back: string | undefined }) {
  const name = hostName(host);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ours = useNoOwnMachine();
  const id = installationIn(pasted);
  if (app === undefined) {
    return (
      <Text as="p" size="sm" tone="quiet">
        Once the key is saved.
      </Text>
    );
  }
  const url = needsReturn(host) && app.redirect === undefined ? undefined : app.installUrl;
  const connect = () => {
    if (id === undefined) return;
    setBusy(true);
    setProblem(null);
    hubCall("host_app_install", { host, installationId: id }, { timeoutMs: HOST_CALL_MS }).then(
      () => {
        setBusy(false);
        setPasted("");
        refetch(HOST_READS);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(withNext(host, inFormWords(errorText(e)), ours));
      },
    );
  };
  return (
    <>
      {app.state === "connected" ? <Done>{`Installed on ${app.account ?? name}.`}</Done> : null}
      <Text as="p" size="sm" tone="quiet">
        {back !== undefined
          ? `Pick the repos your bots work on. ${name} then sends you to a page with the installation's id: paste the id here, or that page's whole address.`
          : `Pick the repos your bots work on, then paste the installation's id from ${name} here.`}
      </Text>
      {url === undefined ? null : (
        <div className={u.links}>
          <Button icon={<ExternalLink size={14} />} onClick={() => external(installPage(url, back))}>
            {`Install on ${name}`}
          </Button>
        </div>
      )}
      <div className={g.fields}>
        <Field label="Installation ID" error={pasted.trim() !== "" && id === undefined ? "Paste the id, or the whole address of the page that shows it." : null}>
          <Input mono value={pasted} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => setPasted(e.target.value)} onKeyDown={(e) => (e.key === "Enter" ? connect() : undefined)} />
        </Field>
      </div>
      <div>
        <Button variant={app.state === "connected" ? "secondary" : "primary"} disabled={busy || id === undefined} onClick={connect}>
          {busy ? "Connecting…" : app.state === "connected" ? "Use this installation" : "Connect"}
        </Button>
      </div>
      <Problem text={problem} />
    </>
  );
}

/** Asks the host now; what it said last, with when. */
export function useHostTest(host: HostAppHost) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ours = useNoOwnMachine();
  const run = () => {
    setBusy(true);
    setProblem(null);
    hubCall("host_app_test", { host }, { timeoutMs: HOST_CALL_MS })
      .catch((e: unknown) => setProblem(withNext(host, errorText(e), ours)))
      .finally(() => {
        setBusy(false);
        refetch(HOST_READS);
      });
  };
  return { busy, problem, run };
}

function Test({ host, app }: { host: HostAppHost; app: HostApp | undefined }) {
  const test = useHostTest(host);
  return (
    <>
      <div>
        <Button disabled={app === undefined || test.busy} onClick={test.run}>
          {test.busy ? "Testing…" : "Test"}
        </Button>
      </div>
      <TestLine host={host} test={app?.lastTest} lacks={(app?.missing ?? []).length > 0} early={app?.state === "setup"} />
      <Problem text={test.problem} />
    </>
  );
}
