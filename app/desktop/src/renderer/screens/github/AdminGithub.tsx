// Settings › Workspace › Connections' GitHub (#/settings/hub/github, admin/HubPages.tsx; the setup guide's GitHub step holds it too).
//
// Self-hosted, it is one Connect GitHub button: one trip to GitHub through main (window.fleetd.github.createApp,
// main/github.ts) makes the workspace's own App (D190), installs it on the repositories the admin picks and signs them in
// to it, so the App's keys go from GitHub to the workspace and never to this computer. A trip left half-way (the App
// made, not yet installed or signed in to) picks up where it stopped. Each way it can end short is one plain line with
// Try again. Without an App, the workspace's gh uses its machine's own login, as before.
//
// On a team of fleetd cloud (a hub that came with the account) there is one App, fleetd's (decision hosted.github-app),
// and nothing to create: Install asks the team for GitHub's install page (window.fleetd.cloud.installGithub), whose
// state only this person can finish, after they connect their own GitHub; the step reads the App again when the window
// gets focus back from the browser. Remove takes the installations off the team; they stay installed on GitHub.
import { Check, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import type { GithubAccount, GithubApp, GithubAppGetOutput, GithubInstallation } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError } from "../../src/data/queries";
import { useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { Button, Field, Input, Text } from "../../ui";
import { useServes } from "../admin/role";
import { useNow } from "../live";
import { useHubState } from "../onboarding/hooks";
import { errorText, useHubCall, useLive, useRefetch, useShown } from "../settings/hub";
import { GroupNote, SettingsRow, SettingsSection } from "../settings/parts";
import { ConfirmRemove } from "../settings/claudeParts";
import { when } from "../live/when";
import { listWords } from "./words";
import s from "./github.module.css";
import { onWeb } from "../../src/web";
import { sawSetupReturn, setupGithubReturn, writeKept, type GithubReturn } from "../start/kept";

const noInput = {};

/**
 * The default name: `fleetd on <hub>`, as GitHub takes it (34 characters at most), after the hub's label in this app,
 * else its address's first name (`devbox` of `devbox.tailnet.ts.net:4790`).
 */
export const appName = (label: string, address: string): string => {
  const host = address.replace(/^[a-z]+:\/\//u, "").split(/[.:/]/u)[0] ?? "";
  const hub = label.trim() !== "" ? label.trim() : /^\d+$/u.test(host) || host === "" ? "my workspace" : host;
  return `fleetd on ${hub}`.slice(0, 34).trim();
};

/** One installation in words: `acme: acme/web and acme/api` or `Solo: all 31 repositories`. */
export const reachWords = (i: GithubInstallation): string => {
  if (i.allRepositories) return `${i.account}: all ${String(i.repositoryCount)} repositories`;
  const names = i.repositories ?? [];
  if (names.length > 0 && names.length === i.repositoryCount) return `${i.account}: ${listWords(names)}`;
  return `${i.account}: ${String(i.repositoryCount)} chosen ${i.repositoryCount === 1 ? "repository" : "repositories"}`;
};

const installUrl = (app: GithubApp): string => `https://github.com/apps/${app.slug}/installations/new`;

/** `title`: the section's, on a page that holds more than GitHub (Connections). */
export function AdminGithub({ title }: { title?: string } = {}) {
  const named = title === undefined ? {} : { title };
  const live = useLive();
  const shown = useShown();
  const { id: hub, cloud: onCloud } = useHub();
  const cloud = onCloud === true;
  // fleetd cloud leaves the hub's own App out (hub_info's leftOut): nothing to create there.
  const creates = useServes("github_app_create") && !cloud;
  const read = useToolQuery("github_app_get", noInput, { enabled: live });
  // How GitHub's trip ended, when this page is where it came back to (Connect GitHub in the web app): said once.
  const [back] = useState(setupGithubReturn);
  useEffect(() => {
    if (back === null) return;
    sawSetupReturn();
    // Get started, in this browser, knows it too.
    if (back.at === "requested") writeKept(hub, { github: "requested" });
    else if (back.at !== "failed") writeKept(hub, { github: null });
  }, [back, hub]);
  if (!shown || read.data === undefined) {
    const text = !shown ? "Not connected. Connect to a workspace to set up GitHub." : read.error !== null ? errorText(read.error) : "Loading…";
    const old = read.error instanceof CallError && lacksTool(read.error.error);
    return (
      <SettingsSection reveal="admin.github" {...named}>
        <GroupNote tone={read.error !== null && !old ? "danger" : "quiet"}>{old ? "This workspace is too old for a GitHub App. Update fleetd on the workspace first." : text}</GroupNote>
      </SettingsSection>
    );
  }
  const app = read.data.app;
  if (app === undefined && !creates) {
    return (
      <SettingsSection reveal="admin.github" {...named}>
        <GroupNote>GitHub isn&apos;t set up on this service.</GroupNote>
      </SettingsSection>
    );
  }
  if (cloud && app !== undefined) {
    return (
      <SettingsSection reveal="admin.github" card {...named}>
        <CloudApp app={app} me={read.data.me} back={back} />
      </SettingsSection>
    );
  }
  return (
    <SettingsSection reveal="admin.github" card={app !== undefined} {...named}>
      <SelfGithub info={read.data} />
    </SettingsSection>
  );
}

type Tested = { ok: boolean; text: string };

/** The last Test, or the hub's later read of where the App is installed, and when it was. */
export const testWords = (test: NonNullable<GithubApp["lastTest"]>, nowMs: number): Tested => {
  const at = when(test.at, nowMs);
  const said = test.said.trim();
  return test.ok ? { ok: true, text: `${said} Checked ${at}.` } : { ok: false, text: `Failed ${at}: ${said}` };
};

/** What a change to the App changes: the App itself, and the setup guide's GitHub step, which shows it. */
const APP_READS = ["github_app_get", "setup_list"] as const;

/** Where the App is installed, or that it isn't yet. */
function Installs({ app }: { app: GithubApp }) {
  const installs = app.installations ?? [];
  return installs.length === 0 ? (
    <Text size="sm">Not installed yet: install it on the repositories fleetd works on, then Test.</Text>
  ) : (
    <ul className={s.list} aria-label="Installed on">
      {installs.map((i) => (
        <li key={i.installationId}>
          <Text size="sm">{reachWords(i)}</Text>
        </li>
      ))}
    </ul>
  );
}

function LastTest({ app }: { app: GithubApp }) {
  const nowMs = useNow(true, 60_000);
  return app.lastTest === undefined ? null : <TestLine tested={testWords(app.lastTest, nowMs)} />;
}

function ProblemLine({ text }: { text: string | null }) {
  return text === null ? null : (
    <div role="alert">
      <Text size="sm" tone="danger">
        {text}
      </Text>
    </div>
  );
}

/**
 * fleetd's App on a cloud team: where the team installed it, Install (after the person's own GitHub is connected,
 * which the team checks), Test and Remove. Read again whenever the window gets focus back, as from GitHub's page.
 */
function CloudApp({ app, me, back }: { app: GithubApp; me: GithubAccount | undefined; back: GithubReturn | null }) {
  const { hub } = useDataLayer();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState<"test" | "install" | "connect" | null>(null);
  const [problem, setProblem] = useState<string | null>(back?.at === "failed" ? back.why : null);
  // An organization's owner was asked to install it: said until it is installed, or another try.
  const [asked, setAsked] = useState(back?.at === "requested");
  // The team said the person's own GitHub isn't connected, whatever the last read said.
  const [connectFirst, setConnectFirst] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState<string | null>(null);
  useEffect(() => {
    const again = () => refetch(["github_app_get"]);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [refetch]);
  const installs = app.installations ?? [];
  const connect = me === undefined || me.lapsed === true || connectFirst;
  const test = () => {
    setBusy("test");
    setProblem(null);
    hubCall("github_app_test", {}, { timeoutMs: 60_000 }).then(
      () => {
        setBusy(null);
        refetch(["github_app_get"]);
      },
      (e: unknown) => {
        setBusy(null);
        setProblem(errorText(e));
      },
    );
  };
  const install = async () => {
    setBusy("install");
    setProblem(null);
    setAsked(false);
    setRemoved(null);
    const out = await window.fleetd.cloud.installGithub(hub);
    setBusy(null);
    if (out.ok) return;
    if (out.connectFirst === true) setConnectFirst(true);
    setProblem(out.connectFirst === true ? out.failure.message : errorText(new CallError(out.failure)));
  };
  const connectGithub = async () => {
    setBusy("connect");
    setProblem(null);
    setAsked(false);
    if (onWeb()) {
      // The web app's GitHub in one trip: your account, then the install page, and back to this page.
      const out = await window.fleetd.cloud.connectGithub(hub, { back: `${window.location.pathname}${window.location.hash}`, install: true });
      if (out.ok) return;
      setBusy(null);
      if (out.connected === true) refetch(["github_app_get"]);
      else setProblem(out.failure.fix === undefined ? out.failure.message : `${out.failure.message} ${out.failure.fix}`);
      return;
    }
    const out = await window.fleetd.github.connect(hub).catch((e: unknown) => ({ ok: false as const, error: { code: "failed", message: errorText(e) } }));
    setBusy(null);
    if (!out.ok) {
      if (out.error.code !== "cancelled") setProblem(errorText(new CallError(out.error)));
      return;
    }
    setConnectFirst(false);
    refetch(["github_app_get"]);
  };
  return (
    <SettingsRow
      title={app.name}
      label="GitHub App"
      control={
        installs.length === 0 ? null : (
          <Button size="sm" disabled={busy !== null} onClick={test}>
            {busy === "test" ? "Testing…" : "Test"}
          </Button>
        )
      }
    >
      {installs.length > 0 ? <Installs app={app} /> : connect ? null : <Text size="sm">Signed in to GitHub. No repositories connected.</Text>}
      <div className={s.links}>
        {busy === "connect" && !onWeb() ? (
          <Button variant="ghost" onClick={() => void window.fleetd.github.cancel()}>
            Cancel
          </Button>
        ) : null}
        {connect ? (
          <Button variant="primary" disabled={busy !== null} onClick={() => void connectGithub()}>
            {busy === "connect" ? (onWeb() ? "Opening GitHub…" : "Waiting for GitHub…") : "Connect GitHub"}
          </Button>
        ) : (
          <Button variant={installs.length === 0 ? "primary" : "secondary"} icon={<ExternalLink size={14} />} disabled={busy !== null} onClick={() => void install()}>
            {installs.length === 0 ? "Choose repositories" : "Install on more repositories"}
          </Button>
        )}
        {installs.length === 0 ? null : (
          <Button variant="ghost" onClick={() => setRemoving(true)}>
            Remove
          </Button>
        )}
      </div>
      <LastTest app={app} />
      {asked && installs.length === 0 ? (
        <div role="status">
          <Text size="sm">An owner of the organization must approve fleetd on GitHub. Once they do, it&apos;s installed here.</Text>
        </div>
      ) : null}
      <ProblemLine text={problem} />
      {removed === null ? null : (
        <div role="status" className={s.links}>
          <Text size="sm">Taken off this workspace.</Text>
          <Button variant="ghost" icon={<ExternalLink size={14} />} onClick={() => void window.fleetd.openExternal(removed)}>
            Uninstall on GitHub
          </Button>
        </div>
      )}
      {removing ? (
        <ConfirmRemove
          title="Take GitHub off this workspace?"
          description="Agents stop working on its repositories. It stays installed on GitHub until you uninstall it there."
          action="Remove"
          onRemove={() =>
            hubCall("github_app_remove", {}).then((out) => {
              setRemoved(out.settingsUrl);
              refetch(["github_app_get"]);
            })
          }
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </SettingsRow>
  );
}

function TestLine({ tested }: { tested: Tested }) {
  return (
    <div role={tested.ok ? "status" : "alert"}>
      <Text size="sm" tone={tested.ok ? "success" : "warning"} className={s.tested}>
        {tested.ok ? <Check size={14} aria-hidden /> : null}
        {tested.text}
      </Text>
    </div>
  );
}

/** An organization's login, as in github.com/<login>. */
const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u;

/** How the last trip ended short: its code (`taken`, `approval`, …) and its one line. */
type Ending = { code: string; line: string };

/**
 * A self-hosted workspace's GitHub: Connect GitHub until the App is made, installed and the admin signed in to it, then
 * who is connected, where it is installed, Add repositories and Remove.
 */
function SelfGithub({ info }: { info: GithubAppGetOutput }) {
  const { hub } = useDataLayer();
  const { label } = useHub();
  const state = useHubState();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [waiting, setWaiting] = useState(false);
  const [ending, setEnding] = useState<Ending | null>(null);
  const [orgOpen, setOrgOpen] = useState(false);
  const [org, setOrg] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState<string | null>(null);
  // Cancel pressed here: the trip's end says nothing more.
  const [stopping, setStopping] = useState(false);
  const app = info.app;
  const installs = app?.installations ?? [];
  const me = info.me !== undefined && info.me.lapsed !== true ? info.me : undefined;
  const orgText = org.trim();
  const orgIssue = orgOpen && orgText !== "" && !ORG.test(orgText) ? "An organization's login, as in github.com/acme." : null;
  const blocked = orgOpen && app === undefined && (orgText === "" || orgIssue !== null);
  const connect = async () => {
    setWaiting(true);
    setStopping(false);
    setEnding(null);
    setRemoved(null);
    const name = appName(label, state.phase === "unpaired" ? "" : state.hub);
    const out = await window.fleetd.github
      .createApp(hub, { name, ...(orgOpen && app === undefined ? { organization: orgText } : {}) })
      .catch((e: unknown) => ({ ok: false as const, error: { code: "failed", message: errorText(e) } }));
    setWaiting(false);
    refetch(APP_READS);
    if (!out.ok) setEnding({ code: out.error.code, line: out.error.message });
  };
  const cancel = () => {
    setStopping(true);
    void window.fleetd.github.cancel();
  };
  const removal = removing ? (
    <ConfirmRemove
      title={app === undefined ? "Remove GitHub?" : `Remove ${app.name} from the workspace?`}
      description="The workspace forgets the App and its keys, and goes back to each machine's own GitHub login. GitHub keeps the App until you delete it there."
      action="Remove"
      onRemove={() =>
        hubCall("github_app_remove", {}).then((out) => {
          setRemoved(`${out.settingsUrl}/advanced`);
          refetch(APP_READS);
        })
      }
      onClose={() => setRemoving(false)}
    />
  ) : null;
  if (app !== undefined && installs.length > 0 && me !== undefined) {
    return (
      <SettingsRow title="GitHub" line={`Connected as ${me.login}.`}>
        <Installs app={app} />
        {app.lastTest !== undefined && !app.lastTest.ok ? <LastTest app={app} /> : null}
        <div className={s.links}>
          <Button variant="secondary" icon={<ExternalLink size={14} />} onClick={() => void window.fleetd.openExternal(installUrl(app))}>
            Add repositories
          </Button>
          <Button variant="ghost" onClick={() => setRemoving(true)}>
            Remove
          </Button>
        </div>
        {removal}
      </SettingsRow>
    );
  }
  const shown = ending !== null && !(stopping && ending.code === "cancelled") ? ending : null;
  return (
    <SettingsRow
      title="GitHub"
      line={app === undefined ? "Pick the repos fleetd works on, in one trip to GitHub." : "Not finished yet: GitHub picks up where you left off."}
      control={
        <>
          {waiting ? (
            <Button size="sm" variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          ) : null}
          <Button size="sm" variant="primary" disabled={waiting || blocked} onClick={() => void connect()}>
            {waiting ? "Waiting for GitHub…" : shown !== null ? "Try again" : "Connect GitHub"}
          </Button>
        </>
      }
    >
      {app === undefined && orgOpen ? (
        <div className={s.fields}>
          <Field label="Organization" error={orgIssue}>
            <Input mono aria-label="Organization" value={org} disabled={waiting} autoComplete="off" spellCheck={false} placeholder="acme" onChange={(e) => setOrg(e.target.value)} />
          </Field>
        </div>
      ) : null}
      {app === undefined && !waiting ? (
        <div>
          <Button variant="link" onClick={() => setOrgOpen(!orgOpen)}>
            {orgOpen ? "Use my own account instead" : "Use an organization instead"}
          </Button>
        </div>
      ) : null}
      {shown === null ? null : shown.code === "approval" ? (
        <div role="status">
          <Text size="sm">{shown.line}</Text>
        </div>
      ) : (
        <ProblemLine text={shown.line} />
      )}
      {removed === null ? null : (
        <div role="status" className={s.links}>
          <Text size="sm">Removed from the workspace.</Text>
          <Button variant="ghost" icon={<ExternalLink size={14} />} onClick={() => void window.fleetd.openExternal(removed)}>
            Delete it on GitHub
          </Button>
        </div>
      )}
      {app !== undefined && !waiting ? (
        <div>
          <Button variant="link" onClick={() => setRemoving(true)}>
            Start over
          </Button>
        </div>
      ) : null}
      {removal}
    </SettingsRow>
  );
}
