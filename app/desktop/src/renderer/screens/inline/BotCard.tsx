// The card a lead proposes a new bot on (`project_propose`): the bot itself, in the shape and color it will have, its
// name and its repo, and one control row that says where it is (shared/proposal.ts botStage). It keeps its size in
// every state, so nothing under it moves. Presentational: InlineChatItem.tsx's BotItem answers for it.
import { hostOf, repoText } from "../../../shared/gitHost";
import { ChevronDown, Plus } from "lucide-react";
import type { CSSProperties, KeyboardEvent, MouseEvent, RefObject } from "react";
import { BOT_PAINT, type BotState } from "../../../shared/bot";
import { botLookOf } from "../../../shared/contracts";
import { hasHidden, HIDDEN_WARNING } from "../../../shared/hidden";
import { botCardWords, botDetails, botStageWords, type BotStage, type Proposal } from "../../../shared/proposal";
import { Bot, Button, cx, InlineCode, Popover, PopoverContent, PopoverTrigger } from "../../ui";
import { Exact, marks } from "./Exact";
import s from "./BotCard.module.css";

const MOVES: Readonly<Record<BotStage, BotState>> = { waiting: "idle", creating: "working", created: "done", approved: "idle", declined: "asleep", withdrawn: "asleep", expired: "asleep", failed: "asleep" };

/** A line under the name: why it wasn't made, or why nothing can be answered now. */
export type BotNote = { readonly text: string; readonly tone: "quiet" | "warning" | "danger" };

const GitHubMark = () => (
  <svg viewBox="0 0 16 16" aria-hidden className={s.github}>
    <path
      fill="currentColor"
      d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
    />
  </svg>
);

/** All that Create makes, and where, one press away in every state. */
function Details({ made, computer, stage, why }: { made: Proposal; computer: string; stage: BotStage; why: string | undefined }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={s.details}>
          {botCardWords.details}
          <ChevronDown aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={16} aria-label={botCardWords.details}>
        <dl className={s.facts}>
          {botDetails(made, computer, stage, why).map((row) => (
            <div key={row.label} className={s.fact}>
              <dt>{row.label}</dt>
              <dd>
                {row.code === true ? (
                  <InlineCode>
                    <Exact text={row.value} ltr />
                  </InlineCode>
                ) : (
                  <Exact text={row.value} />
                )}
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}

/** How far it is, drawn at what git reports; before it counts, or with nothing to count, a bar that only says it works. */
const Progress = ({ label, percent }: { label: string; percent: number | undefined }) => (
  <span className={s.bar} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
    <span className={cx(s.fill, percent === undefined && s.unknown)} style={percent === undefined ? undefined : { transform: `scaleX(${String(percent / 100)})` }} />
  </span>
);

export function BotCard({
  ref,
  firstAction,
  requestId,
  made,
  stage,
  percent,
  note,
  why,
  by,
  computer,
  forbidden,
  again,
  canAnswer,
  onCreate,
  onDecline,
  onOpen,
  onKeyDown,
}: {
  ref: RefObject<HTMLElement | null>;
  /** Create, or Open once it is there. */
  firstAction: RefObject<HTMLButtonElement | null>;
  requestId: string;
  made: Proposal;
  stage: BotStage;
  percent?: number | undefined;
  note?: BotNote | undefined;
  /** Why it wasn't made, kept in Details too. */
  why?: string | undefined;
  /** Who said yes or no, on a workspace of several. */
  by?: string | undefined;
  /** The computer it lives on, by name. */
  computer: string;
  /** The hub said this person may not answer it. */
  forbidden: boolean;
  /** Create failed to reach the hub, and may be pressed again. */
  again: boolean;
  canAnswer: boolean;
  onCreate: () => void;
  onDecline: () => void;
  /** Undefined while there is no bot to open. */
  onOpen?: (() => void) | undefined;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}) {
  const look = made.projectId === undefined ? undefined : botLookOf(made.projectId);
  const paint = look === undefined ? undefined : BOT_PAINT[look.color];
  const ended = stage === "declined" || stage === "withdrawn" || stage === "expired" || stage === "failed";
  const word = botStageWords(stage, made.repo, percent, by);
  const hidden = stage === "waiting" && [made.title, made.repo, made.path].some((f) => f !== undefined && hasHidden(f));
  const line: BotNote | undefined = note ?? (hidden ? { text: HIDDEN_WARNING, tone: "warning" } : undefined);
  // The card is the bot once it is there: a click anywhere on it that isn't on a control opens it, as Open does.
  const press = (e: MouseEvent<HTMLElement>): void => {
    const at = e.target as HTMLElement;
    if (e.currentTarget.contains(at) && at.closest("button") === null && window.getSelection()?.isCollapsed !== false) onOpen?.();
  };
  return (
    // Focusable from script (a jump to what the lead waits on), not a tab stop of its own: Tab reaches its controls.
    <section ref={ref} tabIndex={-1} className={cx(s.card, onOpen !== undefined && s.opens)} data-request={requestId} data-bot-stage={stage} aria-label={`New bot: ${made.title}`} onKeyDown={onKeyDown} onClick={press}>
      <div className={cx(s.stage, (ended || paint === undefined) && s.plain)} style={paint === undefined ? undefined : ({ "--bot": `light-dark(${paint.light.body}, ${paint.dark.body})` } as CSSProperties)}>
        {look === undefined ? <Plus aria-hidden className={s.unmade} /> : <Bot state={MOVES[stage]} size={140} color={look.color} shape={look.shape} />}
      </div>
      <div className={s.side}>
        <div className={s.words}>
          <p className={cx(s.name, line !== undefined && s.oneLine)} title={made.title}>
            <Exact text={made.title} />
          </p>
          <p className={s.sub}>
            {made.repo === undefined ? (
              "New bot"
            ) : (
              <>
                <span className={s.lead}>New bot on</span>
                <span className={s.repo} title={repoText(made.repo)}>
                  {hostOf(made.repo).id === "github" ? <GitHubMark /> : null}
                  <span className={s.repoName}>
                    <Exact text={repoText(made.repo)} ltr />
                  </span>
                </span>
              </>
            )}
          </p>
          {line === undefined ? null : (
            <p className={s.note} data-tone={line.tone} title={line.text} role={line.tone === "danger" ? "alert" : undefined}>
              {marks(line.text)}
            </p>
          )}
        </div>
        <div className={s.acts}>
          {stage === "waiting" && forbidden ? (
            <span className={s.word}>{botCardWords.forbidden}</span>
          ) : stage === "waiting" ? (
            <>
              <Button ref={firstAction} variant="primary" disabled={!canAnswer} onClick={onCreate}>
                {again ? "Try again" : botCardWords.yes}
              </Button>
              <Button variant="quiet" disabled={!canAnswer} onClick={onDecline}>
                {botCardWords.no}
              </Button>
            </>
          ) : stage === "creating" ? (
            <>
              <span className={cx(s.word, percent !== undefined && s.counted)}>{word}</span>
              <Progress label={`${made.repo === undefined ? "Creating" : "Cloning"} ${made.title}`} percent={made.repo === undefined ? undefined : percent} />
            </>
          ) : (
            <>
              {onOpen === undefined ? null : (
                <Button ref={firstAction} variant="primary" onClick={onOpen}>
                  {botCardWords.open}
                </Button>
              )}
              <span className={s.word} data-tone={stage === "failed" ? "danger" : undefined}>
                {word}
              </span>
            </>
          )}
          <Details made={made} computer={computer} stage={stage} why={why} />
        </div>
      </div>
      <span role="status" className={s.heard}>
        {stage === "waiting" ? "" : botStageWords(stage, made.repo, undefined, by)}
      </span>
    </section>
  );
}
