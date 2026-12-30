// Settings › Rules & access › "How changes land": one row per repo with the two choices ("Pull requests" or
// "In fleetd"), the server's own lines under it, and the second choice greyed out with its reason (and link, when
// given) when the server says the repo can't use it yet. Not rendered at all when an older server sends no `landing`
// array.
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import type { KnownLanding, ProjectRef, RepoLanding } from "../../../shared/contracts";
import { hostOf, isWebUrl, repoText } from "../../../shared/gitHost";
import { Button, Segmented, Text } from "../../ui";
import { WithCode } from "../prs/Bits";
import { openExternal } from "../prs/PrDetail";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { FLEETD_LANDING_DESCRIPTION, LANDING_CHOICES, LANDING_TITLE, landingOf, sharedLandingText } from "./howChangesLandModel";
import { SettingsRow, SettingsSection } from "./parts";
import s from "./settings.module.css";

interface HowChangesLandSectionProps {
  readonly projectRef: ProjectRef;
  readonly entries: readonly RepoLanding[] | undefined;
  readonly locked?: boolean;
}

/** One titled card on Rules & access, rendered only when the server sends `landing` entries. */
export function HowChangesLandSection({ projectRef, entries, locked = false }: HowChangesLandSectionProps) {
  if (entries === undefined || entries.length === 0) return null;
  return (
    <SettingsSection title={LANDING_TITLE} data={{ "data-part": "projects.landing" }}>
      {entries.map((entry, index) => (
        <RepoLandingRow key={entry.repo} projectRef={projectRef} entry={entry} locked={locked} reveal={index === 0 ? "projects.landing" : undefined} />
      ))}
    </SettingsSection>
  );
}

function RepoLandingRow({
  projectRef,
  entry,
  locked,
  reveal,
}: {
  projectRef: ProjectRef;
  entry: RepoLanding;
  locked: boolean;
  reveal?: string | undefined;
}) {
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const current = landingOf(entry.how);
  const [picked, setPicked] = useState<{ to: KnownLanding; over: KnownLanding } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = picked !== null && picked.over === current ? picked.to : current;

  const rowDisabled = !live || locked || !entry.canSet;
  const cant = entry.cant;
  const host = hostOf(entry.repo);
  const shared = sharedLandingText(entry.sharedWith);
  const notes = entry.notes?.filter((n) => n.trim() !== "") ?? [];

  const options = LANDING_CHOICES.map((c) =>
    c.value === "fleetd" && cant !== undefined ? { ...c, disabled: true, title: cant.line } : c,
  );

  const pick = (to: KnownLanding) => {
    if (to === shown || rowDisabled) return;
    if (to === "fleetd" && cant !== undefined) return;
    const mine = { to, over: current };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, landing: { repo: entry.repo, how: to } }).then(
      () => refetch(["project_settings_get"]),
      (e: unknown) => {
        setPicked((p) => (p === mine ? null : p));
        setProblem(errorText(e));
      },
    );
  };

  const hasBelow = problem !== null || cant !== undefined || shown === "fleetd" || notes.length > 0 || shared !== undefined;

  const repoLabel = repoText(entry.repo);

  return (
    <SettingsRow
      reveal={reveal}
      title={<span className={s.landingRepo}>{repoLabel}</span>}
      label={repoLabel}
      data={{ "data-landing-repo": entry.repo, ...(cant !== undefined ? { "data-landing-cant": cant.why } : {}) }}
      control={
        <Segmented
          label={`${LANDING_TITLE} for ${repoLabel}`}
          options={options}
          value={shown}
          disabled={rowDisabled}
          onChange={pick}
        />
      }
    >
      {hasBelow ? (
        <div className={s.landingNotes}>
          {problem !== null ? (
            <div role="alert">
              <Text size="sm" tone="danger">
                {problem}
              </Text>
            </div>
          ) : null}
          {cant !== undefined ? (
            <div className={s.landingCant}>
              <Text size="sm" tone="quiet">
                <WithCode text={cant.line} />
              </Text>
              {isWebUrl(cant.url) ? (
                <Button variant="quiet" size="sm" icon={<ExternalLink aria-hidden />} onClick={() => openExternal(cant.url ?? "", entry.repo)}>
                  {`Open on ${host.name}`}
                </Button>
              ) : null}
            </div>
          ) : null}
          {shown === "fleetd" ? (
            <Text size="sm" tone="quiet">
              {FLEETD_LANDING_DESCRIPTION}
            </Text>
          ) : null}
          {notes.map((line, i) => (
            <Text key={i} size="sm" tone="quiet">
              <WithCode text={line} />
            </Text>
          ))}
          {shared !== undefined ? (
            <Text size="sm" tone="quiet">
              {shared}
            </Text>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
