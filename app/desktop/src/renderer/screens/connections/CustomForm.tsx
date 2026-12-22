// Connections › Custom MCP, in the sheet's place: a URL or a command, its name (made from what was typed until the
// person types one), headers or env variables whose values are pasted right there (main seals each to the hub, which
// keeps it in the team vault as a token named after the server and the header; a saved one shows as set, with Replace),
// or, as a small second choice, a saved token or variable; and which bots use it. Add saves it for the team (mcp_server_set) and tests it at once
// (mcp_server_test): a plain line says what came back. A server that offers OAuth goes to its sign-in, then is
// tested. A URL on the tailnet is reached through the Tailscale connection: the form says so, or that Tailscale
// isn't connected yet, with Connect right there for an admin. An admin adds a command or headers; anyone adds a URL
// that signs in, as the hub allows.
import { KeySquare, Lock, X } from "lucide-react";
import { useState } from "react";
import type { McpServer, McpServerSetOutput, VaultItemSummary } from "../../../shared/contracts";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, Field, Input, Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, SecretInput, Segmented, Select, Tooltip } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { isToken } from "../settings/vaultModel";
import type { Tailnet } from "../settings/Tailscale";
import { TailscaleMark } from "./marks";
import {
  draftOf,
  emptyDraft,
  isKeyHeader,
  isTailnetHost,
  nameOf,
  needsSignIn,
  pasteValue,
  pickedText,
  suggestedName,
  testLine,
  toggleBot,
  toInput,
  valueMode,
  type Draft,
  type DraftValue,
  type Tested,
} from "./model";
import { Problem, SignInDialog } from "./SignIn";
import { requestOf } from "./signInModel";
import c from "./connections.module.css";

interface Bot {
  readonly machineId: string;
  readonly projectId: string;
  readonly title: string;
}

type Phase = { kind: "edit" } | { kind: "saving" } | { kind: "testing"; server: McpServer } | { kind: "tested"; server: McpServer; tested: Tested; waiting?: boolean } | { kind: "signin"; server: McpServer };

const KINDS = [
  { value: "url", label: "URL" },
  { value: "command", label: "Command" },
] as const;

const PREFIXES = [
  { value: "bearer", label: "Bearer" },
  { value: "none", label: "No prefix" },
] as const;

/** The saved items a value may come from: the team's tokens, and a bot's own variables for its own server. Never a
 * website's login: its password is for that site. */
function useItems(server: McpServer | null): VaultItemSummary[] {
  const live = useLive();
  const team = useToolQuery("vault_list", {}, { enabled: live });
  const scope = server?.scope;
  const own = useToolQuery("vault_list", scope?.kind === "project" ? { machineId: scope.machineId, projectId: scope.projectId } : {}, { enabled: live && scope?.kind === "project" });
  const tokens = (team.data?.items ?? []).filter((i) => i.deletedMs === undefined && i.scope === "hub" && isToken(i));
  const variables = scope?.kind === "project" ? (own.data?.items ?? []).filter((i) => i.deletedMs === undefined && i.scope === "project" && i.kind === "env") : [];
  return [...tokens, ...variables].sort((a, b) => itemName(a).localeCompare(itemName(b)));
}

/** A saved item as the picker names it: a variable by its name. */
const itemName = (i: VaultItemSummary): string => (i.kind === "env" ? (i.envName ?? i.label) : i.label);

export function CustomForm(props: { editing: McpServer | null; taken: ReadonlyArray<string>; bots: ReadonlyArray<Bot>; tailnet: Tailnet; admin: boolean; onDone: () => void }) {
  const { editing, admin } = props;
  const { hub } = useDataLayer();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const machines = useData((d) => d.machines);
  const items = useItems(editing);
  const [draft, setDraft] = useState<Draft>(() => (editing === null ? emptyDraft() : draftOf(editing)));
  // The server as saved: the one being edited, or a new one once its first save went through, so fixing it after a
  // failed Test saves it again instead of meeting its own name as taken (or making a second one).
  const [saved, setSaved] = useState<McpServer | null>(editing);
  const [phase, setPhase] = useState<Phase>({ kind: "edit" });
  const [problem, setProblem] = useState<string | null>(null);
  const change = (next: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...next }));
    setProblem(null);
    if (phase.kind === "tested") setPhase({ kind: "edit" });
  };
  const command = draft.kind === "command";
  const team = saved === null || saved.scope.kind === "global";
  const onTailnet = !command && isTailnetHost(draft.url);

  const test = (server: McpServer) => {
    setPhase({ kind: "testing", server });
    hubCall("mcp_server_test", { scope: server.scope, name: server.name }).then(
      (out) => {
        setPhase({ kind: "tested", server, tested: { machineId: out.machineId, result: out.result } });
        // The hub keeps a Test that failed: the list shows the server as not working.
        refetch(["mcp_servers_get"]);
      },
      (e: unknown) => setPhase({ kind: "tested", server, tested: { error: errorText(e) } }),
    );
  };
  const submit = () => {
    const built = toInput(draft, saved, props.taken);
    if (!built.ok) {
      setProblem(built.problem);
      return;
    }
    setPhase({ kind: "saving" });
    setProblem(null);
    window.fleetd.secret.mcpServer(hub, requestOf(built.input)).then(
      (out) => {
        if (!out.ok) {
          setPhase({ kind: "edit" });
          setProblem(errorText(new CallError(out.error)));
          return;
        }
        refetch(["mcp_servers_get", "setup_list"]);
        const server = (out.output as McpServerSetOutput).server;
        setSaved(server);
        // It offers OAuth: its sign-in first, then the test.
        if (needsSignIn(server)) setPhase({ kind: "signin", server });
        else test(server);
      },
      (e: unknown) => {
        setPhase({ kind: "edit" });
        setProblem(errorText(e));
      },
    );
  };

  const tested = phase.kind === "tested" ? phase.tested : null;
  // The saved server predates the browser sign-in. Only the subsequent test can ask for it again.
  const signInWanted = phase.kind === "tested" && !("error" in phase.tested) && phase.tested.result.signIn === true;
  const works = tested !== null && !("error" in tested) && tested.result.error === undefined && tested.result.signIn !== true;
  const result = tested === null || signInWanted ? null : testLine(tested, "machineId" in tested ? (machines[tested.machineId]?.name ?? tested.machineId) : "", phase.kind === "tested" ? phase.server : undefined);
  const busy = phase.kind === "saving" || phase.kind === "testing" || phase.kind === "signin";
  const putValue = (ix: number, value: DraftValue) => change({ values: draft.values.map((v, i) => (i === ix ? value : v)) });
  const addValue = () => change({ values: [...draft.values, command ? pasteValue("", "") : draft.values.length === 0 ? pasteValue("Authorization", "Bearer ") : pasteValue("", "")] });

  return (
    <>
      <div className={c.body}>
        <div className={c.form} data-form={command ? "command" : "url"}>
          {admin ? <Segmented label="Kind" options={KINDS} value={draft.kind} onChange={(kind) => change({ kind, values: [] })} /> : null}
          {command ? (
            <Field label="Command">
              <Input mono aria-label="Command" placeholder="npx -y @acme/mcp-server" value={draft.command} autoFocus={editing === null} onChange={(e) => change({ command: e.target.value })} />
            </Field>
          ) : (
            <Field label="URL">
              <Input mono aria-label="URL" placeholder="https://mcp.example.com/mcp" value={draft.url} autoFocus={editing === null} onChange={(e) => change({ url: e.target.value })} />
            </Field>
          )}
          {onTailnet ? <TailnetLine tailnet={props.tailnet} admin={admin} /> : null}
          <Field label="Name">
            <Input
              mono
              aria-label="Name"
              placeholder={suggestedName(draft) || "my-server"}
              value={draft.named ? draft.name : suggestedName(draft)}
              disabled={saved !== null}
              onChange={(e) => change({ name: e.target.value, named: true })}
            />
          </Field>
          {admin ? (
            <section className={c.values} aria-label={command ? "Environment" : "Headers"}>
              <div className={c.valuesHead}>
                <span className={c.fieldLabel}>{command ? "Environment" : "Headers"}</span>
                <Button size="sm" variant="ghost" onClick={addValue}>
                  {command ? "Add variable" : "Add header"}
                </Button>
              </div>
              {draft.values.map((v, ix) => (
                <ValueRow
                  key={ix}
                  value={v}
                  command={command}
                  server={nameOf(draft)}
                  items={items}
                  onChange={(next) => putValue(ix, next)}
                  onRemove={() => change({ values: draft.values.filter((_, i) => i !== ix) })}
                />
              ))}
            </section>
          ) : (
            // Off for a member, with why in its hover: a command or a key reaches every teammate's agents.
            <div className={c.valuesHead}>
              <span className={c.fieldLabel}>Headers</span>
              <Tooltip content="An owner or admin adds a command or headers. A URL that signs in, anyone adds.">
                <span tabIndex={0}>
                  <Button size="sm" variant="ghost" disabled>
                    Add header
                  </Button>
                </span>
              </Tooltip>
            </div>
          )}
          {team && props.bots.length > 0 ? (
            <div className={c.botsField}>
              <span className={c.fieldLabel}>Bots</span>
              <Menu>
                <MenuTrigger asChild>
                  <Button size="sm" aria-label={`Bots: ${pickedText(draft.bots, props.bots)}`}>
                    {pickedText(draft.bots, props.bots)}
                  </Button>
                </MenuTrigger>
                <MenuContent align="start" className={c.menu}>
                  <MenuCheckboxItem checked={draft.bots === undefined} onSelect={(e) => e.preventDefault()} onCheckedChange={() => change({ bots: draft.bots === undefined ? [] : undefined })}>
                    Every bot
                  </MenuCheckboxItem>
                  <MenuSeparator />
                  {props.bots.map((b) => (
                    <MenuCheckboxItem
                      key={`${b.machineId}/${b.projectId}`}
                      checked={draft.bots === undefined || draft.bots.some((p) => p.machineId === b.machineId && p.projectId === b.projectId)}
                      onSelect={(e) => e.preventDefault()}
                      onCheckedChange={() => change({ bots: toggleBot(draft.bots, b, props.bots) })}
                    >
                      {b.title}
                    </MenuCheckboxItem>
                  ))}
                </MenuContent>
              </Menu>
            </div>
          ) : null}
          {phase.kind === "testing" ? (
            <span className={c.line} data-tone="quiet" role="status">
              Testing {phase.server.name}…
            </span>
          ) : null}
          {result === null ? null : (
            <span className={c.line} data-tone={result.tone} role={result.tone === "danger" ? "alert" : "status"} data-result={works ? "works" : "failed"}>
              {result.text}
            </span>
          )}
          {signInWanted ? (
            <span className={c.signInLine} role="status">
              <span className={c.line} data-tone="warning">
                {phase.server.name} asks you to sign in.
              </span>
              <Button size="sm" variant="primary" onClick={() => setPhase({ kind: "signin", server: phase.server })}>
                Sign in
              </Button>
            </span>
          ) : null}
          <Problem text={problem} />
        </div>
      </div>
      <footer className={c.formFoot}>
        {works ? null : (
          <Button onClick={props.onDone} disabled={phase.kind === "saving"}>
            Cancel
          </Button>
        )}
        {works ? (
          <Button variant="primary" onClick={props.onDone}>
            Done
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || nameOf(draft) === "" || (command ? draft.command.trim() === "" : draft.url.trim() === "")} onClick={submit}>
            {phase.kind === "saving" ? "Saving…" : phase.kind === "testing" ? "Testing…" : tested !== null ? "Save and test again" : saved === null ? "Add and test" : "Save and test"}
          </Button>
        )}
      </footer>
      {/* Closing the waiting dialog leaves the browser sign-in running. Keep following it until the form moves on. */}
      {phase.kind === "signin" || (phase.kind === "tested" && phase.waiting) ? (
        <SignInDialog
          open={phase.kind === "signin"}
          server={phase.server}
          onClose={(waiting) => setPhase((p) => (p.kind === "signin" ? { kind: "tested", server: p.server, waiting, tested: { machineId: "", result: { signIn: true } } } : p))}
          onSignedIn={() => test(phase.server)}
        />
      ) : null}
    </>
  );
}

/**
 * A header or variable: its name, and its value pasted here (a password field; a key header's prefix beside it), set
 * (Replace pastes another), or typed plain. The key button beside it picks a saved token or variable instead, and
 * turns a value that isn't a key into plain text and back.
 */
function ValueRow(props: { value: DraftValue; command: boolean; server: string; items: ReadonlyArray<VaultItemSummary>; onChange: (v: DraftValue) => void; onRemove: () => void }) {
  const { value: v, command, onChange } = props;
  const name = v.name.trim();
  const key = !command && isKeyHeader(name);
  const mode = valueMode(v);
  const replacing = mode === "paste" && (v.itemId !== "" || v.keep === true);
  const picked = props.items.find((i) => i.itemId === v.itemId);
  // A token the hub made from a pasted value is named after the server and the header: "Set" says it all.
  const from = picked === undefined ? v.label : itemName(picked);
  const shownFrom = from !== undefined && from !== `${props.server} ${name}` ? from : undefined;
  const { paste: _p, plain: _t, keep: _k, label: _l, ...base } = v;
  return (
    <div className={c.value} data-value={mode}>
      <Input mono aria-label={command ? "Variable" : "Header"} placeholder={command ? "API_TOKEN" : "Authorization"} value={v.name} onChange={(e) => onChange({ ...v, name: e.target.value })} />
      {key && mode !== "plain" ? (
        <Select aria-label="Prefix" className={c.prefix} options={PREFIXES} value={v.prefix === "" ? "none" : "bearer"} onValueChange={(p) => onChange({ ...v, prefix: p === "bearer" ? "Bearer " : "" })} />
      ) : null}
      {mode === "set" ? (
        <span className={c.set}>
          <span className={c.setText}>
            <Lock aria-hidden />
            Set
            {shownFrom === undefined ? null : <span className={c.setFrom}>from {shownFrom}</span>}
          </span>
          <Button size="sm" variant="ghost" aria-label={`Replace ${name || "the value"}`} onClick={() => onChange({ ...v, paste: "" })}>
            Replace
          </Button>
        </span>
      ) : mode === "plain" ? (
        <Input mono aria-label={`${name || "Value"}'s value`} className={c.item} placeholder="value" value={v.plain} onChange={(e) => onChange({ ...v, plain: e.target.value })} />
      ) : (
        <SecretInput
          mono
          aria-label={`${name || "Value"}'s value`}
          className={c.item}
          placeholder={replacing ? "Paste the new one" : key || name === "" ? "Paste token" : "Paste value"}
          autoFocus={replacing}
          value={v.paste ?? ""}
          onChange={(e) => onChange({ ...v, paste: e.target.value })}
        />
      )}
      <Menu>
        <Tooltip content="Use a saved item">
          <MenuTrigger asChild>
            <Button size="sm" variant="ghost" iconOnly aria-label={`Use a saved item for ${name || "this one"}`}>
              <KeySquare aria-hidden />
            </Button>
          </MenuTrigger>
        </Tooltip>
        <MenuContent align="end" className={c.menu}>
          <MenuLabel>Use a saved item</MenuLabel>
          {props.items.length === 0 ? <MenuItem disabled>No saved tokens yet</MenuItem> : null}
          {props.items.map((i) => (
            <MenuItem key={i.itemId} onSelect={() => onChange({ ...base, itemId: i.itemId, label: itemName(i) })}>
              {itemName(i)}
            </MenuItem>
          ))}
          {key ? null : (
            <>
              <MenuSeparator />
              {mode === "plain" ? (
                <MenuItem onSelect={() => onChange({ ...base, itemId: "", paste: "" })}>Paste it as a secret</MenuItem>
              ) : (
                <MenuItem onSelect={() => onChange({ ...base, itemId: "", plain: "" })}>Not a secret: type it plain</MenuItem>
              )}
            </>
          )}
        </MenuContent>
      </Menu>
      <Button size="sm" variant="ghost" iconOnly aria-label={`Remove ${name || "this one"}`} onClick={props.onRemove}>
        <X aria-hidden />
      </Button>
    </div>
  );
}

/** Under a URL on the tailnet: that Tailscale reaches it, or that it isn't connected yet, with Connect for an admin. */
function TailnetLine({ tailnet, admin }: { tailnet: Tailnet; admin: boolean }) {
  const state = tailnet.state;
  const connected = state?.status === "connected";
  return (
    <span className={c.tailnetLine} data-tailnet-line={state?.status ?? "none"}>
      <span className={c.via} aria-hidden>
        <TailscaleMark />
      </span>
      <span className={c.line} data-tone={connected ? "quiet" : "warning"}>
        {connected ? `On your Tailscale network: agents reach it through Tailscale (${state.tailnet ?? "connected"}).` : "On your Tailscale network: connect Tailscale so agents can reach it."}
      </span>
      {!connected && admin && state !== undefined && (state.status === "off" || state.status === "failed") && state.problem === undefined ? (
        <Button size="sm" disabled={tailnet.busy} onClick={tailnet.connect}>
          {tailnet.busy ? "Connecting…" : "Connect Tailscale"}
        </Button>
      ) : null}
    </span>
  );
}
