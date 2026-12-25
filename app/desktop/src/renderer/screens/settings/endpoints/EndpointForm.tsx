// Add an endpoint, or change one: its address and key, a name that follows the address, and the one test that saves it.
// Nothing is kept until the test passes. What the test finds wrong stands under the field it is about; an address that
// lists no models asks for one, with how much it reads at once.
import { useRef, useState } from "react";
import { Button, Field, Input, SecretInput } from "../../../ui";
import { errorText } from "../hub";
import { SettingsSection } from "../parts";
import type { AiConnection } from "../../../../shared/contracts";
import { useEndpointActions } from "./data";
import { contextOf, movedTo, nameFor, wholeAddress } from "./model";
import e from "./endpoints.module.css";

type At = "address" | "key" | "model" | "context" | "noList" | "other";
type Failed = { at: At; text: string };
const NO_LIST: Failed = { at: "noList", text: "This address doesn't list its models. Type one to test it with." };
/** How much a bot's first request holds, nearly all of it fleetd's instructions: minutes of reading for a model on a CPU. */
const FIRST_MESSAGE = "The first message is about 20,000 tokens: use a GPU or a hosted model.";
const FIELDS: ReadonlySet<string> = new Set(["address", "key", "model", "context"]);
/** What the hub's test says, by its field; one this page doesn't know stands beside the button. */
export const failedAt = ({ at, text }: { at: string; text: string }): Failed => ({ at: FIELDS.has(at) ? (at as At) : "other", text });

/** `noList`: its last test found no list of models, so it asks for one at once. */
export function EndpointForm({ saved, noList = false, onDone }: { saved?: AiConnection | undefined; noList?: boolean | undefined; onDone: (id: string) => void }) {
  const { save } = useEndpointActions();
  const [address, setAddress] = useState(saved?.address ?? "");
  const [key, setKey] = useState("");
  const [typedName, setName] = useState<string | undefined>(saved?.name);
  // The name follows the address once that is typed, not letter by letter.
  const [typing, setTyping] = useState(false);
  // A name nobody typed gives way to the one being typed, instead of running into it.
  const [naming, setNaming] = useState(false);
  // Asked only once the test finds no list of models.
  const [model, setModel] = useState<string | undefined>(noList ? "" : undefined);
  const [context, setContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Failed | undefined>(noList ? NO_LIST : undefined);
  const name = typedName ?? nameFor(address);
  // On another host the saved key is asked for again. Left empty there, the endpoint is tested without one.
  const moved = saved?.hasKey === true ? movedTo(saved.address, address) : undefined;
  const ready = address.trim() !== "" && name.trim() !== "" && model?.trim() !== "" && (model === undefined || context.trim() !== "");
  const fields = useRef<HTMLDivElement>(null);
  const run = () => {
    const size = model === undefined ? undefined : contextOf(context);
    if (size?.ok === false) return setFailed({ at: "context", text: size.text });
    setFailed(undefined);
    setBusy(true);
    save({ id: saved?.id, name: name.trim(), address: wholeAddress(address), key, noKey: moved !== undefined, model: model === undefined || size === undefined ? undefined : { id: model.trim(), context: size.tokens } }).then(
      (out) => {
        if ("id" in out) return onDone(out.id);
        setBusy(false);
        if ("needsModel" in out) {
          setModel((was) => was ?? "");
          return setFailed(NO_LIST);
        }
        const said = failedAt(out.failure);
        // No model was asked for: what is wrong with all of them is wrong with the address.
        const now: Failed = said.at === "model" && model === undefined ? { ...said, at: "address" } : said;
        setFailed(now);
        fields.current?.querySelector<HTMLInputElement>(`[data-field="${now.at}"] input`)?.focus();
      },
      (x: unknown) => {
        setBusy(false);
        setFailed({ at: "other", text: errorText(x) });
      },
    );
  };
  const clear = (...parts: At[]) => failed !== undefined && (failed.at === "other" || parts.includes(failed.at)) && setFailed(undefined);
  const error = (part: At) => (failed?.at === part ? failed.text : undefined);
  return (
    <SettingsSection title="Connection" data={{ "data-headless": "" }}>
      <form
        className={e.form}
        aria-label={saved === undefined ? "Add an endpoint" : `Edit ${saved.name}`}
        aria-busy={busy}
        onSubmit={(ev) => {
          ev.preventDefault();
          if (ready && !busy) run();
        }}
      >
        <div ref={fields} className={e.fields}>
          <div data-field="address">
            <Field label="Address" error={error("address")}>
              <Input
                mono
                autoFocus={saved === undefined}
                placeholder="https://"
                autoComplete="off"
                spellCheck={false}
                value={address}
                readOnly={busy}
                onChange={(ev) => {
                  setAddress(ev.target.value);
                  setTyping(true);
                  // Another address may list its models.
                  setModel(undefined);
                  clear("address", "key", "noList", "model", "context");
                }}
                onBlur={() => setTyping(false)}
              />
            </Field>
          </div>
          <div data-field="key">
            <Field label="API key" error={error("key")}>
              <SecretInput
                mono
                autoFocus={saved?.problem?.kind === "key"}
                aria-label="API key"
                placeholder={moved !== undefined ? `The key for ${moved}` : saved?.hasKey === true ? "Leave empty to keep the saved key" : "None"}
                value={key}
                readOnly={busy}
                onChange={(ev) => {
                  setKey(ev.target.value);
                  clear("key");
                }}
              />
            </Field>
          </div>
          <div data-field="name">
            <Field label="Name">
              <Input
                value={typedName ?? (typing || naming ? "" : name)}
                placeholder={name}
                readOnly={busy}
                autoComplete="off"
                onFocus={() => setNaming(true)}
                onBlur={() => setNaming(false)}
                onChange={(ev) => {
                  setName(ev.target.value === "" ? undefined : ev.target.value);
                  clear();
                }}
              />
            </Field>
          </div>
          {model === undefined ? null : (
            <div>
              <div className={e.two}>
                <div data-field="model">
                  <Field label="Model ID" error={error("model")}>
                    <Input
                      mono
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                      value={model}
                      readOnly={busy}
                      onChange={(ev) => {
                        setModel(ev.target.value);
                        clear("model");
                      }}
                    />
                  </Field>
                </div>
                <div data-field="context">
                  <Field label="Context in tokens" error={error("context")}>
                    <Input
                      mono
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="128000"
                      value={context}
                      readOnly={busy}
                      onChange={(ev) => {
                        setContext(ev.target.value);
                        clear("context");
                      }}
                    />
                  </Field>
                </div>
              </div>
              {failed?.at === "noList" ? (
                <p className={e.why} role="status">
                  {failed.text}
                </p>
              ) : null}
            </div>
          )}
          {saved === undefined ? <p className={e.why}>{FIRST_MESSAGE}</p> : null}
        </div>
        <div className={e.foot}>
          <Button type="submit" variant="primary" disabled={!ready || busy}>
            {busy ? "Testing…" : saved === undefined ? "Test and add" : "Test and save"}
          </Button>
          {failed?.at === "other" ? (
            <span className={e.wrong} role="alert">
              {failed.text}
            </span>
          ) : null}
        </div>
      </form>
    </SettingsSection>
  );
}
