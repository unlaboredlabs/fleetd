// What can message the bots from outside, on a fleetd cloud workspace only (the Agent connector, shared/connector.ts):
// "Can message your bots" in Connections, since these come into fleetd where the rest are what the bots use. Two tiles
// add one: "Claude or ChatGPT" (the workspace's MCP address, where each app takes it, Claude Code's command) and "Your
// own agent" (a setup prompt to paste, or a key). Each app signed in and each key is a row (when it was last used, and
// its webhook when that fails) that opens its page: its bots, Can send work or Read only, its webhook (an address
// fleetd tells when there is news, its signing secret shown once, Test) and Disconnect. A key, a
// setup prompt and a secret live only in the dialog that made them: the list never holds one. Owners and admins
// change them (the workspace says `canManage`); members see the list and the address.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { PairFailure } from "../../../shared/pairing";
import {
  accessWord,
  botsWord,
  claudeCodeCommand,
  CONNECTOR_STEPS,
  hasBot,
  mayUntick,
  toggledBots,
  usedWord,
  webhookTrouble,
  type Connection,
  type ConnectorAccess,
  type ConnectorAnswer,
  type ConnectorBot,
  type ConnectorList,
  type ConnectorRequest,
} from "../../../shared/connector";
import { useHub } from "../../src/data/react";
import { Button, copyText, cx, Dialog, Field, Input, Segmented, Textarea, Truncate } from "../../ui";
import { useNow } from "../live/clock";
import { BotsPicker } from "./BotsPicker";
import { AppMark, Monogram } from "./marks";
import { Fact, Row, Trouble } from "./rows";
import { Problem } from "./SignIn";
import { appStand } from "./stand";
import type { Bot } from "./work";
import c from "./connections.module.css";

const said = (f: PairFailure): string => (f.fix === undefined ? f.message : `${f.message} ${f.fix}`);

export const connectorKey = (hub: string) => ["cloud_connector", hub] as const;

/** Whether a workspace has the Agent connector: fleetd cloud's only. A self-hosted hub shows and asks nothing. */
export const connectorShown = (hub: { readonly cloud?: boolean | undefined }): boolean => hub.cloud === true;

/** One call to the workspace; its refusal thrown in its words. */
function useConnectorCall() {
  const hub = useHub().id;
  const client = useQueryClient();
  return async <R extends ConnectorRequest>(request: R): Promise<Extract<ConnectorAnswer, { op: R["op"] }>> => {
    const out = await window.fleetd.cloud.connector(hub, request);
    if (!out.ok) throw new Error(said(out.failure));
    // What changed shows in the list as the workspace keeps it: the answer's connection, else a read again.
    const a = out.answer;
    if (a.op === "change" || a.op === "webhook") {
      client.setQueryData<ConnectorList>(connectorKey(hub), (l) => (l === undefined ? l : { ...l, connections: l.connections.map((x) => (x.id === a.connection.id ? a.connection : x)) }));
    } else if (a.op !== "list" && a.op !== "test") {
      void client.invalidateQueries({ queryKey: connectorKey(hub) });
    }
    return a as Extract<ConnectorAnswer, { op: R["op"] }>;
  };
}

/** The connector's address and connections, read while the sheet is open on a cloud workspace. */
export function useConnector(enabled: boolean) {
  const hub = useHub();
  return useQuery({
    queryKey: connectorKey(hub.id),
    enabled: enabled && connectorShown(hub),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<ConnectorList> => {
      const out = await window.fleetd.cloud.connector(hub.id, { op: "list" });
      if (!out.ok) throw new Error(said(out.failure));
      if (out.answer.op !== "list") throw new Error("The workspace answered in a way this app doesn't read.");
      return out.answer.list;
    },
  });
}

/** Whether an outside app or agent has a mark of its own: its name as it signs in ("Claude", "ChatGPT"). */
export const appMark = (conn: Connection) => (conn.via === "oauth" ? <AppMark name={conn.name} /> : <Monogram name={conn.name} />);

const titleIn = (bots: ReadonlyArray<Bot>) => (b: ConnectorBot) => bots.find((x) => x.machineId === b.machineId && x.projectId === b.projectId)?.title;

export type AppDialog = { readonly kind: "webhook" | "disconnect"; readonly connection: Connection };

/** An app signed in to the workspace, or a key made for an agent or a script: when it was last used, and what fails. */
export function AppRow({ connection: conn, bots, manage, onOpen, onDialog }: { connection: Connection; bots: ReadonlyArray<Bot>; manage: boolean; onOpen: () => void; onDialog: (d: AppDialog) => void }) {
  const now = useNow(true, 60_000);
  const { trouble, fix } = appStand(conn);
  const webhook = () => onDialog({ kind: "webhook", connection: conn });
  return (
    <Row
      id={conn.id}
      mark={appMark(conn)}
      name={conn.name}
      account={conn.access === "read" ? "Read only" : undefined}
      has={conn.bots === null ? null : { text: `Only ${botsWord(conn, titleIn(bots))}`, bots: bots.filter((b) => hasBot(conn, b)) }}
      word={usedWord(conn, now)}
      trouble={trouble}
      fix={fix === null || !manage ? null : { label: fix.label, onClick: webhook }}
      onOpen={onOpen}
      menu={
        !manage
          ? null
          : {
              label: conn.name,
              groups: [
                [
                  { label: "Choose bots", onSelect: onOpen },
                  { label: conn.webhook === null ? "Add a webhook" : "Webhook", onSelect: webhook },
                ],
                [{ label: "Disconnect", danger: true, onSelect: () => onDialog({ kind: "disconnect", connection: conn }) }],
              ],
            }
      }
      data={{ "data-connection": conn.id, "data-via": conn.via }}
    />
  );
}

const ACCESS = [
  { value: "send", label: "Can send work" },
  { value: "read", label: "Read only" },
] as const;

/** An app's or key's own page: which bots it reaches, what it may do, its webhook, and Disconnect. */
export function AppPage({ connection: conn, bots, manage, onDialog }: { connection: Connection; bots: ReadonlyArray<Bot>; manage: boolean; onDialog: (d: AppDialog) => void }) {
  const call = useConnectorCall();
  const now = useNow(true, 60_000);
  const [problem, setProblem] = useState<string | null>(null);
  const change = (request: ConnectorRequest) => {
    setProblem(null);
    call(request).catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)));
  };
  const { trouble } = appStand(conn);
  const reach = botsWord(conn, titleIn(bots));
  const webhook = () => onDialog({ kind: "webhook", connection: conn });
  return (
    <>
      <div className={c.body}>
        <Fact label="Signs in with">{conn.via === "key" ? "A key made here" : "A fleetd account"}</Fact>
        <Fact label="Last used">{usedWord(conn, now).replace(/^Used /u, "")}</Fact>
        <Fact
          label="Bots"
          end={
            manage ? (
              <BotsPicker
                text={reach}
                every={conn.bots === null}
                bots={bots}
                has={(b) => hasBot(conn, b)}
                // A connection reaches at least one bot: the last one stays, and every bot narrows by unticking.
                may={(b) => !hasBot(conn, b) || mayUntick(conn, b, bots)}
                onEvery={conn.bots === null ? undefined : () => change({ op: "change", id: conn.id, bots: null })}
                onToggle={(b) => change({ op: "change", id: conn.id, bots: toggledBots(conn, b, bots) })}
              />
            ) : null
          }
        >
          {manage ? null : reach}
        </Fact>
        <Fact label="Access" end={manage ? <Segmented label="Access" options={ACCESS} value={conn.access} onChange={(access: ConnectorAccess) => change({ op: "change", id: conn.id, access })} /> : null}>
          {manage ? null : accessWord(conn.access)}
        </Fact>
        <Fact
          label="Webhook"
          end={
            manage ? (
              <Button size="sm" onClick={webhook}>
                {conn.webhook === null ? "Add" : trouble === null ? "Change" : "Fix"}
              </Button>
            ) : null
          }
        >
          {conn.webhook === null ? <span className={c.none}>None</span> : <Truncate className={c.address}>{conn.webhook.url}</Truncate>}
          {trouble === null ? null : <Trouble trouble={trouble} wrap />}
        </Fact>
        <Problem text={problem} />
      </div>
      {manage ? (
        <footer className={c.foot}>
          <Button variant="ghost" className={c.leave} onClick={() => onDialog({ kind: "disconnect", connection: conn })}>
            Disconnect
          </Button>
        </footer>
      ) : null}
    </>
  );
}

/** The dialogs an app's row and page open. */
export function AppDialogs({ dialog, onClose }: { dialog: AppDialog | null; onClose: () => void }) {
  if (dialog === null) return null;
  return dialog.kind === "webhook" ? <Webhook connection={dialog.connection} onClose={onClose} /> : <Disconnect connection={dialog.connection} onClose={onClose} />;
}

/** A value to copy: read only, in mono, Copy beside it. */
function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={c.value}>
      <Input mono readOnly aria-label={label} value={value} onFocus={(e) => e.currentTarget.select()} />
      <Button size="md" onClick={() => void copyText(value).then(setCopied)} onBlur={() => setCopied(false)}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/** Claude, ChatGPT, Grok or Claude Code: the workspace's address, and where each takes it. */
export function AppsStep({ list }: { list: ConnectorList }) {
  return (
    <div className={cx(c.body, c.form)}>
      <Field label="Address">
        <CopyLine label="Address" value={list.address} />
      </Field>
      <div className={c.stack}>
        <span className={c.fieldLabel}>Paste it in your app, then sign in</span>
        <ul className={c.steps}>
          {CONNECTOR_STEPS.map((s) => (
            <li key={s.app}>
              <span className={c.lead} aria-hidden>
                <AppMark name={s.app} />
              </span>
              <span className={c.stepApp}>{s.app}</span>
              <span className={c.stepText}>{s.steps.replace(/\. Paste the address, then sign in\.$/u, "")}</span>
            </li>
          ))}
        </ul>
      </div>
      <Field label="Claude Code" description="Run it in a terminal, then /mcp in Claude Code to sign in.">
        <CopyLine label="Claude Code command" value={claudeCodeCommand(list.address)} />
      </Field>
    </div>
  );
}

/** An agent or script of the person's own: a prompt that sets it up, or a key; both made in a dialog, shown once. */
export function AgentStep({ list }: { list: ConnectorList }) {
  const [making, setMaking] = useState<"key" | "prompt" | null>(null);
  return (
    <div className={cx(c.body, c.form)}>
      <Field label="Address">
        <CopyLine label="Address" value={list.address} />
      </Field>
      <div className={c.ways}>
        <div className={c.way}>
          <span className={c.name}>Setup prompt</span>
          <span className={c.wayText}>Paste it to an agent like Hermes or Grok Bot. It sets itself up and hears back.</span>
          <Button variant="primary" onClick={() => setMaking("prompt")}>
            Copy setup prompt
          </Button>
        </div>
        <div className={c.way}>
          <span className={c.name}>Key</span>
          <span className={c.wayText}>For a script, or an agent you set up by hand.</span>
          <Button onClick={() => setMaking("key")}>Make a key</Button>
        </div>
      </div>
      {making === null ? null : <Make what={making} address={list.address} onClose={() => setMaking(null)} />}
    </div>
  );
}

/**
 * Makes a connection with a key: named, every bot, Can send work (narrowed after on its row). The key, or the setup
 * prompt holding it, is shown here once and copied; closing forgets it.
 */
function Make({ what, address, onClose }: { what: "key" | "prompt"; address: string; onClose: () => void }) {
  const call = useConnectorCall();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [made, setMade] = useState<{ name: string; key: string; prompt: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const make = () => {
    const n = name.trim();
    if (n === "") return setProblem("Give it a name, as its messages show in your bots' chats.");
    setBusy(true);
    setProblem(null);
    call({ op: "make", name: n, access: "send", bots: null }).then(
      (a) => {
        setBusy(false);
        setMade({ name: a.connection.name, key: a.key, prompt: a.prompt });
        if (what === "prompt" && a.prompt !== "") void copyText(a.prompt).then((ok) => setCopied(ok ? "prompt" : null));
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(e instanceof Error ? e.message : String(e));
      },
    );
  };
  const copy = (which: string, value: string) => void copyText(value).then((ok) => setCopied(ok ? which : null));
  if (made !== null) {
    const showPrompt = what === "prompt" && made.prompt !== "";
    return (
      <Dialog
        open
        wide="medium"
        onOpenChange={(o) => !o && onClose()}
        title={showPrompt ? `Setup prompt for ${made.name}` : `Key for ${made.name}`}
        description="Shown only now: copy it. Disconnect it in Connections to stop it."
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className={c.stack} data-made={what}>
          {showPrompt ? (
            <>
              <Textarea readOnly mono aria-label="Setup prompt" value={made.prompt} minRows={6} maxRows={14} />
              <div className={c.buttons}>
                <Button onClick={() => copy("prompt", made.prompt)}>{copied === "prompt" ? "Copied" : "Copy prompt"}</Button>
              </div>
            </>
          ) : (
            <>
              <Field label="Key">
                <div className={c.value}>
                  <Input mono readOnly aria-label="Key" value={made.key} onFocus={(e) => e.currentTarget.select()} />
                  <Button size="md" onClick={() => copy("key", made.key)}>{copied === "key" ? "Copied" : "Copy"}</Button>
                </div>
              </Field>
              <Field label="Claude Code">
                <div className={c.value}>
                  <Input mono readOnly aria-label="Claude Code command with the key" value={claudeCodeCommand(address, made.key)} onFocus={(e) => e.currentTarget.select()} />
                  <Button size="md" onClick={() => copy("command", claudeCodeCommand(address, made.key))}>{copied === "command" ? "Copied" : "Copy"}</Button>
                </div>
              </Field>
            </>
          )}
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={what === "prompt" ? "Copy setup prompt" : "Make a key"}
      description="It reaches every bot and can send work. Change that on its page."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={make}>
            {busy ? "Making…" : what === "prompt" ? "Make and copy" : "Make key"}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          make();
        }}
      >
        <Field label="Name" error={problem ?? undefined}>
          <Input aria-label="Name" placeholder={what === "prompt" ? "Hermes" : "deploy-script"} value={name} autoFocus maxLength={100} onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

/** Where fleetd tells this connection there is news: an https address; its signing secret shown once; Test. */
function Webhook({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const call = useConnectorCall();
  const [now, setNow] = useState(connection);
  const [url, setUrl] = useState(connection.webhook?.url ?? "");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const fail = (e: unknown) => {
    setBusy(null);
    setProblem(e instanceof Error ? e.message : String(e));
  };
  const save = (to: string | null) => {
    setBusy(to === null ? "remove" : "save");
    setProblem(null);
    setTested(null);
    call({ op: "webhook", id: now.id, url: to }).then((a) => {
      setBusy(null);
      setNow(a.connection);
      setUrl(a.connection.webhook?.url ?? "");
      setSecret(a.secret);
      setCopied(false);
    }, fail);
  };
  const test = () => {
    setBusy("test");
    setProblem(null);
    call({ op: "test", id: now.id }).then((a) => {
      setBusy(null);
      setTested({ ok: a.ok, text: a.message ?? (a.ok ? "Your receiver took it." : "Your receiver didn't take it.") });
    }, fail);
  };
  const trouble = webhookTrouble(now);
  const typed = url.trim();
  const saved = now.webhook?.url ?? null;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && busy === null && onClose()}
      title={`Webhook for ${now.name}`}
      description="fleetd posts here when a bot answers it, when work it sent is done or stopped, and when a bot waits on you."
      footer={
        <>
          {saved !== null ? (
            <Button variant="ghost" disabled={busy !== null} onClick={() => save(null)}>
              {busy === "remove" ? "Removing…" : "Remove"}
            </Button>
          ) : null}
          {saved !== null && typed === saved && now.webhook?.stopped !== undefined ? (
            <Button disabled={busy !== null} onClick={() => save(saved)}>
              {busy === "save" ? "Starting…" : "Start again"}
            </Button>
          ) : null}
          {saved !== null && typed === saved ? (
            <Button disabled={busy !== null} onClick={test}>
              {busy === "test" ? "Testing…" : "Test"}
            </Button>
          ) : null}
          {typed !== "" && typed !== saved ? (
            <Button variant="primary" disabled={busy !== null} onClick={() => save(typed)}>
              {busy === "save" ? "Saving…" : "Save"}
            </Button>
          ) : (
            <Button variant="primary" disabled={busy !== null} onClick={onClose}>
              Done
            </Button>
          )}
        </>
      }
    >
      <div className={c.stack}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (typed !== "" && typed !== saved) save(typed);
          }}
        >
          <Field label="Address" error={problem ?? undefined}>
            <Input mono aria-label="Webhook address" placeholder="https://" value={url} autoFocus onChange={(e) => setUrl(e.target.value)} />
          </Field>
        </form>
        {secret === null ? null : (
          <Field label="Signing secret" description="Shown only now: copy it. Your receiver checks each event with it (Standard Webhooks).">
            <div className={c.value} data-secret="">
              <Input mono readOnly aria-label="Signing secret" value={secret} onFocus={(e) => e.currentTarget.select()} />
              <Button size="md" onClick={() => void copyText(secret).then(setCopied)}>{copied ? "Copied" : "Copy"}</Button>
            </div>
          </Field>
        )}
        {tested === null && trouble !== null ? <Trouble trouble={{ ...trouble, text: trouble.text.replace(/^Webhook: /u, "") }} wrap /> : null}
        {tested === null ? null : (
          <span className={c.line} data-tone={tested.ok ? "success" : "danger"} role="status">
            {tested.text}
          </span>
        )}
      </div>
    </Dialog>
  );
}

function Disconnect({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const call = useConnectorCall();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Disconnect ${connection.name}?`}
      description={connection.via === "key" ? "Its key stops working now, and it loses your bots." : "Its sign-in stops working now, and it loses your bots."}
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
              call({ op: "disconnect", id: connection.id }).then(onClose, (e: unknown) => {
                setBusy(false);
                setProblem(e instanceof Error ? e.message : String(e));
              });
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
