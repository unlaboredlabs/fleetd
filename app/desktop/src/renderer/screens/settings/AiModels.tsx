// Settings › AI's Models to pick from: one row per connected company, its name and how many of its models are on; the
// row opens the company's models as their own page, each a switch (on: the Leads and Agents menus, the lead's Models
// list and Auto may use it), and Add a model ID, which the hub saves only once one tiny call on it worked. The list
// is what the company's live models list offers through the workspace key, else fleetd's own. Owners and admins
// switch and add; everyone else reads. Reads `ai_models_get`, writes `ai_model_set` and `ai_model_add`.
import { useState, type FormEvent } from "react";
import type { AiCompany, AiModelsCompany, AiModelsEntry, AiModelsGetOutput } from "../../../shared/contracts";
import { useToolQuery } from "../../src/data/react";
import { Button, Input } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { ListDetail } from "./ListDetail";
import { companyName, modelKey } from "./modelsModel";
import { GroupNote, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import a from "./ai.module.css";

const noInput = {};

/** What a company's list is, in its row's hover and its page's. */
function sourceWords(c: AiModelsCompany): string {
  const name = companyName(c.company);
  return c.source === "live"
    ? `What the workspace's ${name} key offers now, from ${name}'s own models list, and the model IDs added here.`
    : `fleetd's own list of ${name}'s models, and the model IDs added here. With the workspace's ${name} key, it lists what the key offers.`;
}

/** The ID a company's models start with, as a field's example. */
const EXAMPLE: Record<string, string> = { claude: "claude-…", google: "gemini-…", openai: "gpt-…" };

export function AiModels() {
  const live = useLive();
  const read = useToolQuery("ai_models_get", noInput, { enabled: live });
  const [open, setOpen] = useState<AiCompany | null>(null);
  const view = read.data;
  const connected = view?.companies.filter((c) => c.connected) ?? [];
  const opened = view?.companies.find((c) => c.company === open);
  return (
    <SettingsSection
      title="Models to pick from"
      reveal="ai.models"
      hint="The models switched on here are the ones the Leads and Agents menus offer, the lead's Models list names and Auto picks from. A pick on a model switched off later keeps running on it."
    >
      {read.error ? <GroupNote tone="danger">{`Couldn't read the models: ${errorText(read.error)}`}</GroupNote> : null}
      {view === undefined ? null : connected.length === 0 ? (
        <GroupNote>Connect a company above to pick its models.</GroupNote>
      ) : (
        <SettingsList label="Companies' models">
          {connected.map((c) => (
            <SettingsListRow
              key={c.company}
              name={companyName(c.company)}
              label={`${companyName(c.company)} models`}
              meta={`${c.models.filter((x) => x.enabled).length} of ${c.models.length} on`}
              hint={sourceWords(c)}
              open={{ onClick: () => setOpen(c.company) }}
              data={{ "data-models": c.company }}
            />
          ))}
        </SettingsList>
      )}
      <ListDetail
        back="AI"
        onBack={() => setOpen(null)}
        detail={
          view === undefined || opened === undefined
            ? null
            : { title: `${companyName(opened.company)} models`, screen: "settings.ai.models", children: <CompanyModels view={view} company={opened} /> }
        }
      />
    </SettingsSection>
  );
}

/** A company's models, each a switch, and Add a model ID above them for owners and admins. */
function CompanyModels({ view, company }: { view: AiModelsGetOutput; company: AiModelsCompany }) {
  const live = useLive();
  const call = useHubCall();
  const refetch = useRefetch();
  const edit = view.canEdit && live;
  // A switch flipped here shows at once, until the hub's lists come back; a refusal says why on its row.
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<Record<string, string>>({});
  const flip = (x: AiModelsEntry, on: boolean) => {
    const key = modelKey(x);
    setShown((s) => ({ ...s, [key]: on }));
    setProblem(({ [key]: _gone, ...rest }) => rest);
    call("ai_model_set", { model: x.id, ...(x.fast === true ? { fast: true as const } : {}), enabled: on })
      .then(
        () => refetch(["ai_models_get", "ai_picks_get"]),
        (e: unknown) => setProblem((p) => ({ ...p, [key]: errorText(e) })),
      )
      .finally(() => setShown(({ [key]: _done, ...rest }) => rest));
  };
  return (
    <>
      {view.canEdit ? <AddModel company={company.company} disabled={!live} /> : null}
      <SettingsSection title="Models" hint={sourceWords(company)}>
        {view.canEdit ? null : <GroupNote>Only the workspace's owners and admins switch models on or off.</GroupNote>}
        {company.models.map((x) => {
          const key = modelKey(x);
          const on = shown[key] ?? x.enabled;
          const said = problem[key];
          const line =
            said !== undefined
              ? { line: `Not changed: ${said}`, lineTone: "danger" as const }
              : x.refused !== undefined
                ? { line: `Refused: ${x.refused}`, lineTone: "danger" as const }
                : !on && x.pinned === true
                  ? { line: "Off · a pick still runs on it" }
                  : {};
          return (
            <SwitchRow
              key={key}
              title={x.name}
              hint={`${x.hint === undefined ? "" : `${capital(x.hint)}. `}Its ID is ${x.id}${x.fast === true ? ", in fast mode" : ""}.${x.custom === true ? " Added in this workspace." : ""}`}
              {...line}
              checked={on}
              disabled={!edit}
              onCheckedChange={(next) => flip(x, next)}
              data={{ "data-model": key }}
            />
          );
        })}
      </SettingsSection>
    </>
  );
}

const capital = (s: string) => (s === "" ? s : s[0]!.toUpperCase() + s.slice(1));

/** Add a model ID: the provider's own ID, saved only once one tiny call on it worked; the provider's refusal otherwise. */
function AddModel({ company, disabled }: { company: AiCompany; disabled: boolean }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; tone: "danger" | "quiet" } | undefined>(undefined);
  const name = companyName(company);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const model = id.trim();
    if (model === "" || busy) return;
    setBusy(true);
    setSaid(undefined);
    call("ai_model_add", { company, model })
      .then(
        (out) => {
          setId("");
          setSaid({ text: out.next ?? `${model} is on.`, tone: "quiet" });
          refetch(["ai_models_get", "ai_picks_get"]);
        },
        (err: unknown) => setSaid({ text: errorText(err), tone: "danger" }),
      )
      .finally(() => setBusy(false));
  };
  return (
    <SettingsSection>
      <SettingsRow
        title="Add a model ID"
        hint={`Type ${name}'s own ID for a model this list doesn't have. fleetd makes one tiny call on it first and saves it only if that works.`}
        {...(said === undefined ? {} : said.tone === "danger" ? { line: said.text, lineTone: "danger" as const } : { line: said.text })}
        data={{ "data-add-model": company }}
        control={
          <form className={a.addForm} onSubmit={submit}>
            <Input
              aria-label={`${name} model ID`}
              className={a.addInput}
              mono
              placeholder={EXAMPLE[company] ?? "model-id"}
              value={id}
              disabled={disabled || busy}
              onChange={(e) => {
                setId(e.target.value);
                if (said?.tone === "danger") setSaid(undefined);
              }}
            />
            <Button type="submit" variant="secondary" disabled={disabled || busy || id.trim() === ""}>
              {busy ? "Testing…" : "Test and add"}
            </Button>
          </form>
        }
      />
    </SettingsSection>
  );
}
