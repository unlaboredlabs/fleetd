// A bot's Review (its Projects page, Safety, below How it merges): Standard, one reviewer on each PR; Auto, a new bot's
// default, where the train gives risky PRs a breaker and a second opinion beside it; or Thorough, both on every PR. The
// picked level's line, its rough cost in it, under the title. While Auto or Thorough, Second opinion below it: the
// profile that reviewer runs on, Automatic (the hub's pick) or one of the profiles on another provider, profiles alone,
// then Add profile…; with none, the hub's one line and, for an admin, the one action that gives it one. The hub decides
// both lines' facts, so the train and every app agree. Reads the project's summary (`review`) and
// project_settings_get (`secondOpinion`, `secondOpinionChoices`); writes project_settings_set.
import { useState } from "react";
import type { ProjectSettings, ReviewLevel } from "../../../shared/contracts";
import { googleConnected } from "../../../shared/agentProviders";
import { useCloudTeam } from "../../src/data/react";
import { navigate } from "../shell/navigation";
import { useAdministers } from "../admin/role";
import { Button, Segmented, Select } from "../../ui";
import { openGoogle, useGoogle } from "./GoogleSignIn";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { HintLines, SettingsRow } from "./parts";
import { settingsPath } from "../../../shared/settingsPages";
import { ADD_PROFILE } from "./profilesModel";
import { autoLabel, REVIEW_GATE, REVIEW_LEVELS, REVIEW_LINE, REVIEW_WORDS, SECOND_OPINION_WORDS, SECOND_AUTO, secondOpinionInput, secondOpinionOf } from "./reviewModel";

type Ref = { machineId: string; projectId: string };

const HINT = [
  "How deeply fleetd reviews the bot's PRs before they merge.",
  ["Standard", REVIEW_WORDS.standard],
  ["Auto", REVIEW_WORDS.auto],
  ["Thorough", REVIEW_WORDS.thorough],
  REVIEW_GATE,
] as const;

const openProviders = () => navigate({ id: "settings", tab: "hub.providers" });

/** `settings` undefined: project_settings_get hasn't answered yet. */
export function ReviewSetting({ projectRef, level, settings, locked = false }: { projectRef: Ref; level: ReviewLevel; settings: ProjectSettings | undefined; locked?: boolean }) {
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [picked, setPicked] = useState<{ to: ReviewLevel; over: ReviewLevel } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // A pick shows at once, until the hub's own word on it comes back.
  const shown = picked !== null && picked.over === level ? picked.to : level;
  const pick = (to: ReviewLevel) => {
    if (to === shown) return;
    const mine = { to, over: level };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, review: to }).then(
      () => refetch(["project_settings_get"]),
      (e: unknown) => {
        setPicked((p) => (p === mine ? null : p));
        setProblem(errorText(e));
      },
    );
  };
  return (
    <>
      <SettingsRow
        reveal="projects.review"
        title="Review"
        hint={<HintLines lines={HINT} />}
        line={problem ?? REVIEW_LINE[shown]}
        lineTone={problem === null ? undefined : "danger"}
        control={<Segmented label="Review" options={REVIEW_LEVELS} value={shown} disabled={!live || locked} onChange={pick} />}
      />
      {shown === "standard" ? null : <SecondOpinion projectRef={projectRef} settings={settings} locked={locked} />}
    </>
  );
}

/** The second opinion's profile; an older hub that doesn't say has no row. */
function SecondOpinion({ projectRef, settings, locked }: { projectRef: Ref; settings: ProjectSettings | undefined; locked: boolean }) {
  const live = useLive();
  const admin = useAdministers();
  const cloud = useCloudTeam();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const google = useGoogle();
  const [picked, setPicked] = useState<{ to: string; over: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const view = secondOpinionOf(settings);
  if (view === undefined) return null;
  const shown = picked !== null && picked.over === view.picked ? picked.to : view.picked;
  const pick = (to: string) => {
    if (to === ADD_PROFILE) return openProviders();
    if (to === shown) return;
    const mine = { to, over: view.picked };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, ...secondOpinionInput(to) }).then(
      () => refetch(["project_settings_get"]),
      (e: unknown) => {
        setPicked((p) => (p === mine ? null : p));
        setProblem(errorText(e));
      },
    );
  };
  // None to run on: Google's connect while it isn't, else a profile to add under a provider that is.
  const action = !view.none || !admin || locked ? undefined : googleConnected(google.status) === "yes" ? (
    <Button size="sm" disabled={!live} onClick={openProviders}>
      Add profile
    </Button>
  ) : (
    <Button size="sm" disabled={!live} onClick={openGoogle}>
      Connect Google
    </Button>
  );
  return (
    <SettingsRow
      title="Second opinion"
      hint={SECOND_OPINION_WORDS}
      line={problem ?? view.line}
      lineTone={problem === null ? undefined : "danger"}
      data={{ "data-second-opinion": shown }}
      control={
        view.none ? (
          action
        ) : (
          <Select
            aria-label="Second opinion"
            value={shown}
            disabled={!live || locked}
            options={[
              { value: SECOND_AUTO, label: autoLabel(view.auto), textValue: autoLabel(view.auto) },
              ...view.choices.map((name) => ({ value: name, label: name, textValue: name })),
              {
                value: ADD_PROFILE,
                label: "Add profile…",
                textValue: "Add profile…",
                ...(admin ? {} : { disabled: true, title: `An owner or admin adds profiles under each provider in ${settingsPath(cloud, "Providers")}.` }),
              },
            ]}
            onValueChange={pick}
          />
        )
      }
    />
  );
}
