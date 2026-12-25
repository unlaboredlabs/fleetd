// The steps panel and its live reader. The line that opens it stays in WakeRow.
import { useEffect, useRef, useState } from "react";
import { turnClock } from "../../../shared/wake";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { plainWords, StepText } from "../agents/StepText";
import type { ProjectRef } from "./slots";
import { watchTurnSteps, type StepView } from "./turnSteps";
import { useHubNow } from "./wake";
import s from "./wake.module.css";

type StepProps = { project: ProjectRef; doing: string | undefined };

export function RecentSteps({ project, since, doing }: StepProps & { since: number | undefined }) {
  const layer = useDataLayer();
  const generation = useData((state) => state.fresh && state.hub.phase === "live" ? state.generation : undefined);
  const started = useData((state) => state.events.findLast((event) => event.type === "lead.started" && event.machineId === project.machineId && event.projectId === project.projectId)?.seq);
  const [attempt, setAttempt] = useState(0);
  if (generation === undefined) return <div className={s.stepsNote}>Waiting for the workspace to reconnect.</div>;
  if (since === undefined) return <div className={s.stepsNote}>{doing ?? "No steps yet."}</div>;
  const scope = JSON.stringify([layer.hub, projectKey(project), since, started, generation, attempt]);
  return <StepList key={scope} project={project} since={since} doing={doing} retry={() => setAttempt(attempt + 1)} />;
}

function StepList({ project, since, doing, retry }: StepProps & { since: number; retry: () => void }) {
  const layer = useDataLayer();
  const { machineId, projectId } = project;
  const [{ steps, error }, show] = useState<StepView>({});
  const now = useHubNow(true);
  const reader = useRef<ReturnType<typeof watchTurnSteps>>(undefined);
  useEffect(() => {
    const watch = watchTurnSteps(layer, { machineId, projectId }, since, show);
    reader.current = watch;
    return () => watch.stop();
  }, [layer, machineId, projectId, since]);
  const tick = Math.floor(now / 5_000);
  useEffect(() => reader.current?.recheckOverlap(), [tick]);
  if (error === undefined && steps === undefined) return <div className={s.stepsNote} aria-busy="true">{doing ?? "Reading its steps…"}</div>;
  const empty = steps === undefined || steps.length === 0;
  if (error === undefined && empty) return <div className={s.stepsNote}>{doing ?? "No steps yet."}</div>;
  return (
    <>
      {empty ? null : (
        <ol className={s.stepList} data-stale={error !== undefined ? "" : undefined}>
          {steps.map((step, index) => (
            <li key={`${String(index)}:${step.text}`} className={s.stepItem} data-failed={step.failed === undefined ? undefined : ""} title={step.raw ?? plainWords(step.text)}>
              <span className={s.stepText}>
                <StepText text={step.text} />
              </span>
              {step.failed === undefined ? null : <span className={s.stepFailed}>{step.failed}</span>}
              <span className={s.stepAt}>{step.at === undefined ? null : turnClock(Math.min(step.at, now) - since)}</span>
            </li>
          ))}
        </ol>
      )}
      {error === undefined ? null : (
        <div className={s.stepsNote} role="status">
          {empty ? "Couldn’t read its steps." : "Couldn’t update its steps."} {error}{" "}
          <button type="button" className={s.act} onClick={retry}>Try again</button>
        </div>
      )}
    </>
  );
}
