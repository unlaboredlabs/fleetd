// The direction not taken (prototype): models first. One card lists every model switched on, whoever it comes from,
// with a search on top; providers are only headings with their own menu.
import { Search } from "lucide-react";
import { useState } from "react";
import { useToolQuery } from "../../../src/data/react";
import { Button, Text, Toggle } from "../../../ui";
import { companyName } from "../modelsModel";
import { AddButton, SettingsSection } from "../parts";
import { editModel, useProto } from "./store";
import e from "./endpoints.module.css";

const noInput = {};

export function ModelsFirst() {
  const { endpoints } = useProto();
  const [query, setQuery] = useState("");
  const read = useToolQuery("ai_models_get", noInput).data;
  const groups = [
    ...(read?.companies.filter((c) => c.connected) ?? []).map((c) => ({ id: c.company, name: companyName(c.company), models: c.models.map((m) => ({ id: m.id, name: m.name, on: m.enabled, flip: undefined as ((on: boolean) => void) | undefined })) })),
    ...endpoints.map((x) => ({ id: x.id, name: x.name, models: x.models.filter((m) => m.on).map((m) => ({ id: m.id, name: m.name, on: m.on, flip: (on: boolean) => editModel(x.id, m.id, { on }) })) })),
  ];
  const rest = read?.companies.filter((c) => !c.connected) ?? [];
  return (
    <SettingsSection title="Models" reveal="ai" aside={<AddButton label="Add a provider" />}>
      <label className={e.search}>
        <Search aria-hidden />
        <input aria-label="Search models" placeholder="Search models" value={query} onChange={(ev) => setQuery(ev.target.value)} />
      </label>
      {groups.map((g) => (
        <div key={g.id} role="group" aria-label={g.name}>
          <div className={e.maker}>{g.name}</div>
          {g.models
            .filter((m) => m.name.toLowerCase().includes(query.toLowerCase()))
            .map((m) => (
              <div key={m.id} className={e.model}>
                <span className={e.modelName}>{m.name}</span>
                <Toggle aria-label={m.name} checked={m.on} onCheckedChange={(on) => m.flip?.(on)} />
              </div>
            ))}
        </div>
      ))}
      {rest.map((c) => (
        <div key={c.company} className={e.model}>
          <Text tone="quiet">{companyName(c.company)}</Text>
          <span style={{ flex: 1 }} />
          <Button size="sm">Sign in</Button>
        </div>
      ))}
    </SettingsSection>
  );
}
