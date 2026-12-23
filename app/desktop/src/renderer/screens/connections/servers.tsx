// The services bots use, as Connections shows them: Google's accounts, Paper's and Notion's, and any other MCP server.
// Each is a row that says nothing while it works (its switch says it is on), and opens its own page: whose account it
// is, how it stands with Test, whether bots have it, which bots, another account, Disconnect. A custom server's page is
// its form (CustomForm.tsx).
import type { ReactNode } from "react";
import type { HostApp, McpServer, TailnetState } from "../../../shared/contracts";
import { Button, StateGlyph, Toggle, Truncate } from "../../ui";
import { cardOf } from "../gitHosts/model";
import { accountLabel, namedOf } from "../settings/namedServers";
import { canConnect, MACHINES_URL } from "../settings/tailscaleModel";
import type { Tailnet } from "../settings/Tailscale";
import { BotsPicker } from "./BotsPicker";
import { GOOGLE_APPS, googleRow, googleTestLine } from "./google";
import { GoogleMark, Mark, Monogram, TailscaleMark } from "./marks";
import { botsText, googleLabel, onlyText, testLine, toggleBot, usedBy, whereOf } from "./model";
import { Fact, Row, Trouble, type Act, type Has, type MenuAct } from "./rows";
import { standOf, tailscaleStand, throughTailscale, type Fix } from "./stand";
import { rowKey, useChange, useMachineName, type Bot, type Tests } from "./work";
import c from "./connections.module.css";

/** What a row and a page need beside their server, and where each of their actions goes. */
export interface ServersAt {
  readonly team: ReadonlyArray<McpServer>;
  readonly bots: ReadonlyArray<Bot>;
  readonly tests: Tests;
  readonly tailnet: Tailnet;
  readonly admin: boolean;
  /** Whether the hub keeps more than one Google account. */
  readonly several: boolean;
  readonly onOpen: (server: McpServer, act: Act) => void;
  /** Signs it in: Google through its own step, any other in a dialog. */
  readonly onSignIn: (server: McpServer, act: Act) => void;
  readonly onAnother: (server: McpServer, act: Act) => void;
  readonly onDisconnect: (server: McpServer, label: string) => void;
}

/** What a server is called: the service with whose account it is, or its own name. */
export function nameOfServer(server: McpServer, team: ReadonlyArray<McpServer>): { name: string; account?: string; label: string; mark: ReactNode } {
  if (server.provider !== undefined) {
    const account = server.oauth?.account;
    return { name: "Google", ...(account === undefined ? {} : { account }), label: googleLabel(server, team), mark: <GoogleMark /> };
  }
  const entry = server.scope.kind === "global" ? namedOf(server) : undefined;
  if (entry === undefined) return { name: server.name, label: server.name, mark: <Monogram name={server.name} /> };
  const label = accountLabel(entry, server, team);
  return { name: entry.label, ...(label.toLowerCase() === entry.label.toLowerCase() ? {} : { account: label }), label, mark: <Mark entry={entry} /> };
}

/** The bots that alone have it; none while every bot does. */
const hasOf = (server: McpServer, bots: ReadonlyArray<Bot>): Has | null => {
  const text = onlyText(server, bots);
  return text === null ? null : { text, bots: bots.filter((b) => usedBy(server, b)) };
};

/** Whether another account of the same service can be added beside it. */
const another = (server: McpServer, at: ServersAt): "add" | "swap" | null => {
  if (server.provider !== undefined) return at.several ? "add" : "swap";
  return server.scope.kind === "global" && namedOf(server) !== undefined ? "add" : null;
};
const ANOTHER = { add: "Add another account", swap: "Use another account" } as const;

/** A server's stand and what changes it, for its row and its page alike. */
function useServer(server: McpServer, at: ServersAt) {
  const change = useChange(server);
  const machine = useMachineName();
  const tested = at.tests.of(server);
  const stand = standOf(server, { bots: at.bots, tested, problem: change.problem, machine, tailnet: at.tailnet.state, admin: at.admin });
  const test = () => void at.tests.run(server);
  const fix = (f: Fix, act: Act) => {
    if (f.kind === "signin") at.onSignIn(server, act);
    else if (f.kind === "test") test();
    else if (f.kind === "tailscale") at.tailnet.connect();
    else at.onOpen(server, act);
  };
  return { change, stand, test, tested, fix, machine };
}

export function ServerRow({ server, at }: { server: McpServer; at: ServersAt }) {
  const { change, stand, test, fix } = useServer(server, at);
  const { name, account, label, mark } = nameOfServer(server, at.team);
  const more = another(server, at);
  const custom = server.provider === undefined && more === null;
  const acts: MenuAct[] = [
    ...(stand.on === true || (custom && stand.on === false) ? [{ label: "Test", onSelect: test }] : []),
    ...(server.scope.kind === "global" && !custom ? [{ label: "Choose bots", onSelect: () => at.onOpen(server, "menu") }] : []),
    ...(custom ? [{ label: "Edit", onSelect: () => at.onOpen(server, "menu") }] : []),
    // Waiting on a sign-in it has no switch: here it can still be turned off.
    ...(stand.on === null ? [{ label: "Turn off", onSelect: () => change.turn(false) }] : []),
    ...(more === null || (more === "swap" && stand.on === false) ? [] : [{ label: ANOTHER[more], onSelect: () => at.onAnother(server, "menu") }]),
  ];
  const f = stand.fix;
  return (
    <Row
      id={rowKey(server)}
      mark={mark}
      name={name}
      account={account}
      has={hasOf(server, at.bots)}
      word={stand.word}
      busy={stand.busy}
      trouble={stand.trouble}
      fix={f === null ? null : { label: f.kind === "tailscale" && at.tailnet.busy ? "Connecting…" : f.label, busy: f.kind === "tailscale" && at.tailnet.busy, onClick: () => fix(f, "fix") }}
      onOpen={() => at.onOpen(server, "open")}
      toggle={stand.on === null ? null : { on: stand.on, busy: change.busy, onChange: change.turn }}
      menu={{ label, groups: [acts, [{ label: "Disconnect", danger: true, onSelect: () => at.onDisconnect(server, label) }]] }}
      data={
        server.provider !== undefined
          ? { "data-named": "google", "data-state": googleRow(server).kind, "data-account": server.name }
          : custom
            ? { "data-custom": server.name, ...(throughTailscale(server, at.tests.of(server)) ? { "data-tailnet": "" } : {}) }
            : { "data-named": namedOf(server)?.id ?? "", "data-state": stand.on === null ? "signin" : stand.on ? "connected" : "off", "data-account": server.name }
      }
    />
  );
}

/** An account's own page: Google's, Paper's or Notion's. */
export function ServerPage({ server, at }: { server: McpServer; at: ServersAt }) {
  const { change, stand, test, tested, fix, machine } = useServer(server, at);
  const { account, label } = nameOfServer(server, at.team);
  const google = server.provider !== undefined;
  const more = another(server, at);
  const f = stand.fix;
  const works =
    tested === undefined || tested === "testing" || "error" in tested ? "Connected" : google ? googleTestLine(tested).text : testLine(tested, machine(tested.machineId), server).text;
  return (
    <>
      <div className={c.body}>
        {account === undefined ? null : (
          <Fact label="Account">
            <Truncate>{account}</Truncate>
          </Fact>
        )}
        {google ? <Fact label="Covers">{GOOGLE_APPS}</Fact> : (
          <Fact label="Address">
            <Truncate className={c.address}>{whereOf(server)}</Truncate>
          </Fact>
        )}
        <Fact
          label="Status"
          end={
            f !== null ? (
              <Button size="sm" onClick={() => fix(f, "open")}>
                {f.label}
              </Button>
            ) : stand.on === true ? (
              <Button size="sm" disabled={stand.busy === true} onClick={test}>
                Test
              </Button>
            ) : null
          }
        >
          {stand.trouble !== null ? (
            <Trouble trouble={stand.trouble} wrap />
          ) : stand.busy === true ? (
            <span className={c.word} role="status">
              <StateGlyph state="working" size="sm" />
              {stand.word}
            </span>
          ) : (
            <span role="status">{stand.on === false ? "Turned off" : works}</span>
          )}
        </Fact>
        <Fact label="Bots can use it" end={<Toggle aria-label={`${label} on`} checked={server.enabled} disabled={change.busy} onCheckedChange={change.turn} />} />
        <Fact
          label="Which bots"
          end={
            <BotsPicker
              text={botsText(server, at.bots)}
              every={server.projects === undefined}
              bots={at.bots}
              has={(b) => usedBy(server, b)}
              onEvery={() => change.give(server.projects === undefined ? [] : undefined)}
              onToggle={(b) => change.give(toggleBot(server.projects, b, at.bots))}
            />
          }
        />
      </div>
      <footer className={c.foot}>
        <Button variant="ghost" className={c.leave} onClick={() => at.onDisconnect(server, label)}>
          Disconnect
        </Button>
        {more === null ? null : <Button onClick={() => at.onAnother(server, "open")}>{ANOTHER[more]}</Button>}
      </footer>
    </>
  );
}

const open = (url: string): void => void window.fleetd.openExternal(url);

/** What Tailscale waits on the person for, as a button; an admin's. */
const tailscaleFix = (state: TailnetState, tailnet: Tailnet, admin: boolean): { label: string; busy?: boolean; onClick: () => void } | null => {
  if (!admin) return null;
  if (state.status === "login" && state.loginUrl !== undefined) return { label: "Open sign-in", onClick: () => open(state.loginUrl ?? "") };
  if (state.status === "approve") return { label: "Open Tailscale", onClick: () => open(MACHINES_URL) };
  if (state.status === "failed" && canConnect(state)) return { label: tailnet.busy ? "Connecting…" : "Connect again", busy: tailnet.busy, onClick: tailnet.connect };
  return null;
};

/** Tailscale, once connecting: the network bots reach private servers through. An admin's to change. */
export function TailscaleRow({ state, tailnet, admin, onOpen, onDisconnect }: { state: TailnetState; tailnet: Tailnet; admin: boolean; onOpen: () => void; onDisconnect: () => void }) {
  const stand = tailscaleStand(state, admin, tailnet.problem);
  const connected = state.status === "connected";
  return (
    <Row
      id="tailscale"
      mark={<TailscaleMark />}
      name="Tailscale"
      account={state.tailnet}
      word={stand.word}
      busy={stand.busy}
      trouble={stand.trouble}
      fix={tailscaleFix(state, tailnet, admin)}
      onOpen={connected ? onOpen : undefined}
      menu={admin && connected ? { label: "Tailscale", groups: [[{ label: "Disconnect", danger: true, onSelect: onDisconnect }]] } : null}
      data={{ "data-tailscale": state.status }}
    />
  );
}

export function TailscalePage({ state, tailnet, admin, onDisconnect }: { state: TailnetState; tailnet: Tailnet; admin: boolean; onDisconnect: () => void }) {
  const stand = tailscaleStand(state, admin, tailnet.problem);
  return (
    <>
      <div className={c.body}>
        {state.tailnet === undefined ? null : (
          <Fact label="Network">
            <Truncate>{state.tailnet}</Truncate>
          </Fact>
        )}
        {state.device === undefined ? null : (
          <Fact label="Joined as">
            <Truncate>{state.device}</Truncate>
          </Fact>
        )}
        <Fact label="Status">{stand.trouble === null ? "Connected" : <Trouble trouble={stand.trouble} wrap />}</Fact>
      </div>
      {admin ? (
        <footer className={c.foot}>
          <Button variant="ghost" className={c.leave} onClick={onDisconnect}>
            Disconnect
          </Button>
        </footer>
      ) : null}
    </>
  );
}

/** GitCafe or Origin, once the workspace has an app there: for everyone to see. `onFix`: an admin's way to its card in Settings, where it changes. */
export function HostAppRow({ app, onFix }: { app: HostApp; onFix: (() => void) | undefined }) {
  const card = cardOf(app.host, app);
  return (
    <Row
      id={app.host}
      mark={<Monogram name={app.name} />}
      name={app.name}
      account={app.account}
      trouble={card.needs === undefined ? null : { text: card.needs, tone: "warning" }}
      fix={card.needs === undefined || onFix === undefined ? null : { label: "Fix", onClick: onFix }}
      data={{ "data-git-host": app.host }}
    />
  );
}
