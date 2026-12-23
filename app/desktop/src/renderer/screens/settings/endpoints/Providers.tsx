// Settings › AI & models' Providers (prototype): one line per provider, the built-in ones first and in their order, then
// the endpoints a person added. A connected one opens its own page, with everything of it: how it is connected, its
// models and its tool's options. One that isn't connected keeps today's sign-in and key, in place.
import { useState, type ReactNode } from "react";
import type { AiModelsGetOutput } from "../../../../shared/contracts";
import { Text } from "../../../ui";
import { CompanyModels } from "../AiModels";
import { ListDetail, type Detail } from "../ListDetail";
import { AddButton, SettingsList, SettingsListRow, SettingsSection } from "../parts";
import { EndpointForm, EndpointMenu, EndpointPage, ModelPage, ModelSwitch, OptionsRow, useStackScroll, forgetTyped } from "./Endpoints";
import { OptionsPage, ResetOptions } from "./Options";
import { ProviderPlace } from "./place";
import { droppedCount, type Endpoint, optionCount, TOOL_NAME, type Tool, useProto } from "./store";
import e from "./endpoints.module.css";

type BuiltIn = "claude" | "google" | "openai" | "xai";
type View = { at: "company"; company: BuiltIn } | { at: "add" } | { at: "edit"; id: string } | { at: "endpoint"; id: string } | { at: "model"; id: string; model: string } | { at: "options"; tool: Tool };

const ORDER: readonly BuiltIn[] = ["claude", "google", "openai", "xai"];
const NAME: Record<BuiltIn, string> = { claude: "Claude", google: "Google Antigravity", openai: "OpenAI", xai: "Grok Build" };
/** The tool whose options a built-in provider's page holds. */
const TOOL: Partial<Record<BuiltIn, Tool>> = { claude: "claude-code", openai: "codex" };

const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** A provider's line's end: its options where some are set, then its models; what is wrong in their place. */
function Ends({ models, options = 0, room, wrong }: { models: number; options?: number; room?: string | undefined; wrong?: string | undefined }) {
  if (wrong !== undefined)
    return (
      <Text size="sm" tone="warning">
        {wrong}
      </Text>
    );
  return (
    <span className={e.ends}>
      {room === undefined ? null : <span>{room}</span>}
      {options === 0 ? null : <span>{many(options, "option")}</span>}
      <span>{models === 0 ? "No models on" : many(models, "model")}</span>
    </span>
  );
}

export function Providers({ row, models, canEdit }: { row: (company: BuiltIn) => ReactNode; models: AiModelsGetOutput | undefined; canEdit: boolean }) {
  const { endpoints, options } = useProto();
  const [stack, setStack] = useState<readonly View[]>([]);
  const mark = useStackScroll(stack.length);
  const push = (v: View) => setStack((s) => [...s, v]);
  const back = () => setStack((s) => s.slice(0, -1));
  const to = (v: View) => setStack((s) => [...s.slice(0, -1), v]);
  const of = (id: string): Endpoint | undefined => endpoints.find((x) => x.id === id);

  const detailOf = (v: View | undefined): Detail | null => {
    if (v === undefined) return null;
    if (v.at === "add") return { title: "Add an endpoint", screen: "settings.ai.add", children: <EndpointForm onDone={(id) => to({ at: "endpoint", id })} /> };
    if (v.at === "options") return { title: `${TOOL_NAME[v.tool]} options`, screen: "settings.ai.options", aside: <ResetOptions tool={v.tool} />, children: <OptionsPage tool={v.tool} /> };
    if (v.at === "company") {
      const company = models?.companies.find((c) => c.company === v.company);
      const tool = TOOL[v.company];
      return {
        title: NAME[v.company],
        screen: "settings.ai.provider",
        children: (
          <>
            <SettingsSection title="Account">
              <ProviderPlace value={{ kind: "page" }}>{row(v.company)}</ProviderPlace>
              {tool === undefined || !canEdit ? null : <OptionsRow tool={tool} onOpen={() => push({ at: "options", tool })} />}
            </SettingsSection>
            {models === undefined || company === undefined ? null : <CompanyModels view={models} company={company} inline />}
          </>
        ),
      };
    }
    const endpoint = of(v.id);
    if (endpoint === undefined) return null;
    if (v.at === "edit") return { title: `Edit ${endpoint.name}`, screen: "settings.ai.edit", children: <EndpointForm saved={endpoint} onDone={back} /> };
    if (v.at === "model") {
      const model = endpoint.models.find((m) => m.id === v.model);
      return model === undefined ? null : { title: model.name, screen: "settings.ai.model", aside: <ModelSwitch endpoint={endpoint} model={model} />, children: <ModelPage endpoint={endpoint} model={model} /> };
    }
    return {
      title: endpoint.name,
      screen: "settings.ai.endpoint",
      aside: <EndpointMenu endpoint={endpoint} onEdit={() => push({ at: "edit", id: endpoint.id })} onGone={() => setStack([])} />,
      children: <EndpointPage key={endpoint.id} endpoint={endpoint} onModel={(model) => push({ at: "model", id: endpoint.id, model })} onOptions={(tool) => push({ at: "options", tool })} onEdit={() => push({ at: "edit", id: endpoint.id })} />,
    };
  };
  const detail = detailOf(stack.at(-1));
  const under = detailOf(stack.at(-2));

  return (
    <SettingsSection title="Providers" reveal="ai" aside={canEdit ? <AddButton label="Add an endpoint" onClick={() => push({ at: "add" })} /> : undefined}>
      <SettingsList label="Providers">
        {ORDER.map((company) => {
          const tool = TOOL[company];
          const wrong = tool !== undefined && droppedCount(options[tool]) > 0 ? "Flag dropped" : undefined;
          const on = models?.companies.find((c) => c.company === company)?.models.filter((m) => m.enabled).length ?? 0;
          return (
            <ProviderPlace key={company} value={{ kind: "list", ends: (room) => <Ends room={room} models={on} options={tool === undefined ? 0 : optionCount(options[tool])} wrong={wrong} />, open: () => push({ at: "company", company }) }}>
              {row(company)}
            </ProviderPlace>
          );
        })}
        {endpoints.map((x) => (
          <SettingsListRow
            key={x.id}
            name={x.name}
            label={x.name}
            icon={undefined}
            controls={<Ends models={x.models.filter((m) => m.on).length} wrong={x.problem?.short} />}
            open={{ onClick: () => (forgetTyped(x.id), push({ at: "endpoint", id: x.id })) }}
            data={{ "data-company": "endpoint", "data-models": "", "data-line": "", "data-letter": x.name.slice(0, 1).toUpperCase() }}
          />
        ))}
      </SettingsList>
      <ListDetail
        back={under?.title ?? "AI & models"}
        onBack={back}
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
