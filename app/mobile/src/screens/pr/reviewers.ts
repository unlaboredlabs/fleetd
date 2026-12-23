import { modelLabel, type PrGetOutput, type ReviewAmendInput, type ReviewAssignment, type ReviewSlot } from "../../desktop";

export const MAX_REVIEWERS = 32;

export const assignmentOf = ({ pr, headSha, reviewAssignment }: PrGetOutput): ReviewAssignment | undefined => {
  if (pr.state !== "open" || !reviewAssignment?.reviewers.length || (headSha !== undefined && headSha !== reviewAssignment.headSha)) return undefined;
  const models = reviewAssignment.models.filter((model) => !model.off && !model.fast && model.refused === undefined);
  return models.length > 0 ? { ...reviewAssignment, models } : undefined;
};

export const sameOffer = (opened: ReviewAssignment, current: ReviewAssignment): boolean =>
  opened.headSha === current.headSha && opened.revision === current.revision && JSON.stringify(opened.models) === JSON.stringify(current.models);

export const reviewerName = ({ models }: ReviewAssignment, slot: Pick<ReviewSlot, "model">): string => {
  const found = models.find((model) => model.id === slot.model);
  if (found?.connection) return modelLabel(found, models);
  const name = found?.name;
  return !name || models.some((model) => model.id !== slot.model && model.name === name) ? slot.model : name;
};

export const reviewerEffort = (assignment: ReviewAssignment, slot: ReviewSlot) =>
  assignment.models.find(model => model.id === slot.model)?.efforts.length === 0 ? undefined : slot.effort;

export const available = (assignment: ReviewAssignment, slot: ReviewSlot): boolean =>
  assignment.models.some((model) => model.id === slot.model &&
    (model.efforts.length ? model.efforts.includes(slot.effort) : model.defaultEffort === slot.effort));

const roster = (slots: ReviewSlot[]) => JSON.stringify(slots.map(({ model, effort }) => [model, effort]).sort());

export const changeProblem = (assignment: ReviewAssignment, slots: ReviewSlot[]): string | undefined => {
  if (!slots.length) return "Add at least one reviewer.";
  if (slots.length > MAX_REVIEWERS) return `Choose up to ${MAX_REVIEWERS} reviewers.`;
  if (slots.some((slot) => !available(assignment, slot))) return "Replace or remove unavailable reviewers.";
  if (roster(assignment.reviewers) === roster(slots)) return "Add, remove or tap a reviewer to make a change.";
  return undefined;
};

export const amendment = (got: PrGetOutput, opened: ReviewAssignment, slots: ReviewSlot[]): ReviewAmendInput | undefined => {
  const current = assignmentOf(got);
  if (!current || !sameOffer(opened, current) || changeProblem(current, slots)) return undefined;
  const { repo, number } = got.pr;
  return { repo, number, headSha: opened.headSha, revision: opened.revision, reviewers: slots.map(({ model, effort }) => ({ model, effort })), confirm: true };
};
