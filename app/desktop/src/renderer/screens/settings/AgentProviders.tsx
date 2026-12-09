// Settings › AI's profiles, until the Leads and Agents picks replace them: the workspace's Which profile for what
// (ProfileGuide.tsx), then each provider's task profiles (Profiles.tsx) under its name, each opening its editor in its
// place, and Add profile at the section's end of its label. How each provider is connected is the companies' rows above
// them (Ai.tsx).
import { useState } from "react";
import { AGENT_PROVIDERS, googleConnected, providerOf, type AgentProvider } from "../../../shared/agentProviders";
import { useToolQuery } from "../../src/data/react";
import { useGoogle } from "./GoogleSignIn";
import { errorText, useLive } from "./hub";
import { AddButton, GroupNote, SettingsSection } from "./parts";
import { WorkspaceGuide } from "./ProfileGuide";
import { ProviderProfiles, type Editing } from "./Profiles";

const noInput = {};

export function ProfileSections() {
  const live = useLive();
  const profiles = useToolQuery("profiles_list", noInput, { enabled: live });
  const models = profiles.data?.models ?? [];
  const google = useGoogle();
  // One profile's editor open on the page at a time, and what the hub said of the last change.
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  const [echo, setEcho] = useState<string | undefined>(undefined);
  const edit = (next: Editing) => (setEcho(undefined), setEditing(next));
  const done = (said: string | undefined) => (setEditing(undefined), setEcho(said));
  const provider = (p: AgentProvider, first: boolean) => {
    // A provider with no model to offer has no profile to add.
    const canAdd = profiles.data !== undefined && models.some((m) => providerOf(m.id).id === p.id);
    const adding = editing?.kind === "new" && editing.provider === p.id;
    return (
      <SettingsSection
        key={p.id}
        title={`${p.name} profiles`}
        reveal={first ? "hub.profiles" : undefined}
        data={{ "data-provider-group": p.id }}
        aside={canAdd ? <AddButton label={`Add ${p.name} profile`} disabled={!live || adding} onClick={() => edit({ kind: "new", provider: p.id })} /> : undefined}
      >
        {profiles.data === undefined ? null : (
          <ProviderProfiles
            provider={p}
            view={profiles.data}
            unusable={p.id === "google" && googleConnected(google.status) === "no"}
            editing={editing}
            onEdit={(pid) => edit({ kind: "edit", id: pid })}
            onDone={done}
          />
        )}
      </SettingsSection>
    );
  };
  return (
    <>
      <WorkspaceGuide />
      {profiles.error ? <GroupNote tone="danger">{`Couldn't read the profiles: ${errorText(profiles.error)}`}</GroupNote> : null}
      {AGENT_PROVIDERS.map((p, ix) => provider(p, ix === 0))}
      {echo === undefined ? null : (
        <GroupNote>
          <span role="status">{echo}</span>
        </GroupNote>
      )}
    </>
  );
}
