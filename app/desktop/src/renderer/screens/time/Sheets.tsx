// The two side sheets: a span's transcript (the items around it, that one marked) and the spans a finding or a
// row links to, one per line.
import { Button, Sheet, Text, Truncate, VirtualList, cx, humanizeKey } from "../../ui";
import type { Answer } from "./data";
import { clockMs, dayMs, fmtDur, inexact, laneName, listedMs, markedDur, ownMs, spanTitle, stampMs, waitWords, type Names } from "./format";
import type { Span, ThreadWindowOutput } from "./types";
import s from "./Time.module.css";

export interface TranscriptSheetProps {
  readonly open: boolean;
  readonly who: string;
  readonly answer: Answer<ThreadWindowOutput> | undefined;
  readonly onClose: () => void;
  /** Opens the project's chat; absent when the screen has no work to go from. */
  readonly onOpenInOrder: (() => void) | undefined;
}

export function TranscriptSheet({ open, who, answer, onClose, onOpenInOrder }: TranscriptSheetProps) {
  const body =
    answer === undefined ? (
      <Text tone="quiet">Asking the machine for this part of the transcript…</Text>
    ) : !answer.ok ? (
      <Text tone="danger">{answer.error}</Text>
    ) : answer.value.focus === undefined ? (
      <Text tone="quiet">That machine no longer has this item: its session was cleaned up. The step&apos;s timings still stand.</Text>
    ) : (
      <ol className={cx(s.transcript)}>
        {answer.value.items.map((it, ix) => {
          const focused = ix === answer.value.focus;
          return (
            <li key={`${it.at}-${ix}`} className={cx(s.trItem, focused && s.trFocus)} aria-current={focused ? "true" : undefined}>
              <Text size="xs" mono tone="quiet" className={cx(s.trAt)}>
                {clockMs(Date.parse(it.at))}
              </Text>
              <div className={cx(s.trBody)}>
                {it.kind === "message" ? (
                  <>
                    <Text size="xs" tone="quiet">
                      {it.role === "user" ? "you" : it.role === "assistant" ? "agent" : "system"}
                    </Text>
                    <Text as="p" preserveLines>
                      {it.text}
                    </Text>
                  </>
                ) : (
                  <>
                    <div className={cx(s.trAction)}>
                      <Text mono size="sm">
                        {it.action.summary}
                      </Text>
                      {it.action.exitCode !== undefined ? (
                        <Text size="xs" tone={it.action.failed ? "danger" : "quiet"} className={cx(s.noShrink)}>
                          exit {it.action.exitCode}
                        </Text>
                      ) : null}
                    </div>
                    {focused && it.action.outputTail !== undefined ? (
                      <Text as="pre" mono size="sm" tone="quiet" preserveLines className={cx(s.trTail)}>
                        {it.action.outputTail}
                      </Text>
                    ) : null}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    );
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Transcript"
      description={`${who}: what the agent said and ran around the span you clicked, which is marked.`}
      footer={
        onOpenInOrder !== undefined ? (
          <Button variant="secondary" onClick={onOpenInOrder}>
            Open the chat
          </Button>
        ) : undefined
      }
    >
      {body}
    </Sheet>
  );
}

export interface LinkedSheetProps {
  readonly title: string | undefined;
  readonly answer: Answer<Span[]> | undefined;
  readonly names: Names;
  readonly nowMs: number;
  /** What the listed open spans run to, as the hub counted them (data.ts `openSpansTo`); the screen's minute if unknown. */
  readonly asOfMs?: number | undefined;
  /** The list is a part's: each step shows the time that part counts, not the whole call where others overlapped it. */
  readonly own?: boolean | undefined;
  /** The workspace has more steps than it sent for this list. */
  readonly more?: boolean | undefined;
  /** A role was picked and the list holds every role's steps all the same. */
  readonly everyRole?: boolean | undefined;
  readonly onClose: () => void;
  readonly onSpan: (span: Span) => void;
}

export function LinkedSheet({ title, answer, names, nowMs, asOfMs, own, more, everyRole, onClose, onSpan }: LinkedSheetProps) {
  const spans = answer?.ok === true ? answer.value : [];
  const asOf = asOfMs ?? nowMs;
  // A list over days needs the day beside each time; within one day the clock alone reads faster.
  const days = spans.length > 0 && dayMs(spans[0]?.startMs ?? 0) !== dayMs(spans.at(-1)?.startMs ?? 0);
  const when = (ms: number) => (days ? stampMs(ms) : clockMs(ms));
  const counted = (x: Span) => (own === true ? ownMs(x) : undefined);
  return (
    <Sheet open={title !== undefined} onOpenChange={(o) => !o && onClose()} title={title ?? ""}>
      {answer === undefined ? (
        <Text tone="quiet">Asking the workspace for these steps…</Text>
      ) : !answer.ok ? (
        <Text tone="danger">{answer.error}</Text>
      ) : spans.length === 0 ? (
        <Text tone="quiet">{more === true ? "None among the first steps of this period; there are too many to look through them all." : "No steps in this period."}</Text>
      ) : (
        <div className={cx(s.linked)}>
          <Text size="xs" tone="quiet">
            {spans.length} step{spans.length === 1 ? "" : "s"}
            {more === true ? ", the first of this period; it may have more" : ""}
            {everyRole === true ? ". They cover every role: this workspace can't list one role's yet" : ""}
          </Text>
          <div className={cx(s.linkedList)}>
            <VirtualList
              items={spans}
              getKey={(x) => x.id}
              estimateSize={(x) => (waitWords(x) === undefined && counted(x) === undefined ? 28 : 48)}
              renderItem={(x) => {
                const waited = waitWords(x);
                const part = counted(x);
                const mark = inexact(x, names, false)?.mark;
                const clickable = x.extra?.url !== undefined || (x.itemId !== undefined && x.threadId !== undefined);
                return (
                  <button type="button" className={cx(s.linkedRow, days && s.linkedRowDays)} disabled={!clickable} onClick={() => onSpan(x)}>
                    <Text size="xs" mono tone="quiet" tabular>
                      {when(x.startMs)}
                    </Text>
                    <Text size="xs" mono tabular>
                      {part === undefined ? markedDur(listedMs(x, asOf), mark) : fmtDur(part)}
                    </Text>
                    <Text size="xs" tone={x.status === "failed" ? "danger" : "quiet"}>
                      {x.exitCode !== undefined ? `exit ${x.exitCode}` : ""}
                    </Text>
                    <Truncate expand="none" size="xs" tone="quiet">
                      {laneName(names, x)}
                    </Truncate>
                    <Truncate expand="none" size="sm" mono>
                      {spanTitle(x, humanizeKey)}
                    </Truncate>
                    {waited === undefined ? null : (
                      // What it waited for, whole: the row has no card to open, and its title is only the kind's word.
                      <Text size="xs" tone="quiet" className={cx(s.linkedWhy)}>
                        {waited}
                        {x.endMs === undefined ? " · still waiting" : ""}
                      </Text>
                    )}
                    {part === undefined ? null : (
                      <Text size="xs" tone="quiet" className={cx(s.linkedWhy)}>
                        {`of ${fmtDur(listedMs(x, asOf))}: the rest overlapped other steps, which count it`}
                      </Text>
                    )}
                  </button>
                );
              }}
            />
          </div>
        </div>
      )}
    </Sheet>
  );
}
