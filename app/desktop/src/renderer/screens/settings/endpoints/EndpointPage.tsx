// An endpoint's own page: its address and what is wrong with it now, then its models. One field finds a model and takes
// an ID the list doesn't have. A model opens as its own page (ModelPage.tsx). Someone who may not change it reads the
// address and the models that are on.
import { Check, ChevronRight, Search, X } from "lucide-react";
import { Fragment, useRef, useState } from "react";
import { Button, cx, Text, toast, Toggle, Tooltip } from "../../../ui";
import { ConfirmRemove } from "../claudeParts";
import { errorText } from "../hub";
import { when } from "../../live/when";
import { GroupNote, Notice, RowMenu, SettingsRow, SettingsSection } from "../parts";
import type { AiConnection, AiConnectionModel } from "../../../../shared/contracts";
import { validEndpointModelId } from "../../../../shared/connections";
import { modelName } from "../../../../shared/modelLabel";
import { useMachineName } from "../GoogleSignIn";
import { useEndpointActions, useModels } from "./data";
import { exactFirst, FEW, finds, inOrder, problemText, wordsOf } from "./model";
import e from "./endpoints.module.css";

/** An endpoint's menu, at its page's title. Removing one asks first, naming whose models go back to Auto. */
export function EndpointMenu({ endpoint, onEdit, onGone }: { endpoint: AiConnection; onEdit: () => void; onGone: () => void }) {
  const { remove } = useEndpointActions();
  const [asking, setAsking] = useState(false);
  const used = [...new Set(endpoint.models.flatMap((m) => m.usedBy ?? []))];
  return (
    <>
      <RowMenu
        label={endpoint.name}
        items={[
          { label: "Edit…", onSelect: onEdit },
          { label: "Remove…", danger: true, onSelect: () => setAsking(true) },
        ]}
      />
      {asking ? (
        <ConfirmRemove
          title={`Remove ${endpoint.name}?`}
          description={used.length === 0 ? "Its key and its models are removed." : `Its key and its models are removed. ${listed(used)} ${used.length === 1 ? "goes" : "go"} back to Auto.`}
          action="Remove"
          onRemove={() => remove(endpoint.id).then(onGone)}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/** "The workspace's leads, Duo's lead and Plain's agents", as a sentence starts. */
const listed = (names: readonly string[]): string => {
  const all = names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
  return `${all.slice(0, 1).toUpperCase()}${all.slice(1)}`;
};

export function EndpointPage({ endpoint, canEdit, now, onModel, onAdd, onEdit }: { endpoint: AiConnection; canEdit: boolean; now: number; onModel: (model: AiConnectionModel, name: string) => void; onAdd: (id: string) => void; onEdit: (noList?: boolean) => void }) {
  const { problem } = endpoint;
  const machine = useMachineName();
  return (
    <>
      <SettingsSection title="Connection" data={{ "data-headless": "" }}>
        <SettingsRow
          title="Address"
          control={
            <span className={e.address}>
              <code title={endpoint.address}>{endpoint.address}</code>
              {problem === undefined ? (
                <Tooltip content={`Worked ${when(endpoint.testedAt, now)}`}>
                  <span className={e.works} role="img" aria-label="Works" tabIndex={0}>
                    <Check aria-hidden />
                  </span>
                </Tooltip>
              ) : null}
            </span>
          }
        >
          {problem === undefined ? null : (
            <Notice tone="warning" action={canEdit ? problem.kind === "key" ? <Button size="sm" onClick={() => onEdit()}>Replace key</Button> : <TestAgain endpoint={endpoint} onNoList={() => onEdit(true)} /> : undefined}>
              {problemText(endpoint, problem, now)}
            </Notice>
          )}
          {endpoint.missingOn === undefined || endpoint.missingOn.length === 0 ? null : <Notice tone="warning">{`${endpoint.missingOn.map(machine).join(", ")} ${endpoint.missingOn.length === 1 ? "doesn't" : "don't"} have the key yet`}</Notice>}
        </SettingsRow>
      </SettingsSection>
      <Models endpoint={endpoint} canEdit={canEdit} onModel={onModel} onAdd={onAdd} />
    </>
  );
}

/** Tests the endpoint as it is saved. What it finds takes the notice's place, or takes the notice away; one that lists no
 * models now, with none here to test it on, asks for one on its form (`onNoList`). */
function TestAgain({ endpoint, onNoList }: { endpoint: AiConnection; onNoList: () => void }) {
  const { test } = useEndpointActions();
  const [busy, setBusy] = useState(false);
  const run = () => {
    setBusy(true);
    test(endpoint.id)
      .then((out) => ("failure" in out ? toast({ title: `Couldn't test ${endpoint.name}`, description: out.failure.text, tone: "danger" }) : "needsModel" in out ? onNoList() : undefined))
      .catch((x: unknown) => toast({ title: `Couldn't test ${endpoint.name}`, description: errorText(x), tone: "danger" }))
      .finally(() => setBusy(false));
  };
  return (
    <Button size="sm" disabled={busy} onClick={run}>
      {busy ? "Testing…" : "Test again"}
    </Button>
  );
}

/** The most rows a search shows; past it, a count. */
const SHOWN = 40;
/** The first few an endpoint lists, before any is on. */
const FIRST = 8;

/** What was typed on an endpoint's page, so coming back from a model finds the list as it was. */
const typed = new Map<string, string>();
/** Opened from the list, a page starts with nothing typed. */
export const forgetTyped = (id: string) => void typed.delete(id);

/**
 * An endpoint's models. Nothing typed: those switched on (and, while there are none, the first it lists), so hundreds
 * never fill the page. Typing finds the rest, and an ID the list doesn't have is offered as the last row. A model
 * switched off stays where it is until the page is left.
 */
function Models({ endpoint, canEdit, onModel, onAdd }: { endpoint: AiConnection; canEdit: boolean; onModel: (model: AiConnectionModel, name: string) => void; onAdd: (id: string) => void }) {
  const { setModel } = useEndpointActions();
  const { models, reading, error } = useModels(endpoint);
  const all = canEdit ? models : models.filter((m) => m.enabled);
  const on = all.filter((m) => m.enabled).length;
  const [query, setQueryState] = useState(typed.get(endpoint.id) ?? "");
  const setQuery = (q: string) => {
    typed.set(endpoint.id, q);
    setQueryState(q);
    setSaid(undefined);
  };
  const [said, setSaid] = useState<string | undefined>(undefined);
  const search = useRef<HTMLInputElement>(null);
  // Who shows while nothing is typed, kept while the page is up: a row never leaves from under the pointer.
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const [first, setFirst] = useState<ReadonlySet<string> | undefined>(undefined);
  if (first === undefined && !reading && all.length > 0) setFirst(new Set((on > 0 ? all.filter((m) => m.enabled) : all.slice(0, FIRST)).map((m) => m.id)));
  const words = wordsOf(query);
  const few = all.length <= FEW;
  const found = words.length === 0 ? all.filter((m) => few || m.enabled || first?.has(m.id) === true || kept.has(m.id)) : all.filter((m) => finds(m, words));
  const { list: ordered, headed } = inOrder(found, (m) => ({ name: modelName(m, all), maker: m.maker }));
  const id = query.trim();
  const list = words.length === 0 ? ordered : exactFirst(ordered, id).slice(0, SHOWN);
  const offered = canEdit && validEndpointModelId(id) && !all.some((m) => m.id === id);
  const flip = (m: AiConnectionModel, next: boolean) => {
    setKept((k) => new Set([...k, m.id]));
    // Its size first: the one thing a model can't run without.
    if (next && m.context === undefined) return onModel(m, modelName(m, all));
    setSaid(undefined);
    setModel(endpoint.id, m.id, { enabled: next }).catch((x: unknown) => setSaid(errorText(x)));
  };
  return (
    <SettingsSection title="Models" aside={on === 0 ? undefined : <Text size="sm" tone="quiet">{`${String(on)} on`}</Text>}>
      {!canEdit && few ? null : (
        <div className={e.search}>
          <Search aria-hidden />
          <input
            ref={search}
            autoFocus={canEdit && on === 0}
            aria-label={canEdit ? "Search models or type an ID" : "Search models"}
            placeholder={`Search${few ? "" : ` ${String(all.length)} models`}${canEdit ? " or type an ID" : ""}`}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" && offered && list.length === 0) onAdd(id);
              if (ev.key !== "Escape" || query === "") return;
              ev.stopPropagation();
              ev.preventDefault();
              setQuery("");
            }}
          />
          {query === "" ? null : (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              aria-label="Clear search"
              title="Clear"
              onClick={() => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <X size={14} aria-hidden />
            </Button>
          )}
        </div>
      )}
      {error === undefined ? null : <GroupNote tone="danger">{`Couldn't read its models: ${errorText(error)}`}</GroupNote>}
      {said === undefined ? null : <GroupNote tone="danger">{said}</GroupNote>}
      <div className={e.models} role="list" aria-label={`${endpoint.name}'s models`}>
        {list.map((m, i) => (
          <Fragment key={m.id}>
            {/* Those without a maker come first, under no heading; below an exact ID that has one, they need their own. */}
            {headed && m.maker !== list[i - 1]?.maker ? (
              <div className={e.maker} role="presentation">
                {m.maker ?? "Other"}
              </div>
            ) : null}
            <ModelRow model={m} name={modelName(m, all)} canEdit={canEdit} onOpen={() => onModel(m, modelName(m, all))} onFlip={(next) => flip(m, next)} />
          </Fragment>
        ))}
        {found.length > list.length ? <p className={e.more}>{`${String(found.length - list.length)} more ${found.length - list.length === 1 ? "matches" : "match"}`}</p> : null}
        {offered ? (
          <button type="button" className={e.offer} onClick={() => onAdd(id)}>
            <span>
              Add <code>{id}</code>
            </span>
          </button>
        ) : null}
        {list.length > 0 || offered || reading ? null : <p className={e.more}>{words.length === 0 ? "No models on" : `No model matches “${id}”`}</p>}
      </div>
    </SettingsSection>
  );
}

function ModelRow({ model, name, canEdit, onOpen, onFlip }: { model: AiConnectionModel; name: string; canEdit: boolean; onOpen: () => void; onFlip: (on: boolean) => void }) {
  return (
    <div className={cx(e.model, model.name === model.id && e.plainId)} role="listitem" data-endpoint-model={model.id}>
      <button type="button" className={e.modelName} title={model.id} onClick={onOpen}>
        {name}
      </button>
      {model.gone !== true ? null : <span className={e.gone}>No longer listed</span>}
      <ChevronRight className={e.goes} aria-hidden />
      {!canEdit ? null : model.tools === false && !model.enabled ? (
        <Tooltip content="It can't use tools, which fleetd needs">
          <span className={e.held} tabIndex={0}>
            <Toggle aria-label={name} checked={false} disabled onCheckedChange={() => undefined} />
          </span>
        </Tooltip>
      ) : (
        <Toggle aria-label={name} checked={model.enabled} onCheckedChange={onFlip} />
      )}
    </div>
  );
}
