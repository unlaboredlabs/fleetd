// Insights: the hub's deterministic findings (spec §6), strongest first, each with its numbers and a way to the
// spans behind it. The app adds nothing to the message but layout.
import { Button, InlineCode, Text, cx } from "../../ui";
import type { Linked } from "./data";
import { capitalized, compareLine, pieces } from "./insightText";
import type { Insight } from "./types";
import s from "./Time.module.css";

export interface InsightsProps {
  readonly insights: readonly Insight[];
  readonly compare: boolean;
  /** A role was picked and the workspace, an older one, sent every role's findings. */
  readonly everyRole?: boolean | undefined;
  readonly onLinked: (linked: Linked) => void;
  /** True while the previous filter's findings stay visible during an unseen filter change. */
  readonly dimmed?: boolean | undefined;
}

function Message({ text }: { text: string }) {
  return (
    <Text as="p">
      {pieces(capitalized(text)).map((p, i) =>
        // The hub backticks machine text (commands, check names, keys): shown as code, exactly as written.
        p.code ? (
          <InlineCode key={i}>{p.text}</InlineCode>
        ) : p.mono ? (
          <Text key={i} mono size="sm">
            {p.text}
          </Text>
        ) : (
          p.text
        ),
      )}
    </Text>
  );
}

const FIRED: Record<string, string | undefined> = { current: "new this period", compare: "only in the period before" };

export function Insights({ insights, compare, everyRole, onLinked, dimmed }: InsightsProps) {
  if (insights.length === 0) {
    return (
      <div className={cx(s.scroll, dimmed === true && s.dimmed)} data-screen="time.insights.empty" data-dimmed={dimmed === true ? "true" : undefined}>
        <div className={cx(s.empty)}>
          <Text strong>Nothing stands out</Text>
          <Text tone="quiet">
            None of the workspace&apos;s rules fired for this period: no repeated test runs, slow checks on the critical path, long waits on you or agents held at the agent limit.
          </Text>
        </div>
      </div>
    );
  }
  return (
    <div className={cx(s.scroll, dimmed === true && s.dimmed)} data-screen="time.insights" data-dimmed={dimmed === true ? "true" : undefined}>
      <Text as="p" size="xs" tone="quiet" className={cx(s.intro)}>
        Found by fixed rules over the recorded steps, never by an AI model. Each one shows the numbers that set it off.
        {everyRole === true ? " They cover every role: this workspace can't narrow them to the one picked yet." : ""}
      </Text>
      <ol className={cx(s.insights)}>
        {insights.map((ins, ix) => {
          // A title is plain text: the hub's backticks only mark code inside the message.
          const n = ins.spanIds.length;
          const linked: Linked = { title: capitalized(ins.message).replace(/`/gu, ""), rule: ins.rule, ...(n === 0 ? {} : { spanIds: ins.spanIds }), ...(ins.firedIn === "compare" ? { before: true } : {}) };
          const fired = ins.firedIn === undefined ? undefined : FIRED[ins.firedIn];
          return (
            <li key={`${ins.rule}-${ix}`} className={cx(s.insight)}>
              <Text mono size="sm" tone="quiet" className={cx(s.insightNo)}>
                {String(ix + 1)}
              </Text>
              <div className={cx(s.insightBody)}>
                <Message text={ins.message} />
                {compare && ins.compare !== undefined ? (
                  <Text as="p" size="xs" tone="quiet" mono>
                    {compareLine(ins.numbers, ins.compare)}
                  </Text>
                ) : null}
                {fired !== undefined ? (
                  <Text as="p" size="xs" tone="quiet">
                    {fired}
                  </Text>
                ) : null}
              </div>
              <Button variant="ghost" disabled={n === 0 && ins.firedIn === "compare"} onClick={() => onLinked(linked)}>
                {n === 0 ? "Show steps" : `Show ${n} step${n === 1 ? "" : "s"}`}
              </Button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
