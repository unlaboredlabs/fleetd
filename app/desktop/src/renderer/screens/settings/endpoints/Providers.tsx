// Settings › AI & models' Providers, on a workspace that takes endpoints: one line per provider, the built-in ones
// first and in their order, then the endpoints a person added. A connected one opens its own page with everything of
// it: how it is connected and its models. One that isn't connected keeps its sign-in and key, in place. Owners and
// admins add an endpoint at the list's plus; everyone else reads the same pages.
import { useEffect, useState, type ReactNode } from "react";
import type { AiConnection, AiConnectionModel, AiModelsGetOutput } from "../../../../shared/contracts";
import { connectionModelName } from "../../../../shared/connections";
import { modelName } from "../../../../shared/modelLabel";
import { Text } from "../../../ui";
import { CompanyModels } from "../AiModels";
import { errorText } from "../hub";
import { ListDetail, type Detail } from "../ListDetail";
import { companyName } from "../modelsModel";
import { AddButton, GroupNote, SettingsList, SettingsListRow, SettingsSection } from "../parts";
import { ADD_ENDPOINT, revealNext, useWanted } from "../reveal";
import { EndpointForm } from "./EndpointForm";
import { EndpointMenu, EndpointPage, forgetTyped } from "./EndpointPage";
import { useNow } from "../../live";
import { useEndpoints, useModels } from "./data";
import { AddModel, ModelMenu, ModelPage, ModelSwitch } from "./ModelPage";
import { problemShort } from "./model";
import { ProviderPlace } from "./place";
import { useStackScroll } from "./stackScroll";
import e from "./endpoints.module.css";

export type BuiltIn = "claude" | "google" | "openai" | "xai";
type View = { at: "company"; company: BuiltIn } | { at: "add" } | { at: "edit"; id: string; noList?: boolean | undefined } | { at: "endpoint"; id: string } | { at: "id"; id: string; model: string } | { at: "model"; id: string; model: string; name: string };

const ORDER: readonly BuiltIn[] = ["claude", "google", "openai", "xai"];

/** A provider's line's end: your plan's room, then its models; what is wrong in their place. */
function Ends({ models, room, wrong }: { models: number; room?: string | undefined; wrong?: string | undefined }) {
  if (wrong !== undefined)
    return (
      <Text size="sm" tone="warning">
        {wrong}
      </Text>
    );
  return (
    <span className={e.ends}>
      {room === undefined ? null : <span>{room}</span>}
      <span>{models === 0 ? "No models on" : `${String(models)} model${models === 1 ? "" : "s"}`}</span>
    </span>
  );
}

/** One model of an endpoint, once it is read. */
function OneModel({ endpoint, id, part }: { endpoint: AiConnection; id: string; part: (model: AiConnectionModel) => ReactNode }) {
  const model = useModels(endpoint).models.find((m) => m.id === id);
  return model === undefined ? null : part(model);
}

export function Providers({ row, models }: { row: (company: BuiltIn) => ReactNode; models: AiModelsGetOutput | undefined }) {
  const { endpoints, canEdit, error } = useEndpoints();
  const now = useNow(true, 30_000);
  const [stack, setStack] = useState<readonly View[]>([]);
  const mark = useStackScroll(stack.length);
  const push = (v: View) => setStack((s) => [...s, v]);
  // Use your own endpoint, under the providers elsewhere (Ai.tsx, CompanyList), leads to the form itself.
  const asked = useWanted() === ADD_ENDPOINT && canEdit;
  const [taken, setTaken] = useState(false);
  if (asked !== taken) {
    setTaken(asked);
    if (asked) setStack([{ at: "add" }]);
  }
  useEffect(() => {
    if (asked) revealNext(null);
  }, [asked]);
  const back = () => setStack((s) => s.slice(0, -1));
  /** Where an answer waited for on `from` leads, in that page's place or over it; none once the page was left. */
  const after = (from: View, ...to: View[]) => setStack((s) => (s.at(-1) === from ? [...s.slice(0, -1), ...to] : s));

  const detailOf = (v: View | undefined): Detail | null => {
    if (v === undefined) return null;
    if (v.at === "add") return { title: "Add an endpoint", screen: "settings.ai.add", children: <EndpointForm onDone={(id) => after(v, { at: "endpoint", id })} /> };
    if (v.at === "company") {
      const company = models?.companies.find((c) => c.company === v.company);
      return {
        title: companyName(v.company),
        screen: "settings.ai.provider",
        children: (
          <>
            <SettingsSection title="Account">
              <ProviderPlace value={{ kind: "page" }}>{row(v.company)}</ProviderPlace>
            </SettingsSection>
            {models === undefined || company === undefined || !company.connected ? null : <CompanyModels view={models} company={company} inline />}
          </>
        ),
      };
    }
    const endpoint = endpoints.find((x) => x.id === v.id);
    if (endpoint === undefined) return null;
    if (v.at === "edit") return { title: `Edit ${endpoint.name}`, screen: "settings.ai.edit", children: <EndpointForm saved={endpoint} noList={v.noList} onDone={() => after(v)} /> };
    if (v.at === "id") return { title: v.model, screen: "settings.ai.id", children: <AddModel endpoint={endpoint} id={v.model} onDone={() => after(v, { at: "model", id: v.id, model: v.model, name: modelName({ name: v.model, id: connectionModelName(v.id, v.model) }, endpoint.models) })} /> };
    if (v.at === "model") {
      return {
        title: v.name,
        screen: "settings.ai.model",
        aside: canEdit ? <OneModel endpoint={endpoint} id={v.model} part={(model) => (<span className={e.aside}><ModelMenu endpoint={endpoint} model={model} onGone={() => after(v)} /><ModelSwitch endpoint={endpoint} model={model} /></span>)} /> : undefined,
        children: <OneModel endpoint={endpoint} id={v.model} part={(model) => <ModelPage endpoint={endpoint} model={model} canEdit={canEdit} />} />,
      };
    }
    return {
      title: endpoint.name,
      screen: "settings.ai.endpoint",
      aside: canEdit ? <EndpointMenu endpoint={endpoint} onEdit={() => push({ at: "edit", id: endpoint.id })} onGone={() => after(v)} /> : undefined,
      children: (
        <EndpointPage key={endpoint.id} endpoint={endpoint} canEdit={canEdit} now={now} onModel={(model, name) => push({ at: "model", id: endpoint.id, model: model.id, name })} onAdd={(model) => push({ at: "id", id: endpoint.id, model })} onEdit={(noList) => after(v, v, { at: "edit", id: endpoint.id, noList })} />
      ),
    };
  };
  const detail = detailOf(stack.at(-1));
  const under = detailOf(stack.at(-2));

  return (
    <SettingsSection title="Providers" reveal="ai.providers" aside={canEdit ? <AddButton label="Add an endpoint" onClick={() => push({ at: "add" })} /> : undefined}>
      {error === undefined ? null : <GroupNote tone="danger">{`Couldn't read the endpoints: ${errorText(error)}`}</GroupNote>}
      <SettingsList label="Providers">
        {ORDER.map((company) => {
          const its = models?.companies.find((c) => c.company === company);
          const on = its?.models.filter((m) => m.enabled).length ?? 0;
          return (
            <ProviderPlace key={company} value={{ kind: "list", ends: (room) => <Ends room={room} models={on} />, open: () => push({ at: "company", company }), models: its?.connected === true }}>
              {row(company)}
            </ProviderPlace>
          );
        })}
        {endpoints.map((x) => (
          <SettingsListRow
            key={x.id}
            name={x.name}
            label={x.name}
            controls={<Ends models={x.models.filter((m) => m.enabled).length} wrong={problemShort(x.problem, now)} />}
            open={{
              onClick: () => {
                forgetTyped(x.id);
                push({ at: "endpoint", id: x.id });
              },
            }}
            data={{ "data-company": "endpoint", "data-models": "", "data-line": "", "data-letter": Array.from(x.name.trim())[0]?.toUpperCase() }}
          />
        ))}
      </SettingsList>
      <ListDetail
        back={under?.title ?? "AI & models"}
        onBack={back}
        onClose={() => setStack([])}
        detail={
          detail === null
            ? null
            : {
                ...detail,
                children: (
                  <>
                    <span ref={mark} hidden />
                    {detail.children}
                  </>
                ),
              }
        }
      />
    </SettingsSection>
  );
}
