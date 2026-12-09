// A bot's Review (its Projects page, Safety, below How it merges): Standard, one reviewer on each PR; Auto, a new bot's
// default, where the train gives risky PRs a breaker and a second opinion beside it; or Thorough, both on every PR. The
// picked level's line, its rough cost in it, under the title. While Auto or Thorough, Second opinion below it: the
// model that reviewer thinks with, in the same picker as Models: Auto (fleetd's pick, another company's strongest) or a
// model of any connected company at a reasoning level; with none, the hub's one line and, for an admin, Connect, to
// Settings › AI. The hub decides both lines' facts, so the train and every app agree. Reads the project's summary
// (`review`) and project_settings_get (`secondOpinion`, `secondOpinionModels`); writes project_settings_set.
import { useState } from "react";
import type { AiPick, ProjectSettings, ReviewLevel } from "../../../shared/contracts";
import { navigate } from "../shell/navigation";
import { useAdministers } from "../admin/role";
import { Button, Segmented } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { HintLines, SettingsRow } from "./parts";
import { ModelPick } from "./Models";
import { pickKey } from "./modelsModel";
import { REVIEW_GATE, REVIEW_LEVELS, REVIEW_LINE, REVIEW_WORDS, SECOND_OPINION_WORDS, secondModelInput, secondModelOf } from "./reviewModel";

type Ref = { machineId: string; projectId: string };

const HINT = [
  "How deeply fleetd reviews the bot's PRs before they merge.",
  ["Standard", REVIEW_WORDS.standard],
  ["Auto", REVIEW_WORDS.auto],
  ["Thorough", REVIEW_WORDS.thorough],
  REVIEW_GATE,
] as const;

const openAi = () => navigate({ id: "settings", tab: "ai" });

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

/** A pick with its level, to tell the hub's answer moved on from the one a pick was made over. */
const keyOf = (p: AiPick): string => ("model" in p ? `${pickKey(p)}:${p.reasoning}` : pickKey(p));

/** The second opinion's model; a hub before model picks doesn't say, and has no row. */
function SecondOpinion({ projectRef, settings, locked }: { projectRef: Ref; settings: ProjectSettings | undefined; locked: boolean }) {
  const live = useLive();
  const admin = useAdministers();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [picked, setPicked] = useState<{ to: AiPick; over: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const view = secondModelOf(settings);
  if (view === undefined) return null;
  // A pick shows at once, until the hub's own word on it comes back.
  const now = keyOf(view.value);
  const shown = picked !== null && picked.over === now ? picked.to : view.value;
  const pick = (to: AiPick) => {
    const mine = { to, over: now };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, ...secondModelInput(to) }).then(
      () => refetch(["project_settings_get"]),
      (e: unknown) => {
        setPicked((p) => (p === mine ? null : p));
        setProblem(errorText(e));
      },
    );
  };
  // None to run on: a company to connect in Settings › AI.
  const action = !admin || locked ? undefined : (
    <Button size="sm" disabled={!live} onClick={openAi}>
      Connect
    </Button>
  );
  const line = problem === null ? (view.said ? view.line : undefined) : `Not changed: ${problem}`;
  return (
    <SettingsRow
      title="Second opinion"
      hint={view.said ? SECOND_OPINION_WORDS : `${SECOND_OPINION_WORDS} ${view.line}`}
      line={line}
      lineTone={problem === null ? undefined : "danger"}
      data={{ "data-second-opinion": "model" in shown ? shown.model : "auto" }}
      control={
        view.none ? (
          action
        ) : (
          <ModelPick
            label="Second opinion"
            reasoningLabel="Second opinion's reasoning"
            models={view.models}
            auto={view.auto}
            value={shown}
            autoAgain={view.stale && picked === null}
            disabled={!live || locked}
            onChange={(p) => pick(p ?? { auto: true })}
          />
        )
      }
    />
  );
}
