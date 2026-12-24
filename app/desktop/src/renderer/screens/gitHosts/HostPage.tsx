// GitCafe's or Origin's own page in Settings › Connections: the guide until the app is connected (and again from there),
// then the account and its repos, the branch rules that hold pull requests, what the host can't do, and Disconnect,
// which stays on this page until the hub says the app is gone.
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import type { HostApp, HostAppHost, HostAppReposOutput } from "../../../shared/contracts";
import { pathOf } from "../../../../../../fleetd/src/shared/git_host.ts";
import { useCloudTeam, useNoOwnMachine, useToolQueries } from "../../src/data/react";
import { Button, Text } from "../../ui";
import { Problem } from "../settings/claudeParts";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { DangerButton, Notice, SettingsRow, SettingsSection, useProjects } from "../settings/parts";
import { Disconnect, leftOf, type Ended, type Left } from "./Disconnect";
import { HOST_CALL_MS, HostGuide, useHostTest } from "./HostGuide";
import { adviceOf, hostName, reposOn, withNext } from "./model";
import { TestLine } from "./TestLine";
import { HOST_READS } from "./useHostApps";
import g from "../github/github.module.css";

export type { Ended };

/** How many repos the page names before it counts the rest. */
const NAMED = 8;

const external = (url: string): void => void window.fleetd.openExternal(url);

interface Props {
  readonly host: HostAppHost;
  readonly app: HostApp | undefined;
  /** What the installation reaches, once listed. */
  readonly repos: HostAppReposOutput | undefined;
  readonly ended: Ended | null;
  readonly onEnded: (ended: Ended) => void;
}

export function HostPage({ host, app, repos, ended, onEnded }: Props) {
  const name = hostName(host);
  const cloud = useCloudTeam();
  // The guide stays through its last step, the Test, though the app is connected one step before.
  const [guiding, setGuiding] = useState(app?.state !== "connected");
  const [leaving, setLeaving] = useState(false);
  const [left, setLeft] = useState<Left | null>(null);
  if (app?.state === "disconnecting") return <Disconnecting host={host} app={app} left={left} onLeft={setLeft} onEnded={onEnded} />;
  const connected = app?.state === "connected";
  return (
    <>
      {app === undefined && ended !== null ? <EndedSection host={host} ended={ended} /> : null}
      {(!cloud && guiding) || !connected ? (
        <SettingsSection
          title="Setup"
          bare
          aside={
            connected ? (
              <Button size="sm" onClick={() => setGuiding(false)}>
                Done
              </Button>
            ) : undefined
          }
        >
          <HostGuide host={host} app={app} />
        </SettingsSection>
      ) : (
        <>
          <Connection host={host} app={app} repos={repos} />
          {cloud ? null : <BranchRules host={host} />}
        </>
      )}
      <Limits name={name} />
      {app === undefined ? null : (
        <SettingsSection title={connected ? (cloud ? "Access" : "Setup and access") : "Start over"}>
          {!cloud && connected && !guiding ? (
            <SettingsRow
              title="Setup guide"
              control={
                <Button size="sm" onClick={() => setGuiding(true)}>
                  Open
                </Button>
              }
            />
          ) : null}
          <SettingsRow
            title={connected ? `Disconnect ${name}` : "Forget this app and its key"}
            control={
              <DangerButton size="sm" onClick={() => setLeaving(true)}>
                {connected ? "Disconnect" : "Forget"}
              </DangerButton>
            }
          />
        </SettingsSection>
      )}
      {leaving && app !== undefined ? (
        <Disconnect
          host={host}
          app={app}
          onClose={() => setLeaving(false)}
          onEnded={(e) => {
            setGuiding(true);
            onEnded(e);
          }}
          onLeft={(now) => {
            setGuiding(true);
            setLeft(now);
          }}
        />
      ) : null}
    </>
  );
}

/** The account it is installed on, the repos it reaches, and whether it still works. */
function Connection({ host, app, repos }: { host: HostAppHost; app: HostApp; repos: HostAppReposOutput | undefined }) {
  const name = hostName(host);
  const test = useHostTest(host);
  const list = repos?.repos ?? [];
  const refused = repos?.refused ?? [];
  const failed = app.lastTest?.ok === false;
  const uninstall = app.uninstallUrl;
  return (
    <SettingsSection title="Connection">
      <SettingsRow
        title={app.account ?? name}
        line={repos === undefined || repos.problem !== undefined ? undefined : list.length === 0 ? "No repos yet: give the app repos on its page there." : `fleetd reaches ${String(list.length)} ${list.length === 1 ? "repo" : "repos"}`}
        control={
          <>
            <Button size="sm" disabled={test.busy} onClick={test.run}>
              {test.busy ? "Testing…" : "Test"}
            </Button>
            {uninstall === undefined ? null : (
              <Button size="sm" variant="ghost" icon={<ExternalLink size={14} />} onClick={() => external(uninstall)}>
                {`Open ${name}`}
              </Button>
            )}
          </>
        }
      >
        {list.length === 0 ? null : (
          <ul className={g.list} aria-label={`Repos on ${name}`}>
            {list.slice(0, NAMED).map((r) => (
              <li key={r.repo}>
                <Text size="sm">{pathOf(r.repo)}</Text>
              </li>
            ))}
            {list.length > NAMED ? (
              <li>
                <Text size="sm" tone="quiet">{`and ${String(list.length - NAMED)} more`}</Text>
              </li>
            ) : null}
          </ul>
        )}
        {refused.length === 0 ? null : (
          <ul className={g.list} aria-label="Repos that can't be added">
            {refused.slice(0, NAMED).map((r) => (
              <li key={r.repo}>
                <Text size="sm" tone="quiet">{`${pathOf(r.repo)}: ${r.why}`}</Text>
              </li>
            ))}
            {refused.length > NAMED ? (
              <li>
                <Text size="sm" tone="quiet">{`and ${String(refused.length - NAMED)} more`}</Text>
              </li>
            ) : null}
          </ul>
        )}
        {repos?.problem !== undefined && !failed ? <Notice tone="danger">{repos.problem}</Notice> : null}
        <TestLine host={host} test={app.lastTest} lacks={(app.missing ?? []).length > 0} />
        <Problem text={test.problem} />
      </SettingsRow>
    </SettingsSection>
  );
}

/** The rules on the bots' branches there: what holds every pull request, by name, and what is only advised. */
function BranchRules({ host }: { host: HostAppHost }) {
  const projects = useProjects();
  const repos = reposOn(host, projects ?? []);
  const reads = useToolQueries(
    "host_app_rules",
    repos.map((repo) => ({ repo })),
  );
  if (repos.length === 0) return null;
  return (
    <SettingsSection title="Branch rules">
      {repos.map((repo, i) => {
        const rules = reads[i]?.data;
        const error = reads[i]?.error ?? null;
        const advice = rules === undefined ? undefined : adviceOf(rules);
        return (
          <SettingsRow
            key={repo}
            title={rules === undefined ? pathOf(repo) : `${pathOf(repo)}, ${rules.branch}`}
            line={rules === undefined ? (error === null ? "Reading its rules…" : undefined) : rules.blocking.length === 0 && advice === undefined ? "Nothing holds fleetd's pull requests." : undefined}
          >
            {error === null ? null : <Notice tone="danger">{errorText(error)}</Notice>}
            {rules?.blocking.map((b) => (
              <Notice key={`${b.ruleset}/${b.rule}`} tone="warning">
                {b.said}
              </Notice>
            ))}
            {advice === undefined ? null : <Text size="sm" tone="quiet">{`Advice: ${advice}`}</Text>}
          </SettingsRow>
        );
      })}
    </SettingsSection>
  );
}

/** What the host can't do, said where it is connected. */
function Limits({ name }: { name: string }) {
  return (
    <SettingsSection title="What to know">
      <SettingsRow title="Merging" line={`${name} has no way to test PRs together, so they merge one by one. People can still merge on ${name}'s own page, past fleetd's reviews and checks, unless its rules stop them.`} />
      <SettingsRow title="Pull requests" line="Opened as fleetd's app, with the person who asked named in the text." />
      <SettingsRow title="Issues as orders" line="GitHub only for now." />
    </SettingsSection>
  );
}

/** Access is cut; what is left is the person's to do on the host. The hub looks every minute; only an admin's
 * Check again ends one whose key the host no longer takes, since nothing there can be read any more. */
function Disconnecting({ host, app, left, onLeft, onEnded }: { host: HostAppHost; app: HostApp; left: Left | null; onLeft: (left: Left) => void; onEnded: (ended: Ended) => void }) {
  const name = hostName(host);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ours = useNoOwnMachine();
  const uninstall = app.uninstallUrl;
  const line = app.disconnect?.said ?? `Uninstall fleetd on ${name} to finish.`;
  const check = () => {
    setBusy(true);
    setProblem(null);
    hubCall("host_app_disconnect", { host }, { timeoutMs: HOST_CALL_MS })
      .then(
        (out) => (out.done ? onEnded({ said: out.said, uninstallUrl: out.uninstallUrl }) : onLeft(leftOf(out))),
        (e: unknown) => setProblem(withNext(host, errorText(e), ours)),
      )
      .finally(() => {
        setBusy(false);
        refetch(HOST_READS);
      });
  };
  return (
    <SettingsSection title="Disconnecting">
      <SettingsRow title={app.account ?? name}>
        <Notice tone="warning">{left?.line === app.disconnect?.said ? (left?.said ?? line) : line}</Notice>
        <div className={g.links}>
          {uninstall === undefined ? null : (
            <Button variant="primary" icon={<ExternalLink size={14} />} onClick={() => external(uninstall)}>
              {`Uninstall on ${name}`}
            </Button>
          )}
          <Button disabled={busy} onClick={check}>
            {busy ? "Checking…" : "Check again"}
          </Button>
        </div>
        <Text size="sm" tone="quiet">{`Bots can't use ${name} any more. fleetd checks every minute whether the app is gone. If it is and this stays, press Check again.`}</Text>
        <Problem text={problem} />
      </SettingsRow>
    </SettingsSection>
  );
}

function EndedSection({ host, ended }: { host: HostAppHost; ended: Ended }) {
  const name = hostName(host);
  const url = ended.uninstallUrl;
  return (
    <SettingsSection title="Disconnected">
      <SettingsRow
        title={name}
        line={ended.said}
        control={
          url === undefined ? undefined : (
            <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => external(url)}>
              {`Look on ${name}`}
            </Button>
          )
        }
      />
    </SettingsSection>
  );
}
