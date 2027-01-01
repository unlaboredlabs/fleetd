// A PR card: its live state from the hub (pr_get, the PR view's own read, refetched on its events), so it reads the
// same as the PR list: where it is on its way to main, its checks, its review, its size. Open shows it in the panel
// beside the chat. One that is yours to merge has Merge first, the same button as on the PR's page. A review that stopped for a person puts its first choice
// beside Open ("Split off the extra"); the others are on the PR's page.
import { changeLabel, hostOf, isWebUrl, pathOf } from "../../../../shared/gitHost";
import { GitPullRequest } from "lucide-react";
import type { PrBlock, PrCouncilChoice } from "../../../../shared/contracts";
import { useToolQuery } from "../../../src/data/react";
import { Button, Text, Truncate } from "../../../ui";
import { canAct } from "../../prs/changeCalls";
import { MergeButton } from "../../prs/MergeButton";
import { openExternal } from "../../prs/PrDetail";
import { checksWord, reviewsShort, stat, stateLine } from "../../prs/words";
import { navigate } from "../../shell/navigation";
import { useChoose } from "../../prs/Council";
import { choiceWords, councilOf, primaryChoice } from "../../prs/councilWords";
import { useLive } from "../../settings/hub";
import { panelRoute } from "../../shell/routes";
import { useBlockProject } from "../actions";
import b from "./blocks.module.css";

export function PrCard({ pr, changes = false }: { pr: PrBlock; changes?: boolean }) {
  const got = useToolQuery("pr_get", { repo: pr.repo, number: pr.number });
  const row = got.data?.pr;
  const state = row === undefined ? undefined : stateLine(row);
  const checks = row === undefined ? undefined : checksWord(row.checks, row, got.data?.checks, got.data?.record?.checks);
  const review = row === undefined ? undefined : reviewsShort(row);
  const needsYou = review?.tone === "needs-you";
  const council = councilOf(row);
  const choice = council === undefined ? undefined : primaryChoice(council);
  const label = changeLabel(pr.number);
  const title = row?.title ?? pr.title ?? label;
  const size = got.data?.additions !== undefined && got.data.deletions !== undefined ? got.data : undefined;
  const project = useBlockProject();
  const can = got.data?.can;
  const merge = row !== undefined && (can !== undefined ? canAct(can, "merge") : council?.verdict !== "needs-you" && row.queue?.canMerge === true);
  const hostUrl = row === undefined ? undefined : isWebUrl(row.hostPr?.url) ? row.hostPr.url : isWebUrl(row.url) ? row.url : undefined;
  return (
    <div className={b.card} data-block="pr">
      <div className={b.prTop}>
        <span className={b.tile} aria-hidden>
          <GitPullRequest className={b.icon} />
        </span>
        <span className={b.prTitle}>
          <Truncate size="md" strong>
            {title}
          </Truncate>
          <Text size="xs" tone="quiet" tabular>
            {`${pathOf(pr.repo)} ${label}`}
          </Text>
        </span>
      </div>
      <div className={b.facts}>
        {got.isError && row === undefined ? (
          <Text size="xs" tone="quiet">
            Couldn’t read this change just now.
          </Text>
        ) : row === undefined ? (
          <Text size="xs" tone="quiet">
            Reading the change…
          </Text>
        ) : (
          // One quiet line: where it is, its checks, its review, its size, a dot between each. Only a failure takes a
          // colour, and a review that waits for you leads in amber, in place of the state word that would say the same.
          <span className={b.factLine}>
            {[needsYou ? review : state === undefined ? null : { text: state.word, tone: state.tone }, checks ?? null, needsYou ? null : (review ?? null)]
              .filter((f) => f !== null)
              .map((f, i) => (
                <span key={i} className={b.fact} data-failed={f.tone === "failed" || undefined} data-needs-you={f.tone === "needs-you" || undefined}>
                  {f.text}
                </span>
              ))}
            {size !== undefined ? (
              <span className={b.fact}>
                <span className={b.add}>+{stat(size.additions ?? 0)}</span> <span className={b.del}>−{stat(size.deletions ?? 0)}</span>
              </span>
            ) : null}
          </span>
        )}
      </div>
      <div className={b.actions}>
        {merge ? <MergeButton pr={row} canMerge={can !== undefined ? true : undefined} /> : null}
        {project !== undefined ? (
          <Button variant={choice === undefined && !merge ? "primary" : "secondary"} onClick={() => navigate(panelRoute(project, { tab: "prs", pr: { repo: pr.repo, number: pr.number } }))}>
            {changes ? "Open changes" : "Open"}
          </Button>
        ) : null}
        {row !== undefined && choice !== undefined ? <ChoiceButton repo={pr.repo} number={pr.number} choice={choice} /> : null}
        {hostUrl !== undefined ? (
          <Button variant="quiet" onClick={() => openExternal(hostUrl, pr.repo)}>
            {hostOf(pr.repo).name}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The stopped review's first choice, as on the PR's page; its refusal, under the buttons, says why. */
function ChoiceButton({ repo, number, choice }: { repo: string; number: number; choice: PrCouncilChoice }) {
  const live = useLive();
  const { choose, pending, chosen, problem } = useChoose(repo, number);
  if (chosen !== null) return null;
  return (
    <>
      <Button variant="primary" disabled={!live || pending !== null} aria-busy={pending !== null || undefined} onClick={() => choose(choice.id)}>
        {choiceWords(choice)}
      </Button>
      {problem !== null ? (
        <span className={b.choiceProblem} role="alert">
          <Text size="xs" tone="danger">
            {problem}
          </Text>
        </span>
      ) : null}
    </>
  );
}
