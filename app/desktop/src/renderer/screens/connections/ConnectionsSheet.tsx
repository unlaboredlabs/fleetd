// Connections (D653): one window over the app, opened from its button at the sidebar's foot (ConnectionsHost). The
// window is the list of what is connected, at its full height, under what it is for: what the bots can use (the
// workspace's GitHub, connected or not, Google's accounts, named services, Tailscale, GitCafe and Origin where the workspace has an app there, any other MCP server,
// the team's and a bot's own) and what can message them (AgentConnector.tsx, a cloud workspace's). A row that works
// says nothing; one that doesn't says why in its place, with the fix beside it (stand.ts). Once the list is long it has
// a search field, which finds what there is to add too. Add, beside the title, opens everything there is to connect as
// its own page (Add.tsx), which is the window itself while nothing is connected. A row opens its own page in the list's
// place, Back returning to the row, the search and the scroll; so do the forms. Agents also get their machine's own
// Claude MCP servers, with no switch for it (W817).
import { Dialog as D } from "radix-ui";
import { ArrowLeft, LockKeyhole, Plus, X } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { HostApp, McpServer } from "../../../shared/contracts";
import { type Connect, CONNECT_STEP, connectOf, reaches } from "../../../shared/contracts/connect";
import { useHub, useToolQueries, useToolQuery } from "../../src/data/react";
import { Button } from "../../ui";
import { useSettledAdministers } from "../admin/role";
import { useHostApps } from "../gitHosts/useHostApps";
import { errorText, useLive } from "../settings/hub";
import { ListDetail } from "../settings/ListDetail";
import { accountsOf, NAMED, namedOf, type Named } from "../settings/namedServers";
import { SettingsSection } from "../settings/parts";
import { revealNext } from "../settings/reveal";
import { useTailnet } from "../settings/Tailscale";
import { navigate } from "../shell/navigation";
import { AddPage, DEVELOPERS, MESSAGES, More, USES, useAddables, WentWrong } from "./Add";
import { AgentStep, AppDialogs, appMark, AppPage, AppRow, AppsStep, connectorShown, useConnector, type AppDialog } from "./AgentConnector";
import { CustomForm } from "./CustomForm";
import { AnotherAccount, Disconnect, TailscaleOff } from "./dialogs";
import { found, nextAt, type Findable } from "./find";
import { GOOGLE_APPS } from "./google";
import { GithubPage, GithubRow, useGithub } from "./GithubRow";
import { GoogleConnect } from "./GoogleConnect";
import { GithubLogo, GoogleMark, TailscaleMark } from "./marks";
import { customOf, googleRows, googlesOf } from "./model";
import { Find, Row, type Act } from "./rows";
import { HostAppRow, nameOfServer, ServerPage, ServerRow, TailscalePage, TailscaleRow, type ServersAt } from "./servers";
import { SignInDialog } from "./SignIn";
import { hostOfHttps, useSignIns } from "./SignInAddress";
import { rowKey, useBots, useTests, type Bot } from "./work";
import c from "./connections.module.css";

const allProjectsInput = { allProjects: true };
/** The list shows whole, once every read of it is in, so no row arrives over another; one that hangs is not waited on. */
const WHOLE_MS = 1_500;

type View =
  | { readonly kind: "list" }
  | { readonly kind: "add" }
  | { readonly kind: "custom"; readonly from: View }
  | { readonly kind: "server"; readonly key: string }
  | { readonly kind: "tailscale" }
  /** `from`: where it was opened, its row or Add. */
  | { readonly kind: "github"; readonly from: View }
  | { readonly kind: "app"; readonly id: string }
  | { readonly kind: "apps" | "agent"; readonly from: View }
  /** Google's step: the account it signs in again, or none to add one; `from`: where it was opened. */
  | { readonly kind: "google"; readonly server: string | undefined; readonly from: View };
const LIST: View = { kind: "list" };
/** From this many rows on, the list has a search field. */
const LONG = 9;
/** Up to this many, what else there is to connect fills the window under it. */
const SHORT = 2;

/** Where a list was left: its scroll, and the control that was pressed. */
interface Spot {
  readonly top: number;
  readonly key: string;
  readonly act: Act;
}

/** A row of the list, and what a search finds it by. */
interface Entry extends Findable {
  readonly group: typeof USES | typeof MESSAGES;
  readonly node: ReactNode;
}

type Dialogs =
  | { readonly kind: "signin"; readonly server: McpServer; readonly named?: Named | undefined; readonly label?: string }
  | { readonly kind: "another"; readonly entry: Named }
  | { readonly kind: "disconnect"; readonly server: McpServer; readonly label: string }
  | { readonly kind: "tailscale-off" };

/** A page in the list's place. */
interface Page {
  readonly title: string;
  readonly mark?: ReactNode;
  readonly screen: string;
  readonly body: ReactNode;
}

/** Fallback for hubs that predate `allProjects`: read each bot's own servers individually. */
function useFallbackOwn(bots: ReadonlyArray<Bot>, needed: boolean): McpServer[] {
  const reads = useToolQueries(
    "mcp_servers_get",
    needed ? bots.map((b) => ({ project: { machineId: b.machineId, projectId: b.projectId } })) : [],
  );
  return reads.flatMap((r) => r.data?.project ?? []);
}

/** Whether everything the list holds has been read, or has had its time; once it has, reading it again changes nothing. */
function useWhole(read: boolean): boolean {
  const [whole, setWhole] = useState(read);
  if (read && !whole) setWhole(true);
  useEffect(() => {
    if (whole) return;
    const t = setTimeout(() => setWhole(true), WHOLE_MS);
    return () => clearTimeout(t);
  }, [whole]);
  return read || whole;
}

/**
 * `inline`: the same list as a page's part (Settings › Workspace › Connections), in the page's column under its own
 * head, a page opening in the list's place with the way back above it; else the window over the app. `connect`: the
 * service a bot asked for in its chat: the window opens at connecting it, and closes once that is done or left.
 */
export function ConnectionsSheet({ onClose, inline = false, connect }: { onClose: () => void; inline?: boolean; connect?: Connect | undefined }) {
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
  // On Settings' page GitHub has its own part above this list.
  const github = useGithub(live && !inline, admin);
  const connector = useConnector(live);
  const tests = useTests();
  const [view, setView] = useState<View>(LIST);
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const [appDialog, setAppDialog] = useState<AppDialog | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState("");
  const begun = useRef(false);
  // A page takes the list's place at the list's own height; back from it, the list (or Add's page) is where it was, on
  // what was pressed, its search kept.
  const spots = useRef<{ list?: Spot | undefined; add?: Spot | undefined }>({});
  const [height, setHeight] = useState<number>();
  const bodyOf = () => sheet.current?.querySelector<HTMLElement>("[data-body]") ?? null;
  const leave = (spot: Omit<Spot, "top">) => {
    if (view.kind === "list" || view.kind === "add") spots.current[view.kind] = { top: bodyOf()?.scrollTop ?? 0, ...spot };
    if (view.kind === "list") setHeight(sheet.current?.offsetHeight);
  };
  const go = (to: View, key: string, act: Act) => {
    leave({ key, act });
    setView(to);
  };
  useLayoutEffect(() => {
    if (inline) return;
    const root = sheet.current;
    const from = view.kind === "list" || view.kind === "add" ? spots.current[view.kind] : undefined;
    if (root === null) return;
    if (from === undefined) {
      // The window has the keys, unless a field of it took them.
      if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
      return;
    }
    if (view.kind === "list") spots.current = {};
    else if (view.kind === "add") spots.current = { ...spots.current, add: undefined };
    const body = bodyOf();
    if (body !== null) body.scrollTop = from.top;
    const at = root.querySelector(`[data-key="${CSS.escape(from.key)}"]`) ?? root.querySelector("[data-key]");
    (at?.querySelector<HTMLElement>(`[data-act="${from.act}"]`) ?? at?.querySelector<HTMLElement>("[data-act]"))?.focus({ preventScroll: true });
  }, [view.kind, inline]);

  const arrived = useRef<string | null>(null);
  useEffect(() => {
    if (arrived.current === null || view.kind !== "list") return;
    const row = sheet.current?.querySelector(`li[data-key="${CSS.escape(arrived.current)}"]`);
    if (row == null) return;
    arrived.current = null;
    row.scrollIntoView({ block: "nearest" });
  }, [read.data, tailnet.state, view.kind]);

  const team = read.data?.global ?? [];
  const google = read.data?.google;
  // Stop waiting closes the dialog. The browser can still finish, so leave the hub's pending sign-in alone.
  const waitingFor = dialog?.kind === "signin" ? rowKey(dialog.server) : null;
  const forRow = (server: McpServer): McpServer =>
    server.oauth?.signingIn === true && rowKey(server) !== waitingFor && view.kind !== "google" ? { ...server, oauth: { ...server.oauth, signingIn: false } } : server;
  const googles = googleRows(team).filter((s) => s.oauth?.signedInAt !== undefined);
  const custom = customOf(team, own);
  const taken = [...team, ...own].map((s) => s.name);
  const state = tailnet.state;
  const tailscaleOn = state !== undefined && state.status !== "off";
  const apps = connector.data?.connections ?? [];
  const manage = connector.data?.canManage === true;

  const at: ServersAt = {
    team,
    bots,
    tests,
    tailnet,
    admin,
    several: google?.several === true,
    onOpen: (server, act) => go({ kind: "server", key: rowKey(server) }, rowKey(server), act),
    onSignIn: (server, act) => {
      if (server.provider !== undefined) return go({ kind: "google", server: server.oauth?.signedInAt === undefined ? undefined : server.name, from: view }, rowKey(server), act);
      const named = server.scope.kind === "global" ? namedOf(server) : undefined;
      setDialog({ kind: "signin", server, named, ...(named === undefined ? {} : { label: nameOfServer(server, team).label }) });
    },
    onAnother: (server, act) => {
      const entry = namedOf(server);
      if (server.provider !== undefined) go({ kind: "google", server: google?.several === true ? undefined : server.name, from: view }, rowKey(server), act);
      else if (entry !== undefined) setDialog({ kind: "another", entry });
    },
    onDisconnect: (server, label) => setDialog({ kind: "disconnect", server, label }),
  };

  const back = () => setView((v) => (v.kind === "google" || v.kind === "github" || v.kind === "custom" || v.kind === "apps" || v.kind === "agent" ? v.from : LIST));
  // Something new is in the list: there, its row in sight once it is read.
  const added = (key: string) => {
    arrived.current = key;
    if (view.kind === "add") spots.current.list = { top: spots.current.list?.top ?? 0, key, act: "open" };
    setView(LIST);
  };
  const pageOf = (): Page | null => {
    switch (view.kind) {
      case "list":
        return null;
      case "add":
        return { title: "Add a connection", screen: "add", body: <AddPage items={addables.items} problem={addables.problem} query={adding} alone={false} /> };
      case "custom":
        return { title: "Add a custom MCP", screen: "form", body: form(null, taken, bots) };
      case "google":
        return {
          title: CONNECT_STEP.title,
          mark: <GoogleMark />,
          screen: "google",
          body: <GoogleConnect rows={googlesOf(team)} server={view.server} several={google?.several} needsKey={google?.needsKey === true} admin={admin} onClose={connect === undefined ? back : onClose} />,
        };
      case "apps":
      case "agent":
        if (connector.data === undefined) return null;
        return view.kind === "apps"
          ? { title: "Connect Claude or ChatGPT", screen: "connector", body: <AppsStep list={connector.data} /> }
          : { title: "Connect your own agent", screen: "connector", body: <AgentStep list={connector.data} /> };
      case "app": {
        const connection = apps.find((x) => x.id === view.id);
        if (connection === undefined) return null;
        return { title: connection.name, mark: appMark(connection), screen: "item", body: <AppPage connection={connection} bots={bots} manage={manage} onDialog={setAppDialog} /> };
      }
      case "github":
        return github === null ? null : { title: "GitHub", mark: <GithubLogo />, screen: "github", body: <GithubPage /> };
      case "tailscale":
        return state?.status !== "connected"
          ? null
          : { title: "Tailscale", mark: <TailscaleMark />, screen: "item", body: <TailscalePage state={state} tailnet={tailnet} admin={admin} onDisconnect={() => setDialog({ kind: "tailscale-off" })} /> };
      case "server": {
        const server = [...team, ...own].find((s) => rowKey(s) === view.key);
        if (server === undefined) return null;
        const { name, mark } = nameOfServer(server, team);
        const plain = server.provider === undefined && (server.scope.kind === "project" || namedOf(server) === undefined);
        return plain ? { title: name, mark, screen: "form", body: form(server, taken, bots) } : { title: name, mark, screen: "item", body: <ServerPage server={forRow(server)} at={at} /> };
      }
    }
  };
  const form = (editing: McpServer | null, names: ReadonlyArray<string>, to: ReadonlyArray<Bot>) => (
    <CustomForm key={editing === null ? "add" : rowKey(editing)} editing={editing} taken={names} bots={to} tailnet={tailnet} admin={admin} onDone={back} />
  );
  const reading = live && (read.isPending || (github !== null && github.pending) || !tailnet.settled || (connectorShown(hub) && connector.isPending && connector.failureCount === 0));
  const whole = useWhole(!reading);
  const addables = useAddables({
    team,
    google: google?.available !== true ? "no" : googles.length === 0 ? "first" : google.several === true ? "another" : "no",
    tailnet,
    admin,
    connector: connector.data === undefined ? null : { manage },
    onGithub: github?.offers === true ? () => go({ kind: "github", from: view }, "add:github", "add") : undefined,
    onGoogle: () => go({ kind: "google", server: undefined, from: view }, "add:google", "add"),
    onSaved: (server, named) => {
      added(rowKey(server));
      setDialog({ kind: "signin", server, named });
    },
    onAnother: (entry) => setDialog({ kind: "another", entry }),
    onTailscale: () => added("tailscale"),
    onCustom: () => go({ kind: "custom", from: view }, "add:custom", "add"),
    onApps: () => go({ kind: "apps", from: view }, "add:apps", "add"),
    onAgent: () => go({ kind: "agent", from: view }, "add:agent", "add"),
  });
  // What a bot asked for: connected already but off, or not that bot's, its page; signed out, its sign-in; else a new one.
  const begin = useEffectEvent((service: Connect) => {
    const has = [...team, ...own].filter((s) => connectOf(s) === service);
    const on = has.find((s) => reaches(s) !== undefined);
    if (on !== undefined) setView({ kind: "server", key: rowKey(on) });
    else if (has[0] !== undefined) at.onSignIn(has[0], "open");
    else addables.items.find((i) => i.id === service)?.onAdd();
  });
  const known = read.data !== undefined;
  useLayoutEffect(() => {
    if (connect === undefined || !known || begun.current) return;
    begun.current = true;
    begin(connect);
  }, [connect, known]);
  const page = pageOf();
  // What it showed is gone (disconnected here or elsewhere): back to the list.
  if (view.kind !== "list" && page === null) setView(LIST);

  // What a git host needs is done on its card in Settings, over which the window closes.
  const fixHost = (app: HostApp) => {
    onClose();
    revealNext(`admin.${app.host}`);
    navigate({ id: "settings", tab: "hub.github" });
  };
  const serverEntry = (server: McpServer): Entry => {
    const { name, account } = nameOfServer(server, team);
    return { group: USES, words: [name, account, server.name, server.provider === undefined ? namedOf(server)?.what : GOOGLE_APPS], node: <ServerRow key={rowKey(server)} server={forRow(server)} at={at} /> };
  };
  const listed: Entry[] = [
    ...googles.map(serverEntry),
    ...NAMED.flatMap((entry) => accountsOf(entry, team)).map(serverEntry),
    ...(state === undefined || !tailscaleOn
      ? []
      : [
          {
            group: USES,
            words: ["Tailscale", state.tailnet],
            node: <TailscaleRow key="tailscale" state={state} tailnet={tailnet} admin={admin} onOpen={() => go({ kind: "tailscale" }, "tailscale", "open")} onDisconnect={() => setDialog({ kind: "tailscale-off" })} />,
          } as const,
        ]),
    ...(inline ? [] : hostApps.map((app): Entry => ({ group: USES, words: [app.name, app.account], node: <HostAppRow key={app.host} app={app} onFix={admin ? () => fixHost(app) : undefined} /> }))),
    ...custom.map(serverEntry),
    ...(connector.error !== null && connectorShown(hub)
      ? [
          {
            group: MESSAGES,
            words: [],
            node: <Row key="connector" id="connector" mark={null} name="Couldn't read this list" trouble={{ text: connector.error.message, tone: "danger" }} fix={{ label: "Try again", busy: connector.isFetching, onClick: () => void connector.refetch() }} />,
          } as const,
        ]
      : apps.map(
          (connection): Entry => ({
            group: MESSAGES,
            words: [connection.name],
            node: <AppRow key={connection.id} connection={connection} bots={bots} manage={manage} onOpen={() => go({ kind: "app", id: connection.id }, connection.id, "open")} onDialog={setAppDialog} />,
          }),
        )),
  ];
  // GitHub is always in the list, connected or not, unless there is no list yet: then it is the first thing to add.
  const githubRow = github !== null && !github.pending && (listed.length > 0 || !github.offers);
  const entries: Entry[] = githubRow
    ? [{ group: USES, words: ["GitHub", github.account], node: <GithubRow key="github" github={github} onOpen={admin ? () => go({ kind: "github", from: LIST }, "github", "open") : undefined} /> }, ...listed]
    : listed;
  const ready = read.data !== undefined && whole;
  const alone = ready && entries.length === 0;
  const searches = entries.length >= LONG;
  const typed = searches ? query.trim() : "";
  const shown = found(entries, typed);
  // A search of the list goes on in what there is to add; what is in neither is added by its address.
  const hits = found(addables.items, typed);
  const toAdd = hits.length > 0 || shown.length > 0 ? hits : addables.items.filter((i) => i.id === "custom");
  const tiles = typed !== "" ? toAdd : entries.length > SHORT ? [] : addables.items.filter((i) => i.again !== true && i.group !== DEVELOPERS && (i.id !== "github" || !githubRow)).slice(0, 9);
  // Settings' own page alone says where services send a sign-in back.
  const returns =
    inline && admin && signIns.state !== undefined ? (
      <Section title="When a service asks you to sign in">
        <SignInRow signIns={signIns} />
      </Section>
    ) : null;
  const openAdd = () => {
    setAdding("");
    go({ kind: "add" }, "add", "add");
  };
  // The window keeps its height while a search shortens what it shows.
  const search = (to: string, was: string, set: (query: string) => void) => {
    if (was === "" && view.kind !== "add") setHeight(sheet.current?.offsetHeight);
    set(to);
  };
  // The one field of the window's head: the list's, or what there is to add's.
  const adds = view.kind === "add" || (alone && addables.items.length > LONG);
  const field =
    adds ? (
      <Find key="add" label="Search services" value={adding} onChange={(q) => search(q, adding, setAdding)} focus={view.kind === "add"} inline={inline} />
    ) : ready && searches && view.kind === "list" ? (
      <Find key="list" label="Search connections" value={query} onChange={(q) => search(q, query, setQuery)} focus={!inline} inline={inline} />
    ) : null;
  const addButton =
    ready && !alone && view.kind === "list" ? (
      <span className={c.addButton} data-key="add">
        <Button data-act="add" icon={<Plus aria-hidden />} onClick={openAdd}>
          Add
        </Button>
      </span>
    ) : null;
  const list =
    read.data === undefined ? (
      <Unread error={read.error} live={live} onRetry={() => void read.refetch()} />
    ) : !whole ? (
      <div className={c.body} />
    ) : alone ? (
      <>
        <AddPage items={addables.items} problem={addables.problem} query={adds ? adding : ""} alone />
        {returns}
      </>
    ) : (
      <>
        <div className={`${c.body} ${c.list}`} data-body="">
          {shown.length > 0 ? null : (
            <p className={c.nothing} role="status">
              Nothing connected is called “{typed}”.
            </p>
          )}
          {[USES, MESSAGES].map((group) => {
            const rows = shown.filter((e) => e.group === group);
            return rows.length === 0 ? null : (
              <Section key={group} title={group} aside={inline && rows[0] === shown[0] ? addButton : null}>
                {rows.map((e) => e.node)}
              </Section>
            );
          })}
          <More title={typed !== "" ? "Add" : "More to connect"} items={tiles} problem={addables.problem} />
          {returns}
        </div>
        {/* A service a chat asked for needn't be among the tiles. */}
        {addables.problem === null || tiles.some((i) => i.id === addables.problem?.id) ? null : <WentWrong problem={addables.problem} />}
      </>
    );
  // From the search field or a row, ↑ and ↓ go to the nearest row; Enter in the field presses the first.
  const onKeys = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    const typing = target.matches("input[type='search']");
    const root = e.currentTarget;
    if (!typing && !target.matches("[data-act='open'], [data-act='add']")) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = nextAt(root, target.closest("li") ?? target, e.key === "ArrowDown");
      (next ?? (e.key === "ArrowUp" ? root.querySelector<HTMLElement>("input[type='search']") : null))?.focus();
    } else if (e.key === "Enter" && typing && (target as HTMLInputElement).value.trim() !== "") {
      e.preventDefault();
      root.querySelector<HTMLElement>("[data-body] :is([data-act='open'], [data-act='add'])")?.click();
    }
  };
  const dialogs = (
    <>
      {dialog?.kind === "signin" ? (
        <SignInDialog server={dialog.server} named={dialog.named} label={dialog.label} onClose={() => (setDialog(null), connect === undefined ? undefined : onClose())} onSignedIn={() => void tests.run(dialog.server)} />
      ) : null}
      {dialog?.kind === "another" ? (
        <AnotherAccount entry={dialog.entry} taken={taken} onClose={() => setDialog(null)} onSaved={(server) => setDialog({ kind: "signin", server, named: dialog.entry, label: server.name })} />
      ) : null}
      {dialog?.kind === "disconnect" ? <Disconnect server={dialog.server} label={dialog.label} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "tailscale-off" && state !== undefined ? <TailscaleOff state={state} tailnet={tailnet} onClose={() => setDialog(null)} /> : null}
      <AppDialogs dialog={appDialog} onClose={() => setAppDialog(null)} />
    </>
  );
  // On Settings' page, an item or a form is its own page in the list's place (ListDetail.tsx), with the way back.
  if (inline)
    return (
      <div className={c.inline} data-screen="settings.hub.connections">
        {view.kind === "list" ? field : null}
        {list}
        <ListDetail
          back="Connections"
          onBack={back}
          detail={
            page === null
              ? null
              : {
                  title: page.title,
                  ...(page.mark === undefined ? {} : { icon: page.mark }),
                  screen: `settings.hub.connections.${page.screen}`,
                  children: (
                    <SettingsSection bare>
                      <div className={c.inline}>
                        {view.kind === "add" ? field : null}
                        {page.body}
                      </div>
                    </SettingsSection>
                  ),
                }
          }
        />
        {dialogs}
      </div>
    );
  return (
    <D.Root open onOpenChange={(o) => !o && dialog === null && appDialog === null && onClose()}>
      <D.Portal>
        <D.Overlay className={c.scrim} />
        <D.Content
          ref={sheet}
          className={c.sheet}
          style={page === null && (adds ? adding : query) === "" ? undefined : { minHeight: height }}
          {...(page !== null ? { "data-screen": `connections.${page.screen}` } : read.data === undefined || !whole ? {} : { "data-screen": "connections" })}
          aria-describedby={undefined}
          // The window itself takes focus as it opens, not its × (a ring on it at rest): Tab goes on from there.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
          onKeyDown={onKeys}
          onEscapeKeyDown={(e) => {
            if (field !== null && document.activeElement?.matches("input[type='search']") === true && (adds ? adding : query) !== "") {
              e.preventDefault();
              return adds ? setAdding("") : setQuery("");
            }
            if (page === null || connect !== undefined) return;
            e.preventDefault();
            back();
          }}
        >
          <header className={c.head}>
            {page === null ? null : (
              <Button variant="quiet" iconOnly aria-label={"from" in view && view.from.kind === "add" ? "Back to what you can add" : "Back to Connections"} title="Back" className={c.back} onClick={back}>
                <ArrowLeft aria-hidden />
              </Button>
            )}
            {page?.mark === undefined ? null : <span className={c.lead}>{page.mark}</span>}
            <D.Title className={c.title}>{page?.title ?? "Connections"}</D.Title>
            {field}
            {addButton}
            <D.Close asChild>
              <Button variant="quiet" iconOnly aria-label="Close" title="Close" className={c.close}>
                <X aria-hidden />
              </Button>
            </D.Close>
          </header>
          {page?.body ?? list}
          {dialogs}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

function Section({ title, aside = null, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className={c.group}>
      {aside}
      <h3 className={c.section}>{title}</h3>
      <ul className={c.rows} aria-label={title}>
        {children}
      </ul>
    </section>
  );
}

/** Before the first read is in: nothing, or why there is none. */
function Unread({ error, live, onRetry }: { error: unknown; live: boolean; onRetry: () => void }) {
  return (
    <div className={`${c.body} ${c.unread}`}>
      {!live ? (
        <span role="status">Waiting for the workspace…</span>
      ) : error === null ? null : (
        <>
          <span role="alert">{errorText(error)}</span>
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        </>
      )}
    </div>
  );
}

/**
 * Where services send a sign-in back, an admin's: the workspace's https address once it has one; else fleetd's return
 * page with its switch, and the one-click https address (SignInAddress.tsx).
 */
function SignInRow({ signIns }: { signIns: ReturnType<typeof useSignIns> }) {
  const { state, busy, problem } = signIns;
  if (state === undefined) return null;
  const mark = <LockKeyhole aria-hidden />;
  if (state.https !== undefined) return <Row id="sign-ins" mark={mark} name={`Come back through ${hostOfHttps(state.https)}`} data={{ "data-sign-ins": "https" }} />;
  const https = { label: "Give the workspace an https address", onSelect: () => void signIns.addHttps() };
  const trouble = problem !== null ? ({ text: problem, tone: "danger" } as const) : state.returnPage ? null : ({ text: "Services that need https can't sign in.", tone: "warning" } as const);
  return (
    <Row
      id="sign-ins"
      mark={mark}
      name="Come back through fleetd.dev"
      about="Services like Notion send you back only to an https address. This page at fleetd.dev passes you on to your workspace."
      word={busy === "https" ? "Getting an https address…" : null}
      busy={busy === "https"}
      trouble={trouble}
      toggle={{ on: state.returnPage, busy: busy !== null, onChange: signIns.setReturnPage }}
      menu={{ label: "Sign-in return page", groups: [[https]] }}
      data={{ "data-sign-ins": state.returnPage ? "return-page" : "off" }}
    />
  );
}
