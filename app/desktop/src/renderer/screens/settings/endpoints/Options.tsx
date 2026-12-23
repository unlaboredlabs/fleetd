// A tool's options (prototype), a page of its own behind its provider: flags and variables added to every start of the
// tool, for the workspace. One fleetd sets itself is refused as it is typed, on its own row. A flag is kept once one
// real start with it worked, so a flag the tool doesn't know never reaches an agent.
import { KeyRound, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Menu, MenuContent, MenuItem, MenuTrigger, Tooltip } from "../../../ui";
import { AddButton, GroupNote, SettingsSection } from "../parts";
import { emptyOption, isSecret, type Option, type OptionKind, optionCount, refusal, setOptions, type Tool, TOOL_NAME, tryFlag, useProto } from "./store";
import e from "./endpoints.module.css";

const TITLE: Record<OptionKind, string> = { flags: "Flags", variables: "Variables" };
const ADD: Record<OptionKind, string> = { flags: "Add a flag", variables: "Add a variable" };
/** Sample names; the Vault's own list, never its values. */
const VAULT = ["NPM_TOKEN", "SENTRY_AUTH_TOKEN", "ARTIFACTS_KEY"];

export function OptionsPage({ tool }: { tool: Tool }) {
  const { options } = useProto();
  return (
    <>
      <OptionList tool={tool} kind="flags" saved={options[tool].flags} />
      <OptionList tool={tool} kind="variables" saved={options[tool].variables} />
    </>
  );
}

/** Back to how fleetd runs the tool, there only while something is set. */
export function ResetOptions({ tool }: { tool: Tool }) {
  const { options } = useProto();
  if (optionCount(options[tool]) === 0) return null;
  return (
    <Button size="sm" onClick={() => setOptions(tool, { flags: [], variables: [] })}>
      Reset to default
    </Button>
  );
}

/** What one real start said of a flag; "trying" while it runs. */
type Said = { readonly trying: true } | { readonly trying: false; readonly text: string };

function OptionList({ tool, kind, saved }: { tool: Tool; kind: OptionKind; saved: readonly Option[] }) {
  const { options } = useProto();
  // Rows being typed stay here until they can be kept: a refused name is never sent.
  const [drafts, setDrafts] = useState<readonly Option[]>([]);
  const [said, setSaid] = useState<Readonly<Record<number, Said | undefined>>>({});
  const rows = [...saved.map((o) => drafts.find((d) => d.key === o.key) ?? o), ...drafts.filter((d) => !saved.some((o) => o.key === d.key))];
  const save = (list: readonly Option[]) => setOptions(tool, { ...options[tool], [kind]: list });
  const isNew = (o: Option) => saved.find((x) => x.key === o.key)?.name !== o.name;
  const keep = (o: Option) => {
    setDrafts((d) => d.filter((x) => x.key !== o.key));
    save(saved.some((x) => x.key === o.key) ? saved.map((x) => (x.key === o.key ? o : x)) : [...saved, o]);
  };
  const edit = (next: Option) => {
    setSaid((s) => ({ ...s, [next.key]: undefined }));
    const fine = next.name.trim() !== "" && refusal(tool, kind, next.name) === undefined;
    if (fine && !(kind === "flags" && isNew(next))) return keep(next);
    setDrafts((d) => (d.some((x) => x.key === next.key) ? d.map((x) => (x.key === next.key ? next : x)) : [...d, next]));
  };
  const leave = (o: Option) => {
    // A secret typed here is sealed as soon as the row is left.
    if (kind === "variables" && isSecret(o.name) && o.value !== "" && refusal(tool, kind, o.name) === undefined) return keep({ ...o, value: "", vault: o.name.trim() });
    if (kind !== "flags" || o.name.trim() === "" || !isNew(o) || refusal(tool, kind, o.name) !== undefined || said[o.key] !== undefined) return;
    setSaid((s) => ({ ...s, [o.key]: { trying: true } }));
    void tryFlag(tool, o.name).then((text) => {
      setSaid((s) => ({ ...s, [o.key]: text === undefined ? undefined : { trying: false, text } }));
      if (text === undefined) keep(o);
    });
  };
  const remove = (key: number) => {
    setDrafts((d) => d.filter((x) => x.key !== key));
    if (saved.some((o) => o.key === key)) save(saved.filter((o) => o.key !== key));
  };
  return (
    <SettingsSection title={TITLE[kind]} aside={<AddButton label={ADD[kind]} onClick={() => setDrafts((d) => [...d, emptyOption()])} />}>
      {rows.length === 0 ? <GroupNote>None</GroupNote> : null}
      {rows.map((o) => (
        <OptionRow key={o.key} option={o} kind={kind} tool={tool} said={said[o.key]} refused={refusal(tool, kind, o.name)} onEdit={edit} onLeave={() => leave(o)} onRemove={() => remove(o.key)} />
      ))}
    </SettingsSection>
  );
}

function OptionRow(props: { option: Option; kind: OptionKind; tool: Tool; said: Said | undefined; refused: string | undefined; onEdit: (o: Option) => void; onLeave: () => void; onRemove: () => void }) {
  const { option, kind, refused, onEdit } = props;
  const name = useRef<HTMLInputElement>(null);
  const fresh = useRef(option.name === "");
  useEffect(() => {
    if (fresh.current) name.current?.focus();
  }, []);
  const [inside, setInside] = useState(false);
  const secret = kind === "variables" && (option.vault !== undefined || isSecret(option.name));
  const what = kind === "flags" ? "Flag" : "Variable";
  const wrong = refused ?? (props.said?.trying === false ? props.said.text : undefined);
  return (
    <div
      className={e.option}
      data-dropped={option.dropped === true ? "" : undefined}
      onFocus={() => setInside(true)}
      onBlur={(ev) => {
        if (ev.currentTarget.contains(ev.relatedTarget)) return;
        setInside(false);
        props.onLeave();
      }}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" && ev.target instanceof HTMLInputElement) props.onLeave();
      }}
    >
      <div className={e.pair}>
        <input ref={name} className={e.cell} aria-label={`${what} name`} aria-invalid={wrong !== undefined} placeholder={kind === "flags" ? "--flag" : "NAME"} spellCheck={false} autoComplete="off" value={option.name} onChange={(ev) => onEdit({ ...option, name: ev.target.value, dropped: undefined })} />
        {option.vault === undefined ? (
          <input className={e.cell} type={secret ? "password" : "text"} aria-label={`${what} value`} placeholder={kind === "flags" ? "no value" : "value"} spellCheck={false} autoComplete="off" value={option.value} disabled={refused !== undefined} onChange={(ev) => onEdit({ ...option, value: ev.target.value })} />
        ) : (
          <span className={e.sealed}>
            <KeyRound aria-hidden />
            {option.vault === option.name ? "From the Vault" : option.vault}
          </span>
        )}
        <span className={e.tools}>
          {kind === "flags" ? null : (
            <Menu>
              <Tooltip content="Use a Vault value">
                <MenuTrigger asChild>
                  <Button size="sm" variant="ghost" iconOnly aria-label="Use a Vault value" disabled={refused !== undefined}>
                    <KeyRound size={14} aria-hidden />
                  </Button>
                </MenuTrigger>
              </Tooltip>
              <MenuContent align="end">
                {VAULT.map((v) => (
                  <MenuItem key={v} onSelect={() => onEdit({ ...option, name: option.name === "" ? v : option.name, value: "", vault: v })}>
                    {v}
                  </MenuItem>
                ))}
                {option.vault === undefined ? null : <MenuItem onSelect={() => onEdit({ ...option, vault: undefined })}>Type a value instead</MenuItem>}
              </MenuContent>
            </Menu>
          )}
          <Tooltip content="Remove">
            <Button size="sm" variant="ghost" iconOnly aria-label={`Remove ${option.name || what.toLowerCase()}`} onClick={props.onRemove}>
              <X size={14} aria-hidden />
            </Button>
          </Tooltip>
        </span>
      </div>
      {wrong !== undefined ? (
        <p className={e.refused} role="alert">
          {wrong}
        </p>
      ) : option.dropped === true ? (
        <p className={e.dropped}>{`Dropped: ${TOOL_NAME[props.tool]} doesn't know it since its update`}</p>
      ) : inside && secret ? (
        <p className={e.trying}>{`Kept in the Vault, and ${TOOL_NAME[props.tool]} can read it`}</p>
      ) : props.said?.trying === true ? (
        <p className={e.trying} role="status">{`Starting ${TOOL_NAME[props.tool]} with it…`}</p>
      ) : null}
    </div>
  );
}
