// Connections (D653): one sheet over the app, opened from its button at the sidebar's foot (ConnectionsHost). Its
// head is the title and what is connected (each one's mark and a count). Then the few named connections, one line
// each: Paper and Notion (hosted MCP servers the team signs in to once: Connect saves it and opens the service's own
// sign-in; Add another account saves one more under a name of its own and signs it in, a line per account) and Tailscale (the hub's route to the team's tailnet), and GitCafe and Origin where the workspace has an app there. Then Custom MCP: every other server, the team's and
// a bot's own, each with its state, Sign in when it wants one, and a menu: Test, Edit, Bots, Disconnect. Add opens the
// form in the sheet's place (CustomForm.tsx). A custom MCP on the tailnet is reached through Tailscale with nothing
// else to set. Agents also get their machine's own Claude MCP servers, with no switch for it (W817). What replaced
// Settings' Integrations, MCP servers and Machines' Network.
import { Dialog as D } from "radix-ui";
import { ArrowLeft, Ellipsis, LockKeyhole, Plus, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { HostApp, McpServer, McpServerSetOutput, ProjectRef, TailnetState } from "../../../shared/contracts";
import type { McpServerRequest } from "../../../shared/ipc";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useHub, useToolQueries, useToolQuery } from "../../src/data/react";
import { Button, cx, Dialog, Field, Input, Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuSeparator, MenuSub, MenuTrigger, Switch, Toggle, Tooltip } from "../../ui";
import { useSettledAdministers } from "../admin/role";
import { cardOf, wordOfCard } from "../gitHosts/model";
import { useHostApps } from "../gitHosts/useHostApps";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { accountLabel, accountsOf, accountState, NAMED, nameFor, namedInput, turnOnInput, type Named } from "../settings/namedServers";
import { ListDetail } from "../settings/ListDetail";
import { SettingsSection, useProjects } from "../settings/parts";
import { useTailnet, type Tailnet } from "../settings/Tailscale";
import { canConnect, lineOf, MACHINES_URL, waiting, wordOf } from "../settings/tailscaleModel";
import { ConnectorGroup, ConnectorView, connectorShown, useConnector } from "./AgentConnector";
import { CustomForm } from "./CustomForm";
import { CONNECT_STEP, GOOGLE_APPS, googleRow, googleTestLine, googleWord, listed } from "./google";
import { GoogleConnect } from "./GoogleConnect";
import { hostOfHttps, useSignIns } from "./SignInAddress";
import { GoogleMark, Mark, Monogram, TailscaleMark } from "./marks";
import {
  botsText,
  connectedOf,
  countText,
  customOf,
  failedLine,
  googleLabel,
  googleRows,
  googlesOf,
  isTailnetHost,
  serverNameProblem,
  needsSignIn,
  onForBots,
  onlyText,
  stateOf,
  testLine,
  toggleBot,
  urlOf,
  whereOf,
  withBots,
  withEnabled,
  type StripItem,
  type Tested,
} from "./model";
import { Problem, SignInDialog, words } from "./SignIn";
import { requestOf } from "./signInModel";
import c from "./connections.module.css";

const noInput = {};
const allProjectsInput = { allProjects: true };
const open = (url: string): void => void window.fleetd.openExternal(url);

type View = { kind: "list" } | { kind: "add" } | { kind: "edit"; server: McpServer } | { kind: "connector" } | { kind: "google"; server: string | undefined };
type Dialogs =
  | { kind: "signin"; server: McpServer; named?: Named | undefined; label?: string }
  | { kind: "another"; entry: Named }
  | { kind: "disconnect"; server: McpServer; label: string }
  | { kind: "tailscale-off"; state: TailnetState };

interface Bot extends ProjectRef {
  readonly title: string;
}

/** The bots a server may be given: every bot on the hub that isn't archived, by name. */
function useBots(): Bot[] {
  const projects = useProjects();
  return (projects ?? []).filter((p) => p.archivedAt === undefined).map((p) => ({ machineId: p.machineId, projectId: p.projectId, title: p.title }));
}

/** Fallback for hubs that predate `allProjects`: read each bot's own servers individually. */
function useFallbackOwn(bots: ReadonlyArray<Bot>, needed: boolean): McpServer[] {
  const reads = useToolQueries(
    "mcp_servers_get",
    needed ? bots.map((b) => ({ project: { machineId: b.machineId, projectId: b.projectId } })) : [],
  );
  return reads.flatMap((r) => r.data?.project ?? []);
}

/** A machine's name, for where a Test ran. */
const useMachineName = () => {
  const machines = useData((d) => d.machines);
  return (id: string) => machines[id]?.name ?? id;
};

/** Saves through main (which seals nothing here: values are plain, kept or vault items) and reads again. */
function useSave() {
  const { hub } = useDataLayer();
  const refetch = useRefetch();
  return async (request: McpServerRequest): Promise<McpServer> => {
    const out = await window.fleetd.secret.mcpServer(hub, request);
    if (!out.ok) throw new CallError(out.error);
    refetch(["mcp_servers_get", "setup_list"]);
    return (out.output as McpServerSetOutput).server;
  };
}

const rowKey = ({ scope, name }: McpServer) => `${scope.kind === "global" ? "" : `${scope.machineId}/${scope.projectId}`}:${name}`;

/** Tests a saved server, its outcome kept by name for its row. */
function useTests() {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [tests, setTests] = useState<Readonly<Record<string, Tested | "testing">>>({});
  const run = async (server: McpServer): Promise<Tested> => {
    setTests((t) => ({ ...t, [rowKey(server)]: "testing" }));
    const tested = await hubCall("mcp_server_test", { scope: server.scope, name: server.name }).then(
      (out): Tested => ({ machineId: out.machineId, result: out.result }),
      (e: unknown): Tested => ({ error: errorText(e) }),
    );
    setTests((t) => ({ ...t, [rowKey(server)]: tested }));
    // The hub keeps a Test that failed, and drops it once one passes: the list reads the server as it is now.
    refetch(["mcp_servers_get"]);
    return tested;
  };
  return { of: (s: McpServer) => tests[rowKey(s)], run };
}

/**
 * `inline`: the same list as a page's part (Settings › Workspace › Connections), in the page's column under its own
 * head, a form or the Agent connector opening in the list's place with the way back above it; else the sheet over the app.
 */
export function ConnectionsSheet({ onClose, inline = false }: { onClose: () => void; inline?: boolean }) {
  const live = useLive();
  const hub = useHub();
  const admin = useSettledAdministers();
  const read = useToolQuery("mcp_servers_get", allProjectsInput, { enabled: live });
  const bots = useBots();
  const needsFallback = read.data !== undefined && read.data.projects === undefined;
  const fallbackOwn = useFallbackOwn(bots, needsFallback);
  const visibleBots = new Set(bots.map((b) => `${b.machineId}\0${b.projectId}`));
  const own =
    read.data?.projects !== undefined
      ? read.data.projects.filter((s) => s.scope.kind === "project" && visibleBots.has(`${s.scope.machineId}\0${s.scope.projectId}`))
      : fallbackOwn;
  const tailnet = useTailnet();
  const signIns = useSignIns();
  const hostApps = useHostApps() ?? [];
  const [view, setView] = useState<View>({ kind: "list" });
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  // Google's step takes the list's place: back from it, the list is where it was, on the button of the row left.
  const listBody = useRef<HTMLDivElement>(null);
  const leftAt = useRef<{ top: number; row: string | undefined } | null>(null);
  const toList = () => setView({ kind: "list" });
  const toGoogle = (row: McpServer | undefined, server: string | undefined) => {
    leftAt.current = { top: listBody.current?.scrollTop ?? 0, row: row?.name };
    setView({ kind: "google", server });
  };
  useLayoutEffect(() => {
    const el = listBody.current;
    if (view.kind !== "list" || leftAt.current === null || el === null) return;
    const { top, row } = leftAt.current;
    el.scrollTop = top;
    leftAt.current = null;
    const rows = [...el.querySelectorAll<HTMLElement>('[data-named="google"]')];
    (rows.find((r) => r.dataset["account"] === row) ?? rows[0])?.querySelector("button")?.focus({ preventScroll: true });
  }, [view.kind]);
  const tests = useTests();
  const connector = useConnector(live);
  const team = read.data?.global ?? [];
  const google = read.data?.google;
  const googles = googleRows(team);
  const strip = connectedOf(team, own, tailnet.state);
  const custom = customOf(team, own);
  const taken = [...team, ...own].map((s) => s.name);
  const form = view.kind === "add" || view.kind === "edit";
  // The Agent connector opened in the sheet's place, while the workspace answers it (a cloud workspace's only).
  const opened = view.kind === "connector" ? (connector.data ?? null) : null;
  const detail = form ? (
    <CustomForm
      key={view.kind === "edit" ? view.server.name : "add"}
      editing={view.kind === "edit" ? view.server : null}
      taken={taken}
      bots={bots}
      tailnet={tailnet}
      admin={admin}
      onDone={() => setView({ kind: "list" })}
    />
  ) : opened !== null ? (
    <ConnectorView list={opened} />
  ) : view.kind === "google" ? (
    <GoogleConnect rows={googlesOf(team)} server={view.server} several={google?.several === true} needsKey={google?.needsKey === true} admin={admin} onClose={toList} />
  ) : null;
  const title = view.kind === "add" ? "Custom MCP" : view.kind === "edit" ? view.server.name : opened !== null ? "Agent connector" : view.kind === "google" ? CONNECT_STEP.title : "Connections";
  const screen = form ? "form" : opened !== null ? "connector" : view.kind === "google" ? "google" : null;
  // Stop waiting closes the dialog. The browser can still finish, so leave the hub's pending sign-in alone.
  const waitingFor = dialog?.kind === "signin" ? rowKey(dialog.server) : null;
  const forRow = (server: McpServer): McpServer =>
    server.oauth?.signingIn && rowKey(server) !== waitingFor ? { ...server, oauth: { ...server.oauth, signingIn: false } } : server;
  const list = (
    <div ref={listBody} className={c.body}>
      {inline ? (
        <div className={c.label}>
          <h3 className={c.labelText}>Apps</h3>
        </div>
      ) : null}
      <ul className={c.group} aria-label="Connections">
        {(googles.length === 0 && google?.available === true ? [undefined] : googles).map((server, i) => (
          <GoogleRow
            key={i === 0 ? "google" : `google:${server?.name ?? ""}`}
            server={server && view.kind !== "google" ? forRow(server) : server}
            label={server === undefined ? "Google" : googleLabel(server, team)}
            several={google?.several === true}
            bots={bots}
            tests={tests}
            onConnect={toGoogle}
            onDialog={setDialog}
          />
        ))}
        {NAMED.map((entry) => {
          const accounts = accountsOf(entry, team);
          if (accounts.length === 0) return <NamedRow key={entry.id} entry={entry} team={team} bots={bots} tests={tests} onDialog={setDialog} />;
          // The first account keeps the entry's own key: the row that ran Connect stays the same row.
          return accounts.map((server, i) => (
            <NamedRow key={i === 0 ? entry.id : `${entry.id}:${server.name}`} entry={entry} server={forRow(server)} team={team} bots={bots} tests={tests} onDialog={setDialog} />
          ));
        })}
        {tailnet.state === undefined ? null : <TailscaleRow state={tailnet.state} tailnet={tailnet} admin={admin} onDisconnect={(state) => setDialog({ kind: "tailscale-off", state })} />}
        {inline ? null : hostApps.map((app) => <HostAppRow key={app.host} app={app} />)}
      </ul>
      <div className={c.label}>
        <h3 className={c.labelText}>Custom MCP</h3>
        {custom.length === 0 ? null : (
          <Button variant="ghost" iconOnly aria-label="Add a custom MCP" title="Add a custom MCP" className={c.add} onClick={() => setView({ kind: "add" })}>
            <Plus aria-hidden />
          </Button>
        )}
      </div>
      <ul className={c.group} aria-label="Custom MCP">
        {custom.length === 0 ? (
          <li className={c.row}>
            <button type="button" className={c.addRow} onClick={() => setView({ kind: "add" })}>
              <span className={cx(c.tile, c.tileAdd)} aria-hidden>
                <Plus />
              </span>
              <span className={c.name}>Add a custom MCP</span>
            </button>
          </li>
        ) : (
          custom.map((server) => (
            <CustomRow
              key={rowKey(server)}
              server={forRow(server)}
              bots={bots}
              tests={tests}
              tailnet={tailnet.state}
              onEdit={() => setView({ kind: "edit", server })}
              onDialog={setDialog}
            />
          ))
        )}
      </ul>
      {connectorShown(hub) ? <ConnectorGroup inline={inline} read={connector} bots={bots} onOpen={() => setView({ kind: "connector" })} /> : null}
      {admin && signIns.state !== undefined ? (
        <>
          <div className={c.label}>
            <h3 className={c.labelText}>Signing in</h3>
          </div>
          <ul className={c.group} aria-label="Signing in">
            <SignInRow inline={inline} signIns={signIns} />
          </ul>
        </>
      ) : null}
    </div>
  );
  const dialogs = (
    <>
      {dialog?.kind === "signin" ? (
        <SignInDialog server={dialog.server} named={dialog.named} label={dialog.label} onClose={() => setDialog(null)} onSignedIn={() => void tests.run(dialog.server)} />
      ) : null}
      {dialog?.kind === "another" ? (
        <AnotherAccount entry={dialog.entry} taken={taken} onClose={() => setDialog(null)} onSaved={(server) => setDialog({ kind: "signin", server, named: dialog.entry, label: server.name })} />
      ) : null}
      {dialog?.kind === "disconnect" ? <Disconnect server={dialog.server} label={dialog.label} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "tailscale-off" ? <TailscaleOff state={dialog.state} tailnet={tailnet} onClose={() => setDialog(null)} /> : null}
    </>
  );
  // On the page, a form or the Agent connector is its own page in the list's place (ListDetail.tsx), with the way back.
  if (inline)
    return (
      <div className={c.inline} data-screen="settings.hub.connections">
        {list}
        <ListDetail
          back="Connections"
          onBack={() => setView({ kind: "list" })}
          detail={detail === null ? null : { title, ...(view.kind === "google" ? { icon: <GoogleMark large /> } : {}), screen: `settings.hub.connections.${screen ?? "form"}`, children: <SettingsSection title={form ? "Server" : view.kind === "google" ? undefined : "Connections"} bare><div className={c.inline}>{detail}</div></SettingsSection> }}
        />
        {dialogs}
      </div>
    );
  return (
    <D.Root open onOpenChange={(o) => !o && dialog === null && onClose()}>
      <D.Portal>
        <D.Overlay className={c.scrim} />
        <D.Content className={c.sheet} {...(screen !== null ? { "data-screen": `connections.${screen}` } : read.data === undefined ? {} : { "data-screen": "connections" })} aria-describedby={undefined}
          // The sheet itself takes focus as it opens, not its × (a ring on it at rest): Tab goes on from there.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
          onEscapeKeyDown={(e) => {
            if (view.kind !== "google") return;
            e.preventDefault();
            toList();
          }}
        >
          <header className={c.head}>
            {detail !== null ? (
              <Button variant="quiet" iconOnly aria-label="Back to Connections" className={c.back} onClick={() => setView({ kind: "list" })}>
                <ArrowLeft aria-hidden />
              </Button>
            ) : null}
            {view.kind === "google" ? <GoogleMark large /> : null}
            <D.Title className={c.title}>{title}</D.Title>
            {detail !== null ? null : <Strip items={strip} />}
            <D.Close asChild>
              <Button variant="quiet" iconOnly aria-label="Close" className={c.close}>
                <X aria-hidden />
              </Button>
            </D.Close>
          </header>
          {detail ?? list}
          {dialogs}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/** What is connected, at the head's end: each one's mark, overlapping, and how many. Nothing while nothing is. */
function Strip({ items }: { items: ReadonlyArray<StripItem> }) {
  const text = countText(items.length);
  if (text === null) return null;
  const shown = items.slice(0, 4);
  return (
    <Tooltip content={items.map((i) => i.label).join(", ")}>
      <div className={c.strip} role="status" aria-label={`${text}: ${items.map((i) => i.label).join(", ")}`} data-connected={items.length}>
        <span className={c.stack3}>
          {shown.map((i) => (
            <span key={i.key} className={c.chip}>
              {i.google === true ? <GoogleMark /> : i.named !== undefined ? <Mark entry={i.named} /> : i.tailscale === true ? <TailscaleMark /> : <Monogram name={i.label} />}
            </span>
          ))}
        </span>
        <span className={c.count}>{text}</span>
      </div>
    </Tooltip>
  );
}

/** A row's frame: its tile, its name, a line under for what the person needs now, and at its end its state with its
 * controls. Tile, words and end are each centred on the row, so a row of one line and one of two line up alike. */
function Row(props: {
  tile: ReactNode;
  name: string;
  hint?: string | undefined;
  where?: ReactNode;
  word?: { text: string; tone: "quiet" | "success" | "warning" | "danger"; hint?: string } | null | undefined;
  line?: { text: string; tone: "quiet" | "success" | "warning" | "danger" } | null | undefined;
  children?: ReactNode;
  controls?: ReactNode;
  data?: Record<`data-${string}`, string>;
}) {
  return (
    <li className={c.row} aria-label={props.name} {...props.data}>
      <span className={c.tile} aria-hidden>
        {props.tile}
      </span>
      <div className={c.main}>
        <div className={c.top}>
          <Tooltip content={props.hint ?? null} prose>
            <span className={c.name} tabIndex={props.hint ? 0 : undefined}>{props.name}</span>
          </Tooltip>
          {props.where === undefined ? null : <span className={c.where}>{props.where}</span>}
        </div>
        {props.line == null ? null : (
          <span className={c.line} data-tone={props.line.tone} role={props.line.tone === "danger" ? "alert" : "status"}>
            {words(props.line.text)}
          </span>
        )}
        {props.children}
      </div>
      <div className={c.controls}>
        {props.word == null ? null : props.word.hint === undefined ? (
          <span className={c.word} data-tone={props.word.tone}>
            {props.word.text}
          </span>
        ) : (
          <Tooltip content={props.word.hint}>
            <span className={c.word} data-tone={props.word.tone} tabIndex={0}>
              {props.word.text}
            </span>
          </Tooltip>
        )}
        {props.controls}
      </div>
    </li>
  );
}

/** A row's "…": its actions past the first, Bots as a list to tick, Disconnect last. */
function RowMenu(props: { label: string; items: ReadonlyArray<{ label: string; onSelect: () => void }>; bots?: ReactNode; onDisconnect: () => void }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button size="sm" variant="ghost" iconOnly aria-label={`${props.label}: more`}>
          <Ellipsis aria-hidden />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className={c.menu}>
        {props.items.map((i) => (
          <MenuItem key={i.label} onSelect={i.onSelect}>
            {i.label}
          </MenuItem>
        ))}
        {props.bots}
        <MenuSeparator />
        <MenuItem danger onSelect={props.onDisconnect}>
          Disconnect
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** Bots, a list to tick: Every bot, then each by name. Each tick saves at once. */
function BotsSub({ server, bots, onPick }: { server: McpServer; bots: ReadonlyArray<Bot>; onPick: (next: ProjectRef[] | undefined) => void }) {
  if (server.scope.kind !== "global" || bots.length === 0) return null;
  const every = server.projects === undefined;
  return (
    <MenuSub label="Bots" hint={botsText(server, bots)}>
      <MenuCheckboxItem checked={every} onSelect={(e) => e.preventDefault()} onCheckedChange={() => onPick(every ? [] : undefined)}>
        Every bot
      </MenuCheckboxItem>
      <MenuSeparator />
      {bots.map((b) => (
        <MenuCheckboxItem
          key={`${b.machineId}/${b.projectId}`}
          checked={every || (server.projects ?? []).some((p) => p.machineId === b.machineId && p.projectId === b.projectId)}
          onSelect={(e) => e.preventDefault()}
          onCheckedChange={() => onPick(toggleBot(server.projects, b, bots))}
        >
          {b.title}
        </MenuCheckboxItem>
      ))}
    </MenuSub>
  );
}

/** A named service not added yet (Connect), or one of its accounts: each signs in, takes bots and disconnects on its
 * own. With several, or one named otherwise (notion-work), each says its name beside the service's. */
function NamedRow(props: {
  entry: Named;
  server?: McpServer;
  team: ReadonlyArray<McpServer>;
  bots: ReadonlyArray<Bot>;
  tests: ReturnType<typeof useTests>;
  onDialog: (d: Dialogs) => void;
}) {
  const { entry, server } = props;
  const save = useSave();
  const machine = useMachineName();
  const [busy, setBusy] = useState<"connect" | "on" | "bots" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const state = server === undefined ? ({ kind: "add" } as const) : accountState(server);
  const label = server === undefined ? entry.label : accountLabel(entry, server, props.team);
  const tested = server === undefined ? undefined : props.tests.of(server);
  const result = tested === undefined || tested === "testing" ? undefined : tested;
  const signIn = server !== undefined && (state.kind === "signin" || (state.kind === "connected" && needsSignIn(server, result)));
  const run = (what: "connect" | "on" | "bots", request: McpServerRequest, then: (saved: McpServer) => void = () => undefined) => {
    setBusy(what);
    setProblem(null);
    save(request).then(
      (saved) => {
        setBusy(null);
        then(saved);
      },
      (e: unknown) => {
        setBusy(null);
        setProblem(errorText(e));
      },
    );
  };
  const connect = () =>
    run("connect", requestOf(namedInput(entry, { kind: "global" }, props.team.map((x) => x.name))), (saved) => props.onDialog({ kind: "signin", server: saved, named: entry }));
  const word =
    state.kind === "connected" && !signIn
      ? { text: (server === undefined ? null : onlyText(server, props.bots)) ?? "Connected", tone: "quiet" as const }
      : state.kind === "signing"
        ? { text: "Signing in…", tone: "quiet" as const }
        : state.kind === "off"
          ? { text: "Off", tone: "quiet" as const }
          : signIn
            ? { text: "Sign in needed", tone: "warning" as const }
            : null;
  const why = problem ?? (state.kind === "signin" ? (state.problem ?? null) : null);
  const line = why !== null ? { text: why, tone: "danger" as const } : tested === "testing" ? { text: "Testing…", tone: "quiet" as const } : result !== undefined && !signIn ? testLine(result, machine("machineId" in result ? result.machineId : "")) : null;
  return (
    <Row
      tile={<Mark entry={entry} />}
      name={entry.label}
      where={label === entry.label ? undefined : label}
      word={word}
      line={line}
      data={{ "data-named": entry.id, "data-state": state.kind, ...(server === undefined ? {} : { "data-account": server.name }) }}
      controls={
        server === undefined ? (
          <Button size="sm" disabled={busy !== null} onClick={connect}>
            {busy === "connect" ? "Connecting…" : "Connect"}
          </Button>
        ) : (
          <>
            {signIn ? (
              <Button size="sm" onClick={() => props.onDialog({ kind: "signin", server, named: entry, label })}>
                Sign in
              </Button>
            ) : null}
            {state.kind === "off" ? (
              <Button size="sm" disabled={busy !== null} onClick={() => run("on", requestOf(turnOnInput(server)))}>
                {busy === "on" ? "Turning on…" : "Turn on"}
              </Button>
            ) : null}
            <RowMenu
              label={label}
              items={[
                { label: "Test", onSelect: () => void props.tests.run(server) },
                ...(state.kind === "off" ? [] : [{ label: "Turn off", onSelect: () => run("on", requestOf(withEnabled(server, false))) }]),
                { label: "Add another account", onSelect: () => props.onDialog({ kind: "another", entry }) },
              ]}
              bots={<BotsSub server={server} bots={props.bots} onPick={(next) => run("bots", requestOf(withBots(server, next)))} />}
              onDisconnect={() => props.onDialog({ kind: "disconnect", server, label })}
            />
          </>
        )
      }
    />
  );
}

/** Google, a row per account: what it covers until one is connected, then whose account it is, in the same place, so
 * the row keeps its shape. `onConnect`: from this row, the connection to sign in again, or none to add an account. */
function GoogleRow(props: {
  server: McpServer | undefined;
  label: string;
  several: boolean;
  bots: ReadonlyArray<Bot>;
  tests: ReturnType<typeof useTests>;
  onConnect: (row: McpServer | undefined, server: string | undefined) => void;
  onDialog: (d: Dialogs) => void;
}) {
  const { server } = props;
  const save = useSave();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const state = googleRow(server);
  const tested = server === undefined ? undefined : props.tests.of(server);
  const run = (request: McpServerRequest) => {
    setBusy(true);
    setProblem(null);
    save(request).then(
      () => setBusy(false),
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  const connect = () => props.onConnect(server, server?.oauth?.signedInAt === undefined ? undefined : server.name);
  const missing = state.kind === "connected" ? (server?.oauth?.missing ?? []) : [];
  const line =
    problem !== null
      ? { text: problem, tone: "danger" as const }
      : tested === "testing"
        ? { text: "Testing…", tone: "quiet" as const }
        : missing.length > 0
          ? { text: `${listed(missing)} not allowed`, tone: "warning" as const }
          : tested === undefined || state.kind !== "connected"
            ? null
            : googleTestLine(tested);
  return (
    <Row
      tile={<GoogleMark />}
      name="Google"
      where={<span className={cx(c.whereText, c.plain)}>{(state.kind === "add" ? undefined : server?.oauth?.account) ?? GOOGLE_APPS}</span>}
      word={googleWord(state, server, props.bots)}
      line={line}
      data={{ "data-named": "google", "data-state": state.kind, ...(server === undefined ? {} : { "data-account": server.name }) }}
      controls={
        server === undefined || state.kind === "add" ? (
          <Button size="sm" onClick={connect}>
            Connect
          </Button>
        ) : (
          <>
            {state.kind === "reconnect" || state.kind === "signing" || missing.length > 0 ? (
              <Button size="sm" onClick={connect}>
                {server.oauth?.signedInAt === undefined ? "Connect" : missing.length > 0 ? "Sign in again" : "Reconnect"}
              </Button>
            ) : null}
            {state.kind === "off" ? (
              <Button size="sm" disabled={busy} onClick={() => run(requestOf(turnOnInput(server)))}>
                {busy ? "Turning on…" : "Turn on"}
              </Button>
            ) : null}
            <RowMenu
              label={props.label}
              items={[
                ...(state.kind === "off"
                  ? []
                  : [
                      { label: "Test", onSelect: () => void props.tests.run(server) },
                      // A hub that keeps one account takes the new one in its place.
                      ...(props.several ? [] : [{ label: "Use another account", onSelect: connect }]),
                      { label: "Turn off", onSelect: () => run(requestOf(withEnabled(server, false))) },
                    ]),
                ...(props.several ? [{ label: "Add another account", onSelect: () => props.onConnect(server, undefined) }] : []),
              ]}
              bots={<BotsSub server={server} bots={props.bots} onPick={(next) => run(requestOf(withBots(server, next)))} />}
              onDisconnect={() => props.onDialog({ kind: "disconnect", server, label: props.label })}
            />
          </>
        )
      }
    />
  );
}

function CustomRow(props: { server: McpServer; bots: ReadonlyArray<Bot>; tests: ReturnType<typeof useTests>; tailnet: TailnetState | undefined; onEdit: () => void; onDialog: (d: Dialogs) => void }) {
  const { server } = props;
  const save = useSave();
  const machine = useMachineName();
  const [problem, setProblem] = useState<string | null>(null);
  const tested = props.tests.of(server);
  const result = tested === undefined || tested === "testing" ? undefined : tested;
  const signIn = needsSignIn(server, result);
  const url = urlOf(server);
  // By its host, or by a Test that reached it through Tailscale (a MagicDNS name under the tailnet's own domain).
  const onTailnet = (url !== null && isTailnetHost(url)) || (result !== undefined && !("error" in result) && result.result.via === "tailnet");
  // Off is the switch's to say.
  const said = stateOf(server);
  const state = said?.text === "Off" ? null : said;
  const only = onlyText(server, props.bots);
  const word = state ?? (only === null ? null : { text: only, tone: "quiet" as const });
  // On the tailnet while Tailscale isn't connected: the one thing to do, said where it shows.
  const unreached = onTailnet && props.tailnet !== undefined && props.tailnet.status !== "connected";
  const line =
    problem !== null
      ? { text: problem, tone: "danger" as const }
      : tested === "testing"
        ? { text: "Testing…", tone: "quiet" as const }
        : result !== undefined && !signIn
          ? testLine(result, machine("machineId" in result ? result.machineId : ""), server)
          : signIn && server.oauth?.problem !== undefined
            ? { text: server.oauth.problem, tone: "danger" as const }
            : !signIn && server.testFailed !== undefined
            ? failedLine(server, machine(server.testFailed.machineId))
            : signIn && server.enabled
            ? { text: "Off for bots until you sign in.", tone: "quiet" as const }
            : unreached
            ? { text: "On your Tailscale network: connect Tailscale above so agents can reach it.", tone: "warning" as const }
            : null;
  const where = (
    <>
      {onTailnet ? (
        <Tooltip content="On your Tailscale network: agents reach it through Tailscale">
          <span className={c.via} aria-label="through Tailscale">
            <TailscaleMark />
          </span>
        </Tooltip>
      ) : null}
      <span className={c.whereText}>{whereOf(server)}</span>
    </>
  );
  return (
    <Row
      tile={<Monogram name={server.name} />}
      name={server.name}
      where={where}
      word={word}
      line={line}
      data={{ "data-custom": server.name, ...(onTailnet ? { "data-tailnet": "" } : {}) }}
      controls={
        <>
          {signIn ? (
            <Button size="sm" onClick={() => props.onDialog({ kind: "signin", server })}>
              Sign in
            </Button>
          ) : server.testFailed !== undefined && tested !== "testing" ? (
            <Button size="sm" onClick={() => void props.tests.run(server)}>
              Test again
            </Button>
          ) : null}
          <Switch
            label=""
            aria-label={`${server.name} on`}
            // Off and fixed while it waits on a sign-in: no bot gets it until then, whatever the saved switch says.
            checked={onForBots(server, result)}
            disabled={signIn}
            onCheckedChange={(on) => {
              setProblem(null);
              save(requestOf(withEnabled(server, on))).catch((e: unknown) => setProblem(errorText(e)));
            }}
          />
          <RowMenu
            label={server.name}
            items={[
              { label: "Test", onSelect: () => void props.tests.run(server) },
              { label: "Edit", onSelect: props.onEdit },
            ]}
            bots={
              <BotsSub
                server={server}
                bots={props.bots}
                onPick={(next) => {
                  setProblem(null);
                  save(requestOf(withBots(server, next))).catch((e: unknown) => setProblem(errorText(e)));
                }}
              />
            }
            onDisconnect={() => props.onDialog({ kind: "disconnect", server, label: server.name })}
          />
        </>
      }
    />
  );
}

/**
 * Where services send a sign-in back, an admin's: the workspace's https address once it has one; else fleetd's return
 * page with its switch, and the one-click https address beside it (SignInAddress.tsx).
 */
function SignInRow({ signIns, inline }: { inline: boolean; signIns: ReturnType<typeof useSignIns> }) {
  const { state, busy, problem } = signIns;
  if (state === undefined) return null;
  if (state.https !== undefined) {
    return (
      <Row tile={<LockKeyhole aria-hidden className={c.mark} />} name="Sign-in address" line={{ text: `Services send you back to \`${hostOfHttps(state.https)}\`.`, tone: "quiet" }} data={{ "data-sign-ins": "https" }} />
    );
  }
  const line = problem !== null ? { text: problem, tone: "danger" as const } : state.returnPage ? { text: "Sign-ins that need https come back through fleetd.dev.", tone: "quiet" as const } : { text: "Off: services that need https can't sign in.", tone: "warning" as const };
  return (
    <Row
      tile={<LockKeyhole aria-hidden className={c.mark} />}
      name="Sign-in return page"
      hint={inline && line.tone === "quiet" ? line.text : undefined}
      line={inline && line.tone === "quiet" ? null : line}
      data={{ "data-sign-ins": state.returnPage ? "return-page" : "off" }}
      controls={<Toggle aria-label="Sign-in return page" checked={state.returnPage} disabled={busy !== null} onCheckedChange={signIns.setReturnPage} />}
    >
      <Button variant="link" className={c.inlineAction} disabled={busy !== null} onClick={() => void signIns.addHttps()}>
        {busy === "https" ? "Giving it one…" : "Give the workspace an https address"}
      </Button>
    </Row>
  );
}

/** Tailscale's row: Connect, the sign-in or approval it waits on, then the tailnet's name with Disconnect. An admin's to change. */
function TailscaleRow({ state, tailnet, admin, onDisconnect }: { state: TailnetState; tailnet: Tailnet; admin: boolean; onDisconnect: (s: TailnetState) => void }) {
  const { connect, busy, problem } = tailnet;
  const pending = waiting(state);
  const said = lineOf(state, admin);
  const line = problem !== null ? { text: problem, tone: "danger" as const } : said;
  return (
    <Row tile={<TailscaleMark />} name="Tailscale" word={wordOf(state)} line={line} data={{ "data-tailscale": state.status }}
      controls={
        !admin ? null : state.status === "connected" ? (
          <Menu>
            <MenuTrigger asChild>
              <Button size="sm" variant="ghost" iconOnly aria-label="Tailscale: more">
                <Ellipsis aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className={c.menu}>
              <MenuItem danger onSelect={() => onDisconnect(state)}>
                Disconnect
              </MenuItem>
            </MenuContent>
          </Menu>
        ) : state.status === "login" && state.loginUrl !== undefined ? (
          <Button size="sm" onClick={() => open(state.loginUrl ?? "")}>
            Open sign-in
          </Button>
        ) : state.status === "approve" ? (
          <Button size="sm" onClick={() => open(MACHINES_URL)}>
            Open Tailscale
          </Button>
        ) : pending ? null : (
          <Button size="sm" disabled={busy || !canConnect(state)} onClick={connect}>
            {busy ? "Connecting…" : state.status === "failed" ? "Connect again" : "Connect"}
          </Button>
        )
      }
    />
  );
}

/** GitCafe or Origin, once the workspace has an app there: its state, for everyone. Admins change it on its page in Settings. */
function HostAppRow({ app }: { app: HostApp }) {
  const card = cardOf(app.host, app);
  const word = wordOfCard(card);
  return <Row tile={<Monogram name={app.name} />} name={app.name} word={word} line={{ text: card.line, tone: word.tone }} data={{ "data-git-host": app.host }} />;
}

/** Another account of a named service: its name (the first free one, or the person's), saved, then signed in. */
function AnotherAccount({ entry, taken, onClose, onSaved }: { entry: Named; taken: ReadonlyArray<string>; onClose: () => void; onSaved: (server: McpServer) => void }) {
  const save = useSave();
  const [name, setName] = useState(() => nameFor(entry, taken));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    const wrong = serverNameProblem(name.trim(), taken);
    if (wrong !== null) return setProblem(wrong);
    setBusy(true);
    setProblem(null);
    save(requestOf(namedInput(entry, { kind: "global" }, taken, name.trim()))).then(onSaved, (e: unknown) => {
      setBusy(false);
      setProblem(errorText(e));
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Add another ${entry.label} account`}
      description={`It signs in on its own: on ${entry.label}'s page, pick the other account. Agents tell the two apart by name.`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={add}>
            {busy ? "Connecting…" : "Connect"}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Field label="Name" error={problem ?? undefined}>
          <Input mono aria-label="Name" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

function Disconnect({ server, label, onClose }: { server: McpServer; label: string; onClose: () => void }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const team = server.scope.kind === "global";
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Disconnect ${label}?`}
      description={team ? "Every bot's agents lose it now, and its sign-in and keys are removed from every machine." : "This bot's agents lose it now, and its keys are removed from the machine."}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setProblem(null);
              call("mcp_server_remove", { scope: server.scope, name: server.name }).then(
                () => {
                  refetch(["mcp_servers_get", "setup_list"]);
                  onClose();
                },
                (e: unknown) => {
                  setBusy(false);
                  setProblem(errorText(e));
                },
              );
            }}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </>
      }
    >
      <Problem text={problem} />
    </Dialog>
  );
}

function TailscaleOff({ state, tailnet, onClose }: { state: TailnetState; tailnet: Tailnet; onClose: () => void }) {
  const call = useHubCall();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={state.status === "connected" ? "Disconnect Tailscale?" : "Stop connecting Tailscale?"}
      description="Agents lose your Tailscale network at once, and so do the custom MCP servers on it."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              call("tailnet_disconnect", noInput).then(
                () => {
                  void tailnet.reread();
                  onClose();
                },
                (e: unknown) => {
                  setBusy(false);
                  setProblem(errorText(e));
                },
              );
            }}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </>
      }
    >
      <Problem text={problem} />
    </Dialog>
  );
}

