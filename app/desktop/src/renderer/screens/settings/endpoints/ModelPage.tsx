// A model of an endpoint as its own page: on or off at its title, then its ID, the reasoning levels it takes, how much
// it reads at once and what it costs. A size its endpoint doesn't say is asked here, and switches the model on.
import { useState } from "react";
import { Button, Field, Input, Text, toast, Toggle } from "../../../ui";
import { errorText } from "../hub";
import { EFFORT_WORD } from "../modelsModel";
import { Notice, RowMenu, SettingsRow, SettingsSection } from "../parts";
import type { AiConnection, AiConnectionModel } from "../../../../shared/contracts";
import { type ModelEdit, useEndpointActions } from "./data";
import { failedAt } from "./EndpointForm";
import { UNSAID_LEVELS } from "../../../../shared/connections";
import { contextOf, LEVELS, priceWords, sameLevels, tokens } from "./model";
import e from "./endpoints.module.css";

const CONTEXT = "Context in tokens";

/** Changes one thing of a model; a refusal is a toast, as nothing here has a line of its own for it. */
function useEdit(endpoint: AiConnection, model: AiConnectionModel) {
  const { setModel } = useEndpointActions();
  return (edit: ModelEdit) => {
    setModel(endpoint.id, model.id, edit).catch((x: unknown) => toast({ title: `Couldn't change ${model.name}`, description: errorText(x), tone: "danger" }));
  };
}

/** On or off, at the model's own title. */
export function ModelSwitch({ endpoint, model }: { endpoint: AiConnection; model: AiConnectionModel }) {
  const edit = useEdit(endpoint, model);
  return (
    <Toggle
      aria-label={model.name}
      checked={model.enabled}
      disabled={model.tools === false && !model.enabled}
      // Its size first: the one thing a model can't run without.
      onCheckedChange={(on) => (on && model.context === undefined ? document.querySelector<HTMLInputElement>(`input[aria-label="${CONTEXT}"]`)?.focus() : edit({ enabled: on }))}
    />
  );
}

/** What else can be done with an ID a person added, or one its endpoint no longer lists. */
export function ModelMenu({ endpoint, model, onGone }: { endpoint: AiConnection; model: AiConnectionModel; onGone: () => void }) {
  const { removeModel } = useEndpointActions();
  if (model.typed !== true && model.gone !== true) return null;
  const remove = () => {
    removeModel(endpoint.id, model.id).then(onGone, (x: unknown) => toast({ title: `Couldn't remove ${model.name}`, description: errorText(x), tone: "danger" }));
  };
  return <RowMenu label={model.name} items={[{ label: "Remove", danger: true, onSelect: remove }]} />;
}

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
      {wrong === undefined ? null : (
        <span className={e.wrong} role="alert">
          {wrong}
        </span>
      )}
      <Input
        mono
        autoFocus
        aria-label={CONTEXT}
        aria-invalid={wrong !== undefined}
        placeholder="128000"
        inputMode="numeric"
        autoComplete="off"
        value={typed}
        onChange={(ev) => {
          setTyped(ev.target.value);
          setWrong(undefined);
        }}
        onBlur={done}
        onKeyDown={(ev) => {
          if (ev.key === "Enter") done();
        }}
      />
      <Text tone="quiet">tokens</Text>
    </span>
  );
}

export function ModelPage({ endpoint, model, canEdit }: { endpoint: AiConnection; model: AiConnectionModel; canEdit: boolean }) {
  const edit = useEdit(endpoint, model);
  const changed = model.effortsSet === true && !sameLevels(model.effortsSaid ?? UNSAID_LEVELS, model.efforts);
  const flip = (l: (typeof LEVELS)[number]) => edit({ efforts: LEVELS.filter((x) => (x === l) !== model.efforts.includes(x)) });
  return (
    <SettingsSection title="Model" data={{ "data-headless": "" }}>
      <SettingsRow title="ID" control={<code className={e.id} title={model.id}>{model.id}</code>}>
        {model.gone !== true ? null : <Notice tone="warning">{`${endpoint.name} no longer lists this model`}</Notice>}
      </SettingsRow>
      <SettingsRow
        title="Reasoning"
        hint={!canEdit ? undefined : model.effortsSaid === undefined ? `${endpoint.name} doesn't say which levels this model takes. Switch on the ones it does.` : `${endpoint.name} says which levels it takes.`}
        control={
          canEdit ? (
            <>
              {changed ? (
                <Button size="sm" variant="quiet" onClick={() => edit({ efforts: null })}>
                  Reset
                </Button>
              ) : null}
              <span className={e.levels} role="group" aria-label="Reasoning levels">
                {LEVELS.map((l) => (
                  <button key={l} type="button" role="checkbox" aria-checked={model.efforts.includes(l)} onClick={() => flip(l)}>
                    {EFFORT_WORD[l]}
                  </button>
                ))}
              </span>
            </>
          ) : (
            <Text tone="quiet">{model.efforts.length === 0 ? "None" : model.efforts.map((l) => EFFORT_WORD[l]).join(", ")}</Text>
          )
        }
      />
      <SettingsRow
        title="Context"
        hint={model.context === undefined && canEdit ? "How much it reads at once. fleetd shortens a long chat before it is full." : undefined}
        control={
          model.context !== undefined ? (
            <Text tone="quiet">{`${tokens(model.context)} tokens`}</Text>
          ) : canEdit ? (
            <Context onSet={(context) => edit({ context, enabled: true })} />
          ) : (
            <Text tone="quiet">Not known</Text>
          )
        }
      />
      <SettingsRow title="Price" hint={model.price === undefined ? undefined : "For a million tokens, in and out."} control={<Text tone="quiet">{priceWords(model)}</Text>} />
    </SettingsSection>
  );
}

/** An ID the endpoint doesn't list: what it reads at once, then one test that adds it, switched on. */
export function AddModel({ endpoint, id, onDone }: { endpoint: AiConnection; id: string; onDone: () => void }) {
  const { addModel } = useEndpointActions();
  const [context, setContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ at: string; text: string } | undefined>(undefined);
  const run = () => {
    const size = contextOf(context);
    if (!size.ok) return setFailed({ at: "context", text: size.text });
    setFailed(undefined);
    setBusy(true);
    addModel(endpoint.id, { id, context: size.tokens }).then(
      (out) => {
        if ("id" in out) return onDone();
        setBusy(false);
        setFailed("failure" in out ? failedAt(out.failure) : { at: "model", text: `${endpoint.name} doesn't know this model` });
      },
      (x: unknown) => {
        setBusy(false);
        setFailed({ at: "other", text: errorText(x) });
      },
    );
  };
  return (
    <SettingsSection title="Model" data={{ "data-headless": "" }}>
      <form
        className={e.form}
        aria-label={`Add ${id}`}
        aria-busy={busy}
        onSubmit={(ev) => {
          ev.preventDefault();
          if (context.trim() !== "" && !busy) run();
        }}
      >
        <Field label={CONTEXT} error={failed?.at === "context" ? failed.text : undefined}>
          <Input
            mono
            autoFocus
            inputMode="numeric"
            autoComplete="off"
            placeholder="128000"
            value={context}
            readOnly={busy}
            onChange={(ev) => {
              setContext(ev.target.value);
              setFailed(undefined);
            }}
          />
        </Field>
        <div className={e.foot}>
          <Button type="submit" variant="primary" disabled={context.trim() === "" || busy}>
            {busy ? "Testing…" : "Test and add"}
          </Button>
          {failed === undefined || failed.at === "context" ? null : (
            <span className={e.wrong} role="alert">
              {failed.text}
            </span>
          )}
        </div>
      </form>
    </SettingsSection>
  );
}
