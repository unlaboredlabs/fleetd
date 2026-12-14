// The Agent connector in Connections, on a fleetd cloud workspace only (shared/connector.ts): a group of its own,
// "Apps that use fleetd", since these come into fleetd where the rest are what the bots use. Its entry row opens the
// connector in the sheet's place: the workspace's MCP address with Copy, where Claude, ChatGPT and Grok add it, Claude
// Code's command, and for an agent of the person's own a setup prompt to paste or a key. Each app signed in and each
// key is a row under the entry (its name, when it was last used) with Bots (which bots, Can send work or Read only),
// Webhook (an address fleetd tells when there is news, its signing secret shown once, Test) and Disconnect. A key, a
// setup prompt and a secret live only in the dialog that made them: the list never holds one. Owners and admins
// change them (the workspace says `canManage`); members see the list and the address.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cable } from "lucide-react";
import { useState } from "react";
import type { PairFailure } from "../../../shared/pairing";
import {
  accessWord,
  botsWord,
  claudeCodeCommand,
  CONNECTOR_LINE,
  CONNECTOR_NAME,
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
import { Button, copyText, Dialog, Field, Input, Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuSub, MenuTrigger, Textarea, Tooltip } from "../../ui";
import { Ellipsis } from "lucide-react";
import { useNow } from "../live/clock";
import { Monogram } from "./marks";
import { Problem } from "./SignIn";
import c from "./connections.module.css";

const said = (f: PairFailure): string => (f.fix === undefined ? f.message : `${f.message} ${f.fix}`);

export const connectorKey = (hub: string) => ["cloud_connector", hub] as const;

/** Whether a workspace has the Agent connector: fleetd cloud's only. A self-hosted hub shows and asks nothing. */
export const connectorShown = (hub: { readonly cloud?: boolean | undefined }): boolean => hub.cloud === true;

interface Bot extends ConnectorBot {
  readonly title: string;
}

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

/** The group in the sheet's list: the entry, then each app or key connected. */
export function ConnectorGroup({ read, bots, onOpen, inline }: { inline: boolean; read: ReturnType<typeof useConnector>; bots: ReadonlyArray<Bot>; onOpen: () => void }) {
  const [dialog, setDialog] = useState<{ kind: "webhook" | "disconnect"; connection: Connection } | null>(null);
  const list = read.data;
  const manage = list?.canManage === true;
  const connections = list?.connections ?? [];
  const hint = inline && connections.length === 0 && read.error === null ? CONNECTOR_LINE : null;
  return (
    <>
      <div className={c.label}>
        <h3 className={c.labelText}>Apps that use fleetd</h3>
      </div>
      <ul className={c.group} aria-label="Apps that use fleetd" data-connector={list === undefined ? "reading" : String(connections.length)}>
        <li className={c.row} aria-label={CONNECTOR_NAME}>
          <span className={c.tile} aria-hidden>
            <Cable className={c.mark} />
          </span>
          <div className={c.main}>
            <div className={c.top}>
              <Tooltip content={hint} prose>
                <span className={c.name} tabIndex={hint ? 0 : undefined}>{CONNECTOR_NAME}</span>
              </Tooltip>
            </div>
            {read.error === null ? (
              !inline && connections.length === 0 ? <span className={c.line}>{CONNECTOR_LINE}</span> : null
            ) : (
              <span className={c.line} data-tone="danger" role="alert">
                {read.error.message}
              </span>
            )}
          </div>
          <div className={c.controls}>
            {read.error !== null ? (
              <Button size="sm" onClick={() => void read.refetch()}>
                Try again
              </Button>
            ) : list === undefined ? null : (
              <Button size="sm" onClick={onOpen}>
                {!manage ? "Open" : connections.length === 0 ? "Connect" : "Add"}
              </Button>
            )}
          </div>
        </li>
        {connections.map((connection) => (
          <ConnectionRow key={connection.id} connection={connection} bots={bots} manage={manage} onDialog={setDialog} />
        ))}
      </ul>
      {dialog?.kind === "webhook" ? <Webhook connection={dialog.connection} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "disconnect" ? <Disconnect connection={dialog.connection} onClose={() => setDialog(null)} /> : null}
    </>
  );
}

function ConnectionRow(props: { connection: Connection; bots: ReadonlyArray<Bot>; manage: boolean; onDialog: (d: { kind: "webhook" | "disconnect"; connection: Connection }) => void }) {
  const { connection: conn, bots } = props;
  const call = useConnectorCall();
  const now = useNow(true, 60_000);
  const [problem, setProblem] = useState<string | null>(null);
  const change = (request: ConnectorRequest) => {
    setProblem(null);
    call(request).catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)));
  };
  const line = problem !== null ? { text: problem, tone: "danger" as const } : webhookTrouble(conn);
  const where = [conn.via === "key" ? "key" : null, conn.access === "read" ? "read only" : null].filter((w) => w !== null).join(" · ");
  const titleOf = (b: ConnectorBot) => bots.find((x) => x.machineId === b.machineId && x.projectId === b.projectId)?.title;
  return (
    <li className={c.row} aria-label={conn.name} data-connection={conn.id} data-via={conn.via}>
      <span className={c.tile} aria-hidden>
        <Monogram name={conn.name} />
      </span>
      <div className={c.main}>
        <div className={c.top}>
          <span className={c.name}>{conn.name}</span>
          {where === "" ? null : <span className={c.where}>{where}</span>}
        </div>
        {line === null ? null : (
          <span className={c.line} data-tone={line.tone} role={line.tone === "danger" ? "alert" : "status"}>
            {line.text}
          </span>
        )}
      </div>
      <div className={c.controls}>
        <span className={c.word} data-tone="quiet">
          {usedWord(conn, now)}
        </span>
        {props.manage ? (
          <Menu>
            <MenuTrigger asChild>
              <Button size="sm" variant="ghost" iconOnly aria-label={`${conn.name}: more`}>
                <Ellipsis aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className={c.menu}>
              <MenuSub label="Bots" hint={`${botsWord(conn, titleOf)} · ${accessWord(conn.access)}`}>
                {/* Ticked, it stays: a connection reaches at least one bot, so it narrows by unticking bots below. */}
                <MenuCheckboxItem checked={conn.bots === null} disabled={conn.bots === null} onSelect={(e) => e.preventDefault()} onCheckedChange={() => change({ op: "change", id: conn.id, bots: null })}>
                  Every bot
                </MenuCheckboxItem>
                <MenuSeparator />
                {bots.map((b) => (
                  <MenuCheckboxItem
                    key={`${b.machineId}/${b.projectId}`}
                    checked={hasBot(conn, b)}
                    disabled={hasBot(conn, b) && !mayUntick(conn, b, bots)}
                    onSelect={(e) => e.preventDefault()}
                    onCheckedChange={() => change({ op: "change", id: conn.id, bots: toggledBots(conn, b, bots) })}
                  >
                    {b.title}
                  </MenuCheckboxItem>
                ))}
                <MenuSeparator />
                <MenuRadioGroup value={conn.access} onValueChange={(v) => change({ op: "change", id: conn.id, access: v as ConnectorAccess })}>
                  <MenuRadioItem value="send" onSelect={(e) => e.preventDefault()}>
                    Can send work
                  </MenuRadioItem>
                  <MenuRadioItem value="read" onSelect={(e) => e.preventDefault()}>
                    Read only
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuSub>
              <MenuItem onSelect={() => props.onDialog({ kind: "webhook", connection: conn })}>Webhook…</MenuItem>
              <MenuSeparator />
              <MenuItem danger onSelect={() => props.onDialog({ kind: "disconnect", connection: conn })}>
                Disconnect
              </MenuItem>
            </MenuContent>
          </Menu>
        ) : null}
      </div>
    </li>
  );
}

/** A value to copy: read only, in mono, Copy beside it. */
function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={c.value}>
      <Input mono readOnly aria-label={label} value={value} onFocus={(e) => e.currentTarget.select()} />
      <Button onClick={() => void copyText(value).then(setCopied)} onBlur={() => setCopied(false)}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/** The connector in the sheet's place: the address, each app's steps, and an agent of the person's own. */
export function ConnectorView({ list }: { list: ConnectorList }) {
  const [making, setMaking] = useState<"key" | "prompt" | null>(null);
  return (
    <div className={c.body}>
      <div className={c.form}>
        <Field label="Address">
          <CopyLine label="Address" value={list.address} />
        </Field>
        <div className={c.stack}>
          <span className={c.fieldLabel}>Add it in your app</span>
          <ul className={c.steps}>
            {CONNECTOR_STEPS.map((s) => (
              <li key={s.app}>
                <span className={c.stepApp}>{s.app}</span>
                <span className={c.stepText}>{s.steps}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className={c.stack}>
          <span className={c.fieldLabel}>Claude Code</span>
          <CopyLine label="Claude Code command" value={claudeCodeCommand(list.address)} />
          <span className={c.line}>Then run /mcp in Claude Code to sign in.</span>
        </div>
        {list.canManage ? (
          <div className={c.stack}>
            <span className={c.fieldLabel}>Your own agent or script</span>
            <div className={c.buttons}>
              <Button variant="primary" onClick={() => setMaking("prompt")}>
                Copy setup prompt
              </Button>
              <Button onClick={() => setMaking("key")}>Make a key</Button>
            </div>
            <span className={c.line}>For Grok Bot, Hermes or your own agent: paste the prompt in, and it adds fleetd and its webhook itself.</span>
          </div>
        ) : null}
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
        description="Shown only now: copy it. Disconnect its row to stop it."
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
                  <Button onClick={() => copy("key", made.key)}>{copied === "key" ? "Copied" : "Copy"}</Button>
                </div>
              </Field>
              <Field label="Claude Code">
                <div className={c.value}>
                  <Input mono readOnly aria-label="Claude Code command with the key" value={claudeCodeCommand(address, made.key)} onFocus={(e) => e.currentTarget.select()} />
                  <Button onClick={() => copy("command", claudeCodeCommand(address, made.key))}>{copied === "command" ? "Copied" : "Copy"}</Button>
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
      description="It reaches every bot and can send work. Change that on its row."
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
  const typed = url.trim();
  const saved = now.webhook?.url ?? null;
  return (
    <Dialog
      open
      wide="medium"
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
              <Button onClick={() => void copyText(secret).then(setCopied)}>{copied ? "Copied" : "Copy"}</Button>
            </div>
          </Field>
        )}
        {tested === null && webhookTrouble(now) !== null ? (
          <span className={c.line} data-tone={webhookTrouble(now)?.tone}>
            {webhookTrouble(now)?.text}
          </span>
        ) : null}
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
