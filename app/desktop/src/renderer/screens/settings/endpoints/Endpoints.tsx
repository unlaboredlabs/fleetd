// Endpoints (prototype): what Settings › AI & models opens beside the built-in providers. An endpoint is an address and
// a key. Its page has the address, its models (one field finds them and takes an ID the list doesn't have) and the
// options of the tool that runs them. A model opens as its own page: the levels it takes, and what runs it where more
// than one tool can.
import { Check, ChevronRight, LoaderCircle, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, cx, Field, Input, SecretInput, Select, Text, Toggle, Tooltip } from "../../../ui";
import { EFFORT_WORD } from "../modelsModel";
import { Notice, RowMenu, SettingsList, SettingsListRow, SettingsRow, SettingsSection } from "../parts";
import { addModel, contextOf, droppedCount, editModel, type Endpoint, type EndpointModel, type Failure, LEVELS, nameFor, optionCount, removeEndpoint, type Step, testAndSave, TOOL_NAME, type Tool, toolsFor, useProto } from "./store";
import e from "./endpoints.module.css";

const STEPS: readonly (readonly [Step, string])[] = [
  ["answers", "Answers"],
  ["key", "Key works"],
  ["model", "A model replies"],
];

/** Add an endpoint, or change one: its address and key, a name that follows the address, and one test that saves it. */
export function EndpointForm({ saved, onDone }: { saved?: Endpoint | undefined; onDone: (id: string) => void }) {
  const [address, setAddress] = useState(saved?.address ?? "");
  const [key, setKey] = useState("");
  const [typedName, setName] = useState<string | undefined>(saved?.name);
  // The name follows the address once that is typed, not letter by letter.
  const [typing, setTyping] = useState(false);
  // Asked only once the test finds no list of models.
  const [model, setModel] = useState<string | undefined>(undefined);
  const [context, setContext] = useState("");
  const [wrong, setWrong] = useState<string | undefined>(undefined);
  const [at, setAt] = useState<readonly Step[] | undefined>(undefined);
  const [failed, setFailed] = useState<Failure | undefined>(undefined);
  const name = typedName ?? nameFor(address);
  const busy = at !== undefined;
  const ready = address.trim() !== "" && name.trim() !== "" && model?.trim() !== "" && (model === undefined || context.trim() !== "");
  const field = useRef<HTMLDivElement>(null);
  const run = () => {
    const size = model === undefined ? undefined : contextOf(context);
    if (size?.ok === false) return setWrong(size.text);
    setFailed(undefined);
    setAt([]);
    void testAndSave({ id: saved?.id, name: name.trim(), address, key, model, context: size?.tokens }, (s) => setAt((was) => [...(was ?? []), s])).then((out) => {
      if (out.ok) return onDone(out.id);
      setAt(undefined);
      setFailed(out);
      if (out.at === "model") setModel("");
      else field.current?.querySelector<HTMLInputElement>(`[data-field="${out.at}"] input`)?.focus();
    });
  };
  const clear = (part: Failure["at"]) => failed?.at === part && setFailed(undefined);
  const error = (part: Failure["at"]) => (failed?.at === part ? failed.text : undefined);
  return (
    <SettingsSection title="Connection" data={{ "data-headless": "" }}>
      <form
        className={e.form}
        aria-label={saved === undefined ? "Add an endpoint" : `Edit ${saved.name}`}
        onSubmit={(ev) => {
          ev.preventDefault();
          if (ready && !busy) run();
        }}
      >
        <div ref={field} className={e.fields}>
          <div data-field="address">
            <Field label="Address" error={error("address")}>
              <Input mono autoFocus={saved === undefined} placeholder="https://" autoComplete="off" spellCheck={false} value={address} disabled={busy} onChange={(ev) => (setAddress(ev.target.value), setTyping(true), clear("address"))} onBlur={() => setTyping(false)} />
            </Field>
          </div>
          <div data-field="key">
            <Field label="API key" error={error("key")}>
              <SecretInput mono autoFocus={saved?.problem?.fix === "key"} aria-label="API key" placeholder={saved === undefined ? "None" : "Leave empty to keep the saved key"} value={key} disabled={busy} onChange={(ev) => (setKey(ev.target.value), clear("key"))} />
            </Field>
          </div>
          <Field label="Name">
            <Input value={typedName ?? (typing ? "" : name)} disabled={busy} autoComplete="off" onChange={(ev) => setName(ev.target.value)} />
          </Field>
          {model === undefined ? null : (
            <div>
              <div className={e.two}>
                <Field label="Model ID">
                  <Input mono autoFocus autoComplete="off" spellCheck={false} value={model} disabled={busy} onChange={(ev) => setModel(ev.target.value)} />
                </Field>
                <Field label="Context, in tokens" error={wrong}>
                  <Input mono inputMode="numeric" placeholder="128000" value={context} disabled={busy} onChange={(ev) => (setContext(ev.target.value), setWrong(undefined))} />
                </Field>
              </div>
              {failed?.at === "model" ? (
                <p className={e.why} role="status">
                  {failed.text}
                </p>
              ) : null}
            </div>
          )}
        </div>
        <div className={e.foot}>
          <Button type="submit" variant="primary" disabled={!ready || busy}>
            {saved === undefined ? "Test and add" : "Test and save"}
          </Button>
          {busy ? (
            <ol className={e.steps} aria-label="Testing" aria-live="polite">
              {STEPS.map(([s, word]) => (
                <li key={s} data-done={at.includes(s) ? "" : undefined} data-now={!at.includes(s) && at.length === STEPS.findIndex(([x]) => x === s) ? "" : undefined}>
                  {at.includes(s) ? <Check aria-hidden /> : <LoaderCircle aria-hidden />}
                  {word}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      </form>
    </SettingsSection>
  );
}

/** An endpoint's menu, at its page's title. */
export function EndpointMenu({ endpoint, onEdit, onGone }: { endpoint: Endpoint; onEdit: () => void; onGone: () => void }) {
  return (
    <RowMenu
      label={`${endpoint.name}'s menu`}
      items={[
        { label: "Edit…", onSelect: onEdit },
        { label: "Remove", danger: true, onSelect: () => (onGone(), removeEndpoint(endpoint.id)) },
      ]}
    />
  );
}

/** A tool's options, one row at the foot of a provider's connection: how many are set, and the way in. */
export function OptionsRow({ tool, onOpen }: { tool: Tool; onOpen: () => void }) {
  const { options } = useProto();
  const n = optionCount(options[tool]);
  const dropped = droppedCount(options[tool]);
  return (
    <SettingsList label="Options">
      <SettingsListRow
        name={`${TOOL_NAME[tool]} options`}
        label={`${TOOL_NAME[tool]} options`}
        controls={dropped > 0 ? <Text size="sm" tone="warning">{`${dropped} dropped`}</Text> : n === 0 ? undefined : <Text size="sm" tone="quiet">{`${n} set`}</Text>}
        open={{ onClick: onOpen }}
        data={{ "data-models": "", "data-line": "" }}
      />
    </SettingsList>
  );
}

const SHOWN = 40;
const FIRST = 8;

export function EndpointPage({ endpoint, onModel, onOptions, onEdit }: { endpoint: Endpoint; onModel: (id: string) => void; onOptions: (tool: Tool) => void; onEdit: () => void }) {
  return (
    <>
      <SettingsSection title="Connection" data={{ "data-headless": "" }}>
        <SettingsRow
          title="Address"
          control={
            <span className={e.address}>
              <code>{endpoint.address}</code>
              {endpoint.problem === undefined ? (
                <Tooltip content="Works, tested just now">
                  <Check size={14} strokeWidth={2.4} role="img" aria-label="Works" tabIndex={0} />
                </Tooltip>
              ) : null}
            </span>
          }
        >
          {endpoint.problem === undefined ? null : (
            <Notice
              tone="warning"
              action={
                <Button size="sm" onClick={onEdit}>
                  {endpoint.problem.fix === "key" ? "Replace key" : "Test again"}
                </Button>
              }
            >
              {endpoint.problem.text}
            </Notice>
          )}
        </SettingsRow>
        <OptionsRow tool="opencode" onOpen={() => onOptions("opencode")} />
      </SettingsSection>
      <Models endpoint={endpoint} onModel={onModel} />
    </>
  );
}

const has = (m: EndpointModel, words: readonly string[]) => {
  const hay = `${m.name} ${m.id} ${m.maker ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};
const byMaker = (a: EndpointModel, b: EndpointModel) => (a.maker ?? "").localeCompare(b.maker ?? "");

/** What was typed on an endpoint's page, so coming back from a model finds the list as it was. */
const typed = new Map<string, string>();
/** Opened from the list, a page starts with nothing typed. */
export const forgetTyped = (id: string) => void typed.delete(id);

/**
 * An endpoint's models. Nothing typed: those switched on (and, while there are few, the newest it lists), so hundreds
 * never fill the page. Typing finds the rest, and an ID the list doesn't have is offered as the last row. A model
 * switched off stays where it is until the page is left.
 */
function Models({ endpoint, onModel }: { endpoint: Endpoint; onModel: (id: string) => void }) {
  const [query, setQueryState] = useState(typed.get(endpoint.id) ?? "");
  const setQuery = (q: string) => (typed.set(endpoint.id, q), setQueryState(q));
  // Who shows while nothing is typed, kept while the page is up: a row never leaves from under the pointer.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => {
    const on = endpoint.models.filter((m) => m.on);
    return new Set((on.length > 0 ? on : endpoint.models.slice(0, FIRST)).map((m) => m.id));
  });
  const words = query.toLowerCase().split(/\s+/u).filter((w) => w !== "");
  const few = endpoint.models.length <= 12;
  const found = words.length === 0 ? endpoint.models.filter((m) => few || m.on || kept.has(m.id)) : endpoint.models.filter((m) => has(m, words));
  const headed = !few && found.some((m) => m.maker !== undefined) && (words.length > 0 || endpoint.models.some((m) => m.on));
  const list = (headed ? found.toSorted(byMaker) : found).slice(0, words.length === 0 ? undefined : SHOWN);
  const id = query.trim();
  const offerId = id.length > 2 && !/\s/u.test(id) && !endpoint.models.some((m) => m.id === id);
  const on = endpoint.models.filter((m) => m.on).length;
  const flip = (m: EndpointModel, next: boolean) => {
    setKept((k) => new Set([...k, m.id]));
    if (next && m.context === undefined) return onModel(m.id);
    editModel(endpoint.id, m.id, { on: next });
  };
  return (
    <SettingsSection title="Models" aside={on === 0 ? undefined : <Text size="sm" tone="quiet">{`${on} on`}</Text>}>
      <label className={e.search}>
        <Search aria-hidden />
        <input
          autoFocus={on === 0}
          aria-label="Search models or type an ID"
          placeholder={few ? "Search or type an ID" : `Search ${endpoint.models.length} models or type an ID`}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(ev) => setQuery(ev.target.value)}
        />
      </label>
      <div className={e.models} role="list" aria-label={`${endpoint.name}'s models`}>
        {list.map((m, i) => (
          <Heading key={m.id} show={headed && m.maker !== list[i - 1]?.maker ? m.maker : undefined}>
            <ModelRow model={m} onOpen={() => onModel(m.id)} onFlip={(next) => flip(m, next)} />
          </Heading>
        ))}
        {found.length > list.length ? <p className={e.more}>{`${found.length - list.length} more match`}</p> : null}
        {offerId ? (
          <button type="button" className={e.offer} onClick={() => (addModel(endpoint.id, id), setKept((k) => new Set([...k, id])), setQuery(""), onModel(id))}>
            <span>
              Add <code>{id}</code>
            </span>
            <Text size="sm" tone="quiet">
              Test and add
            </Text>
          </button>
        ) : null}
      </div>
    </SettingsSection>
  );
}

function Heading({ show, children }: { show: string | undefined; children: ReactNode }) {
  return (
    <>
      {show === undefined ? null : (
        <div className={e.maker} role="presentation">
          {show}
        </div>
      )}
      {children}
    </>
  );
}

function ModelRow({ model, onOpen, onFlip }: { model: EndpointModel; onOpen: () => void; onFlip: (on: boolean) => void }) {
  const id = `on-${model.id}`;
  return (
    <div className={cx(e.model, model.maker === undefined && e.plainId)} role="listitem" data-endpoint-model={model.id}>
      <button type="button" className={e.modelName} title={model.id} onClick={onOpen}>
        {model.name}
      </button>
      {model.gone === undefined ? null : <span className={e.gone}>{model.gone}</span>}
      <ChevronRight className={e.goes} aria-hidden />
      <Toggle id={id} aria-label={model.name} checked={model.on} onCheckedChange={onFlip} />
    </div>
  );
}

const tokens = (n: number): string => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : `${Math.round(n / 1024)}K`);
const dollars = (n: number): string => `$${n.toFixed(n > 0 && n < 0.1 ? 3 : 2)}`;
const priced = ([input, output]: readonly [number, number]): string => (input < 0 ? "Varies" : input === 0 && output === 0 ? "Free" : `${dollars(input)} in, ${dollars(output)} out`);

/** On or off, at the model's own title. */
export const ModelSwitch = ({ endpoint, model }: { endpoint: Endpoint; model: EndpointModel }) => (
  <Toggle
    aria-label={model.name}
    checked={model.on}
    // Its size first: the one thing a model can't run without.
    onCheckedChange={(on) => (model.context === undefined ? document.querySelector<HTMLInputElement>(`input[aria-label="Context in tokens"]`)?.focus() : editModel(endpoint.id, model.id, { on }))}
  />
);

/** How much a model reads at once, asked only where its endpoint doesn't say. */
function Context({ onSet }: { onSet: (tokens: number) => void }) {
  const [typed, setTyped] = useState("");
  const [wrong, setWrong] = useState<string | undefined>(undefined);
  const done = () => {
    if (typed.trim() === "") return;
    const read = contextOf(typed);
    if (read.ok) onSet(read.tokens);
    else setWrong(read.text);
  };
  return (
    <span className={e.context}>
      {wrong === undefined ? null : <span className={e.wrong}>{wrong}</span>}
      <Input mono autoFocus aria-label="Context in tokens" aria-invalid={wrong !== undefined} placeholder="128000" inputMode="numeric" value={typed} onChange={(ev) => (setTyped(ev.target.value), setWrong(undefined))} onBlur={done} onKeyDown={(ev) => ev.key === "Enter" && done()} />
      <Text tone="quiet">tokens</Text>
    </span>
  );
}

/** A model's own page: its ID, the levels it takes, its size, and what runs it where that is a choice. */
export function ModelPage({ endpoint, model }: { endpoint: Endpoint; model: EndpointModel }) {
  const tools = toolsFor(endpoint.speaks, model.id);
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
  const changed = model.said !== undefined && !same(model.said, model.levels);
  const flip = (l: (typeof LEVELS)[number]) => editModel(endpoint.id, model.id, { levels: LEVELS.filter((x) => (x === l) !== model.levels.includes(x)) });
  return (
    <>
      <SettingsSection title="Model" data={{ "data-headless": "" }}>
        <SettingsRow title="ID" control={<code className={e.id}>{model.id}</code>} />
        <SettingsRow
          title="Reasoning"
          hint={model.said === undefined ? `${endpoint.name} doesn't say which levels this model takes. Switch on the ones it does.` : `${endpoint.name} says it takes these.`}
          control={
            <>
              {changed ? (
                <Button size="sm" variant="quiet" onClick={() => editModel(endpoint.id, model.id, { levels: model.said ?? [] })}>
                  Reset
                </Button>
              ) : null}
              <span className={e.levels} role="group" aria-label="Reasoning levels">
                {LEVELS.map((l) => (
                  <button key={l} type="button" role="checkbox" aria-checked={model.levels.includes(l)} onClick={() => flip(l)}>
                    {EFFORT_WORD[l]}
                  </button>
                ))}
              </span>
            </>
          }
        />
        <SettingsRow
          title="Context"
          hint={model.context === undefined ? "How much it reads at once. fleetd tidies a long chat before it is full." : undefined}
          control={
            model.context === undefined ? (
              <Context onSet={(context) => editModel(endpoint.id, model.id, { context, on: true })} />
            ) : (
              <Text tone="quiet">{`${tokens(model.context)} tokens`}</Text>
            )
          }
        />
        <SettingsRow title="Price" hint={model.price === undefined ? undefined : "For a million tokens, in and out."} control={<Text tone="quiet">{model.price === undefined ? "No price" : priced(model.price)}</Text>} />
        {tools.length < 2 ? null : (
          <SettingsRow
            title="Runs on"
            control={<Select aria-label="Runs on" value={model.tool ?? "opencode"} onValueChange={(tool) => editModel(endpoint.id, model.id, { tool })} options={tools.map((t) => ({ value: t, label: TOOL_NAME[t] }))} />}
          />
        )}
      </SettingsSection>
    </>
  );
}

/** Keeps where each level of a page stack was scrolled, so going back lands where the person left. */
export function useStackScroll(depth: number) {
  const mark = useRef<HTMLSpanElement>(null);
  const tops = useRef<number[]>([]);
  const at = useRef(depth);
  const scroller = () => mark.current?.closest<HTMLElement>("[class*='detailScroll']") ?? null;
  useEffect(() => {
    const el = scroller();
    if (el === null) return;
    const on = () => void (tops.current[at.current] = el.scrollTop);
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  });
  useLayoutEffect(() => {
    const back = depth < at.current;
    at.current = depth;
    const el = scroller();
    if (el !== null) el.scrollTop = back ? (tops.current[depth] ?? 0) : 0;
  }, [depth]);
  return mark;
}
