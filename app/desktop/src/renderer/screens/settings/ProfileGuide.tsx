// Which profile for what: one free text on which task profile to use for what, which each bot's lead reads to pick a
// profile. The workspace's, on top of Settings › Providers (profiles_list's guide, profiles_guide_set: an owner's or
// admin's), and a bot's own on its Agents page (project_settings_set profileGuide), which its lead reads instead; empty,
// the bot follows the workspace's, which shows greyed in its box. A key that can't change the bot (project_settings_get's
// readOnly) reads it with nothing to type into.
import { useState } from "react";
import type { ProjectRef } from "../../../shared/contracts";
import { Button, Text, Textarea } from "../../ui";
import { useToolQuery } from "../../src/data/react";
import { useAdministers } from "../admin/role";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { GroupNote, SettingsSection } from "./parts";
import s from "./settings.module.css";

export const GUIDE_TITLE = "Which profile for what";
const noInput = {};

type Echo = { ok: boolean; text: string };

/** A saved text, what's typed over it, Save and Discard changes once it differs, and what the last save said. */
function GuideBox(props: {
  label: string;
  saved: string;
  placeholder: string;
  readOnly: boolean;
  save: (text: string) => Promise<{ next?: string }>;
}) {
  const [draft, setDraft] = useState<{ from: string; text: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<Echo | undefined>(undefined);
  // A draft typed over an older text stays; an untouched one follows what the hub says now.
  const text = draft !== undefined && draft.text !== draft.from ? draft.text : props.saved;
  const dirty = text !== props.saved;
  const save = () => {
    setBusy(true);
    setEcho(undefined);
    props.save(text).then(
      (out) => {
        setBusy(false);
        setDraft(undefined);
        setEcho({ ok: true, text: out.next ?? "Saved." });
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: `Not saved: ${errorText(e)}` });
      },
    );
  };
  return (
    <>
      <Textarea
        aria-label={props.label}
        value={text}
        readOnly={props.readOnly}
        disabled={busy}
        minRows={3}
        maxRows={16}
        maxLength={4000}
        placeholder={props.placeholder}
        onChange={(e) => setDraft({ from: props.saved, text: e.target.value })}
      />
      {dirty || busy ? (
        <div className={s.actions}>
          <Button variant="primary" disabled={!dirty || busy} onClick={save}>
            {busy ? "Saving…" : "Save"}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>
            Discard changes
          </Button>
        </div>
      ) : null}
      <div role="status">
        {echo === undefined ? null : (
          <Text size="xs" tone={echo.ok ? "quiet" : "danger"}>
            {echo.text}
          </Text>
        )}
      </div>
    </>
  );
}

/** Settings › Providers, on top: the workspace's text. A member reads it; an owner or admin changes it. */
export function WorkspaceGuide() {
  const live = useLive();
  const admin = useAdministers();
  const call = useHubCall();
  const refetch = useRefetch();
  const list = useToolQuery("profiles_list", noInput, { enabled: live });
  const view = list.data;
  return (
    <SettingsSection
      title={GUIDE_TITLE}
      reveal="hub.profile-guide"
      data={{ "data-guide": "workspace" }}
      hint={`Every bot's lead reads this to pick a profile for each agent, unless the bot has its own on its Agents page.${admin ? "" : " Owners and admins change it."}`}
      bare
    >
      {view === undefined ? null : (
        <GuideBox
          label={GUIDE_TITLE}
          saved={view.guide ?? ""}
          readOnly={!admin}
          placeholder={admin ? "e.g. medium: renames, doc fixes and cleanup. high: everything else." : "Nothing written yet."}
          save={(guide) =>
            call("profiles_guide_set", { guide }).then((out) => {
              refetch(["profiles_list"]);
              return out;
            })
          }
        />
      )}
    </SettingsSection>
  );
}

/** A bot's Agents page: its own text, which its lead reads instead of the workspace's; empty follows the workspace's. */
export function BotGuide({ projectRef }: { projectRef: ProjectRef }) {
  const live = useLive();
  const call = useHubCall();
  const refetch = useRefetch();
  const read = useToolQuery("project_settings_get", { machineId: projectRef.machineId, projectId: projectRef.projectId }, { enabled: live });
  const workspace = useToolQuery("profiles_list", noInput, { enabled: live }).data?.guide ?? "";
  const settings = read.data?.settings;
  // A key the hub lets read this bot but not change it gets the text with nothing to type into.
  const readOnly = read.data?.readOnly === true;
  return (
    <SettingsSection
      title={GUIDE_TITLE}
      reveal="agents.profile-guide"
      data={{ "data-guide": "bot" }}
      hint={`Its lead reads this instead of the workspace's text on Providers. Leave it empty to follow the workspace's, shown greyed.${readOnly ? " This app's key can't change this bot's settings." : ""}`}
      bare
    >
      {read.error ? (
        <GroupNote tone="danger">{`Couldn't read it: ${errorText(read.error)}`}</GroupNote>
      ) : settings === undefined ? null : (
        <GuideBox
          label={`${GUIDE_TITLE} for this bot`}
          saved={settings.profileGuide ?? ""}
          readOnly={readOnly}
          placeholder={workspace === "" ? "e.g. medium: anything in docs/." : workspace}
          save={(profileGuide) =>
            call("project_settings_set", { ...projectRef, profileGuide }).then((out) => {
              refetch(["project_settings_get"]);
              return out;
            })
          }
        />
      )}
    </SettingsSection>
  );
}
