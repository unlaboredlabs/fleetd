// Settings › AI's Models to pick from: one row per connected company, its name and how many of its models are on; the
// row opens the company's models as their own page, each a switch (on: the Leads and Agents menus, the lead's Models
// list and Auto may use it), and Add a model ID, which the hub saves once the key's models list names it or one tiny
// call on it worked. The list is fleetd's own current models, those the workspace key's live list serves where it has
// one. Owners and admins switch, add, and remove what was added; everyone else reads. Reads `ai_models_get`, writes `ai_model_set`,
// `ai_model_add` and `ai_model_remove`, each of which answers with the whole new list, shown at once.
import { Plus } from "lucide-react";
import { useCallback, useState, type SyntheticEvent } from "react";
import type { AiCompany, AiModelsCompany, AiModelsEntry, AiModelsGetOutput } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, Dialog, Input, Text } from "../../ui";
import { Problem } from "./claudeParts";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { ListDetail } from "./ListDetail";
import { companyName, modelKey, ULTRAFAST_AS_FAST } from "./modelsModel";
import { GroupNote, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import a from "./ai.module.css";
import e from "./endpoints/endpoints.module.css";

const noInput = {};

/** Shows a write's answer, the whole new list, at once, and refetches the picks that read it. */
function useShowModels() {
  const layer = useDataLayer();
  const refetch = useRefetch();
  return useCallback(
    (out: AiModelsGetOutput) => {
      layer.queryClient.setQueryData(layer.toolQuery("ai_models_get", noInput).queryKey, out);
      refetch(["ai_picks_get"]);
    },
    [layer, refetch],
  );
}

/** The ID a company's models start with, as a field's example. */
const EXAMPLE: Record<string, string> = { claude: "claude-…", google: "gemini-…", openai: "gpt-…", xai: "grok-…" };

export function AiModels() {
  const live = useLive();
  const read = useToolQuery("ai_models_get", noInput, { enabled: live });
  const [open, setOpen] = useState<AiCompany | null>(null);
  const view = read.data;
  const connected = view?.companies.filter((c) => c.connected) ?? [];
  const opened = view?.companies.find((c) => c.company === open);
  return (
    <SettingsSection
      title="Available models"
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
              controls={<Text size="sm" tone="quiet">{`${c.models.filter((x) => x.enabled).length} of ${c.models.length} enabled`}</Text>}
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
export function CompanyModels({ view, company, inline = false }: { view: AiModelsGetOutput; company: AiModelsCompany; inline?: boolean }) {
  const live = useLive();
  const call = useHubCall();
  const show = useShowModels();
  const edit = view.canEdit && live;
  // A switch flipped here shows at once, until the hub's answer does; a refusal says why on its row.
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<AiModelsEntry | null>(null);
  const flip = (x: AiModelsEntry, on: boolean) => {
    const key = modelKey(x);
    setShown((s) => ({ ...s, [key]: on }));
    setProblem(({ [key]: _gone, ...rest }) => rest);
    call("ai_model_set", { model: x.id, ...(x.fast === true ? { fast: true as const } : {}), enabled: on })
      .then(
        (out) => show(out),
        (e: unknown) => setProblem((p) => ({ ...p, [key]: errorText(e) })),
      )
      .finally(() => setShown(({ [key]: _done, ...rest }) => rest));
  };
  return (
    <>
      {view.canEdit && !inline ? <AddModel company={company.company} disabled={!live} /> : null}
      <SettingsSection title="Models">
        {view.canEdit && inline ? <AddModel company={company.company} disabled={!live} inline /> : null}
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
                  ? { line: `Off · still used by ${users(x.usedBy)}` }
                  : x.ultrafastAsFast === true
                    ? { line: ULTRAFAST_AS_FAST }
                    : {};
          return (
            <SwitchRow
              key={key}
              title={x.name}
              {...line}
              checked={on}
              disabled={!edit}
              onCheckedChange={(next) => flip(x, next)}
              before={
                x.custom === true && view.canEdit ? (
                  <Button variant="ghost" disabled={!live} onClick={() => setRemoving(x)}>
                    Remove
                  </Button>
                ) : undefined
              }
              data={{ "data-model": key }}
            />
          );
        })}
      </SettingsSection>
      {removing === null ? null : <RemoveModel model={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

/** Whose picks still name a switched-off model: up to two, then how many more; "a saved pick" from a hub that doesn't say. */
function users(names: readonly string[] | undefined): string {
  if (names === undefined || names.length === 0) return "a saved pick";
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
}

/** Add a model ID: the provider's own ID, saved once the key's list names it or one tiny call on it worked; the refusal otherwise. */
function AddModel({ company, disabled, inline = false }: { company: AiCompany; disabled: boolean; inline?: boolean }) {
  const call = useHubCall();
  const show = useShowModels();
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; tone: "danger" | "quiet" } | undefined>(undefined);
  const name = companyName(company);
  const submit = (ev: SyntheticEvent) => {
    ev.preventDefault();
    const model = id.trim();
    if (model === "" || busy) return;
    setBusy(true);
    setSaid(undefined);
    // The test call goes to the provider, or through a machine's `claude` for Claude, which the node gives 90 s.
    call("ai_model_add", { company, model }, { timeoutMs: 120_000 })
      .then(
        (out) => {
          setId("");
          setSaid({ text: out.next ?? `${model} is on.`, tone: "quiet" });
          show(out);
        },
        (err: unknown) => setSaid({ text: errorText(err), tone: "danger" }),
      )
      .finally(() => setBusy(false));
  };
  if (inline)
    return (
      <form onSubmit={submit} data-add-model={company}>
        <label className={e.search}>
          <Plus aria-hidden />
          <input aria-label={`${name} model ID`} placeholder="Add a model by its ID" autoComplete="off" spellCheck={false} value={id} disabled={disabled || busy} onChange={(ev) => (setId(ev.target.value), setSaid(undefined))} />
          {id.trim() === "" ? null : (
            <Button type="submit" size="sm" variant="quiet" disabled={busy}>
              {busy ? "Testing…" : "Test and add"}
            </Button>
          )}
        </label>
        {said === undefined ? null : <GroupNote {...(said.tone === "danger" ? { tone: "danger" as const } : {})}>{said.text}</GroupNote>}
      </form>
    );
  return (
    <SettingsSection title="Custom models">
      <SettingsRow
        title="Add a model ID"
        hint={`Type ${name}'s own ID for a model this list doesn't have. fleetd checks it against the key's models list, else makes one tiny call on it, and saves it only if that works.`}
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

/** Remove an added model ID, once asked: it leaves the list, and a pick on it keeps running on it. */
function RemoveModel({ model, onClose }: { model: AiModelsEntry; onClose: () => void }) {
  const call = useHubCall();
  const show = useShowModels();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = () => {
    setBusy(true);
    setError(null);
    call("ai_model_remove", { model: model.id }).then(
      (out) => {
        show(out);
        onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Remove ${model.name}?`}
      description={`${model.id} leaves this list; add it again to bring it back.${model.pinned === true ? " The picks on it keep running on it." : ""}`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={remove}>
            {busy ? "Removing…" : "Remove"}
          </Button>
        </>
      }
    >
      <Problem text={error} />
    </Dialog>
  );
}
