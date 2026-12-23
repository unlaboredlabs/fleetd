import { useState } from "react";
import type { AiPreset, AiPresetsGetOutput, Effort, KnownAiSpeed } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { connectionModel } from "../../../shared/connections";
import { modelFrom } from "../../../shared/modelLabel";
import { Button, Input, Select } from "../../ui";
import { chipText, offered } from "../chat/modelChips";
import { errorText, useHubCall } from "./hub";
import { GroupNote, SettingsList, SettingsListRow, SettingsSection } from "./parts";
import s from "./ai.module.css";

export function Presets() {
  const layer = useDataLayer();
  const call = useHubCall();
  const catalog = useToolQuery("ai_chip_catalog", {});
  const read = useToolQuery("ai_presets_get", {});
  const models = catalog.data?.models ?? [];
  const presets = read.data?.presets ?? [];
  const [editing, setEditing] = useState<AiPreset | "add">();
  const [name, setName] = useState("");
  const [id, setId] = useState<string>();
  const [effort, setEffort] = useState<Effort | "default">("default");
  const [speed, setSpeed] = useState<KnownAiSpeed | "standard">("standard");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const model = models.find((entry) => entry.model === id) ?? models[0];
  const start = (preset: AiPreset | "add") => {
    setEditing(preset);
    setError(undefined);
    setName(preset === "add" ? "" : preset.name);
    setId(models[0]?.model);
    setEffort("default");
    setSpeed("standard");
  };
  const save = (write: Promise<AiPresetsGetOutput>) => {
    setError(undefined);
    setBusy(true);
    void write.then(async (result) => {
      const { queryKey } = layer.toolQuery("ai_presets_get", {});
      await layer.queryClient.cancelQueries({ queryKey });
      layer.queryClient.setQueryData(queryKey, result);
      setEditing(undefined);
    }, (reason: unknown) => setError(errorText(reason))).finally(() => setBusy(false));
  };
  const form = editing !== undefined ? (
    <form className={s.addForm} onSubmit={(event) => {
      event.preventDefault();
      if (busy || !name.trim()) return;
      if (editing !== "add") save(call("ai_preset_rename", { name: editing.name, newName: name.trim() }));
      else if (model) save(call("ai_preset_add", {
        name: name.trim(), model: model.model,
        ...(effort === "default" ? {} : { effort }),
        ...(speed === "standard" ? {} : { speed }),
      }));
    }}>
      <Input aria-label="Preset name" placeholder="Name" className={s.presetName} maxLength={64} autoFocus disabled={busy} value={name} onChange={(event) => setName(event.target.value)} />
      {editing === "add" && model ? (
        <>
          <Select aria-label="Model" value={model.model} disabled={busy} options={models.map((entry) => ({ value: entry.model, label: modelFrom(entry) }))} onValueChange={(value) => {
            setId(value);
            setEffort("default");
            setSpeed("standard");
          }} />
          {model.efforts.length ? <Select<Effort | "default"> aria-label="Effort" value={effort} disabled={busy} onValueChange={setEffort} options={[
            { value: "default", label: "Default effort" }, ...model.efforts.map((value) => ({ value, label: value })),
          ]} /> : null}
          {model.speeds.length ? <Select<KnownAiSpeed | "standard"> aria-label="Speed" value={speed} disabled={busy} onValueChange={setSpeed} options={[
            { value: "standard", label: "Standard" }, ...model.speeds.map((value) => ({ value, label: value })),
          ]} /> : null}
        </>
      ) : null}
      <Button type="submit" variant="primary" disabled={busy || !name.trim() || (editing === "add" ? !model : name.trim() === editing.name)}>Save</Button>
      <Button variant="ghost" disabled={busy} onClick={() => { setEditing(undefined); setError(undefined); }}>Cancel</Button>
    </form>
  ) : null;
  const problem = read.error ?? catalog.error;
  return (
    <SettingsSection title="Presets" reveal="ai.presets" intro="Type / in chat to pick one of your saved models and settings."
      aside={editing === undefined ? <Button disabled={busy || !models.length || !read.data} onClick={() => start("add")}>Add preset</Button> : null}>
      {problem || error ? <GroupNote tone="danger">{problem ? errorText(problem) : error}</GroupNote> : null}
      {catalog.data && !models.length ? <GroupNote>Connect a model to add a preset.</GroupNote> : null}
      {editing === "add" ? form : null}
      {presets.length ? (
        <SettingsList label="Presets">
          {presets.map((preset) => {
            const entry = models.find((candidate) => offered(candidate, preset));
            const rename = editing && editing !== "add" && editing.name === preset.name;
            return (
              <SettingsListRow key={preset.name} label={preset.name} name={preset.name}
                meta={chipText(entry === undefined ? (connectionModel(preset.model)?.model ?? preset.model) : modelFrom(entry), preset)}
                state={!entry ? { word: "Unavailable", tone: "quiet" } : undefined}
                controls={rename ? form : <>
                  <Button variant="ghost" disabled={busy || !!editing} onClick={() => start(preset)}>Rename</Button>
                  <Button variant="ghost" disabled={busy || !!editing} onClick={() => save(call("ai_preset_delete", { name: preset.name }))}>Delete</Button>
                </>} />
            );
          })}
        </SettingsList>
      ) : null}
    </SettingsSection>
  );
}
