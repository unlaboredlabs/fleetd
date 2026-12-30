import { changeLabel, repoChangeRef } from "../../../shared/gitHost";
import { Minus } from "lucide-react";
import { modelLabel } from "../../../shared/modelLabel";
import { useMemo, useState } from "react";
import type { PrGetInput, ReviewAssignment, ReviewSlot } from "../../../shared/contracts";
import { useData, useToolQuery } from "../../src/data/react";
import { Button, Dialog, Text, Tooltip, toast } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { ModelMenu } from "../settings/ModelMenu";
import { nameOf } from "../settings/modelsModel";
import s from "./prs.module.css";

const MAX_REVIEWERS = 32;

function roster(slots: ReviewSlot[]) {
  return JSON.stringify(slots.map(({ model, effort }) => [model, effort]).sort());
}

export function Reviewers({ repo, number, assignment }: { repo: string; number: number; assignment: ReviewAssignment }) {
  const query = useToolQuery("pr_get", { repo, number, threads: true } as PrGetInput);
  const fresh = useData((state) => state.fresh);
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [before, setBefore] = useState<ReviewAssignment>();
  const [after, setAfter] = useState<ReviewSlot[]>([]);
  const [pending, setPending] = useState(false);
  const models = useMemo(() => {
    const offered = assignment.models.filter((model) => !model.off && !model.fast && model.refused === undefined);
    return offered.map((model) => ({
      ...model,
      name: model.connection !== undefined ? modelLabel(model, offered) : offered.some((other) => other.id !== model.id && other.name === model.name) ? model.id : model.name,
      speeds: [],
    }));
  }, [assignment.models]);
  const label = (slot: ReviewSlot) => models.find(model => model.id === slot.model)?.efforts.length === 0
    ? nameOf(models, slot) : `${nameOf(models, slot)} · ${slot.effort}`;
  const names = ({ reviewers }: ReviewAssignment) => reviewers.map(label).join(", ");
  const enabled = (slot: ReviewSlot) => models.some((model) => model.id === slot.model &&
    (model.efforts.length ? model.efforts.includes(slot.effort) : model.defaultEffort === slot.effort));
  const offline = !live || !fresh;
  const stale = before !== undefined && (before.revision !== assignment.revision || before.headSha !== assignment.headSha || roster(before.reviewers) !== roster(assignment.reviewers));
  function problem() {
    if (offline) return "Reconnect to check the reviewers.";
    if (stale) return "This change has been updated. Reopen to see the latest reviewers.";
    if (query.isFetching) return "Checking the current reviewers…";
    if (query.isError) return "Couldn’t reload the reviewers.";
    if (models.length === 0) return "No enabled models are available to review.";
    if (after.length === 0 || after.length > MAX_REVIEWERS) return `Choose between 1 and ${MAX_REVIEWERS} reviewers.`;
    if (!after.every(enabled)) return "Replace or remove unavailable reviewers.";
    if (roster(after) === roster(assignment.reviewers)) return "Choose a different model, effort or number of reviewers.";
    return undefined;
  }
  const reason = problem();

  function openChange(open: boolean) {
    if (pending) return;
    setBefore(open ? assignment : undefined);
    if (open) {
      setAfter(assignment.reviewers.map(({ model, effort }) => ({ model, effort })));
      void query.refetch();
    }
  }

  async function confirm() {
    if (before === undefined || reason !== undefined || pending) return;
    setPending(true);
    try {
      await hubCall("review_amend", { repo, number, headSha: before.headSha, revision: before.revision, reviewers: after, confirm: true });
      toast({ title: `Reviewers changed for ${changeLabel(number)}`, description: "A fresh review is required." });
    } catch (error) {
      toast({ title: `Couldn’t confirm the change for ${changeLabel(number)}`, description: errorText(error), tone: "danger" });
    } finally {
      refetch(["pr_get", "pr_list"]);
      setBefore(undefined);
      setPending(false);
    }
  }

  const locked = pending || stale || offline || models.length === 0;
  function picker(index: number, slot?: ReviewSlot) {
    return (
      <ModelMenu
        reviewer
        label={slot === undefined ? "Add reviewer" : `Reviewer ${index + 1}: ${label(slot)}`}
        models={models}
        auto=""
        disabled={locked}
        value={slot === undefined ? undefined : { model: slot.model, reasoning: slot.effort }}
        onChange={(pick) => {
          if (pick === null || !("model" in pick)) return;
          const next = after.slice();
          next[index] = { model: pick.model, effort: pick.reasoning };
          setAfter(next);
        }}
      />
    );
  }

  return (
    <div className={s.reviewers}>
      <Text size="sm" tone="quiet">{names(assignment)}</Text>
      {offline && before === undefined ? null : (
        <Dialog
          open={before !== undefined}
          onOpenChange={openChange}
          trigger={<Button>Change reviewers</Button>}
          title="Change reviewers"
          description={`Only ${repoChangeRef(repo, number)}. A fresh review will be required. Existing findings stay open.`}
          footer={
            <>
              <Button variant="ghost" disabled={pending} onClick={() => openChange(false)}>Cancel</Button>
              <Button disabled={pending || reason !== undefined} aria-busy={pending} onClick={() => void confirm()}>Confirm change</Button>
            </>
          }
        >
          {before === undefined ? null : (
            <div className={s.reviewerForm}>
              <Text strong>Before</Text>
              <Text>{names(before)}</Text>
              <Text strong className={s.after}>After</Text>
              {after.map((slot, index) => {
                const remove = `Remove ${label(slot)}`;
                return (
                  <div className={s.reviewerRow} key={index}>
                    {picker(index, slot)}
                    {!enabled(slot) ? <Text size="xs" tone="warning">Unavailable</Text> : null}
                    {after.length === 1 ? null : (
                      <Tooltip content={remove}>
                        <Button variant="quiet" iconOnly aria-label={remove} disabled={pending || stale} onClick={() => setAfter(after.filter((_, position) => position !== index))}>
                          <Minus aria-hidden />
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
              {after.length < MAX_REVIEWERS && models.length > 0 ? picker(after.length) : null}
              <div role="status">
                <Text size="sm" tone="quiet">{pending ? "Changing reviewers…" : reason ?? "Only these reviewers will be required for this change."}</Text>
                {query.isError && !offline && !pending && !stale ? <Button variant="ghost" onClick={() => void query.refetch()}>Reload</Button> : null}
              </div>
            </div>
          )}
        </Dialog>
      )}
    </div>
  );
}
