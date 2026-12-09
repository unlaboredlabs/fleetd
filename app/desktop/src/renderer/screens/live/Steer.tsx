// Steering one agent mid-run from the app: the box under its live work, with its receipts. Sent with the app's paired
// key, as chat is: the hub takes it as the person's (steer_send refuses an agent key). Receipts are the order's steers
// in order_get, the read the live strip shares, which every steer.* event naming the order reads again (effects.ts).
import { useHoldOnReload } from "../../src/held";
import { ArrowUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AttachmentId, Steer, SteerMode, SteerTarget } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, cx, IdChip, Text, Tooltip, Truncate } from "../../ui";
import { receiptsToShow, steerFailed, steerModeOn, steerReceipt, steersFor, steerTooLong } from "./steerModel";
import s from "./steer.module.css";

/** ⌘Enter, as this platform writes it. */
export const nowKeys = (): string => (window.fleetd.platform === "darwin" ? "⌘↩" : "Ctrl+↩");

/** The steers this box sent, kept as the hub answered until its order lists them. */
function useSteerSends() {
  const { call } = useDataLayer();
  const [sent, setSent] = useState<readonly Steer[]>([]);
  const keep = useCallback((steer: Steer) => setSent((all) => [steer, ...all.filter((x) => x.id !== steer.id)]), []);
  const send = useCallback(
    async (target: SteerTarget, text: string, mode: SteerMode, attachments?: readonly AttachmentId[]): Promise<string | undefined> => {
      const out = await call("steer_send", { target, text, mode, clientRequestId: crypto.randomUUID(), ...(attachments?.length ? { attachments: [...attachments] } : {}) });
      if (!out.ok) return steerFailed(out.error.code);
      keep(out.output);
      return undefined;
    },
    [call, keep],
  );
  const withdraw = useCallback(
    async (steerId: string): Promise<boolean> => {
      const out = await call("steer_withdraw", { steerId });
      if (out.ok) keep(out.output);
      return out.ok;
    },
    [call, keep],
  );
  return { sent, send, withdraw };
}

type SteerSends = ReturnType<typeof useSteerSends>;

/** In an agent's box, over the words: the person's steers to task `taskId` of order `workstreamId`, newest first. */
function SteerReceipts({ workstreamId, taskId, steers }: { workstreamId: string; taskId: string; steers: SteerSends }) {
  const order = useToolQuery("order_get", { workstreamId });
  const [unwithdrawn, setUnwithdrawn] = useState<string>();
  const shown = receiptsToShow(steersFor(order.data?.steers, taskId), steers.sent);
  if (shown.length === 0) return null;
  return (
    <ul className={s.receipts} aria-label="Your steers">
      {shown.map((steer) => {
        const r = steerReceipt(steer);
        return (
          <li key={steer.id} className={s.receipt} data-steer={steer.stage}>
            <span className={s.words}>
              <Truncate size="xs" tone="quiet">
                {steer.text}
              </Truncate>
            </span>
            <span className={cx(s.stage, s[`tone-${r.tone}`])}>
              <Text size="xs" tone="inherit">
                {r.line}
              </Text>
              {r.quote !== undefined ? (
                <span className={s.words}>
                  <Truncate size="xs" tone="quiet">
                    {`“${r.quote}”`}
                  </Truncate>
                </span>
              ) : null}
              {r.detail !== undefined ? <IdChip label="Details" id={r.detail} kind="error" size="xs" tone="quiet" /> : null}
              {r.withdraw ? (
                <Button
                  variant="link"
                  size="sm"
                  onClick={() => {
                    setUnwithdrawn(undefined);
                    void steers.withdraw(steer.id).then((ok) => {
                      if (!ok) setUnwithdrawn(steer.id);
                    });
                  }}
                >
                  Withdraw
                </Button>
              ) : null}
              {unwithdrawn === steer.id && r.withdraw ? (
                <Text size="xs" tone="danger">
                  Couldn’t take it back; it may be delivered already.
                </Text>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// The task whose box takes focus as it next mounts: an agent row's Steer, which opens the agent's work first.
let focusNext: string | undefined;

/** Opens with the cursor in task `taskId`'s box, the next time its box shows. */
export const steerNext = (taskId: string): void => {
  focusNext = taskId;
};

/** The box under one agent's live work: Enter at its next step, ⌘Enter stops its step. Its lead is told. */
export function SteerBox({ workstreamId, taskId }: { workstreamId: string; taskId: string }) {
  const target = { taskId };
  const steers = useSteerSends();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useHoldOnReload(text.trim() !== "");
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusNext !== taskId) return;
    focusNext = undefined;
    input.current?.focus();
  }, [taskId]);

  const send = (mode: SteerMode) => {
    const words = text.trim();
    if (words === "" || busy) return;
    const tooLong = steerTooLong(words);
    if (tooLong !== undefined) return setError(tooLong);
    setBusy(true);
    setError(undefined);
    // The words stay in the box until the hub has them, so a refused steer is never lost.
    void steers.send(target, words, mode).then((failed) => {
      setBusy(false);
      if (failed !== undefined) return setError(failed);
      setText((t) => (t.trim() === words ? "" : t));
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const mode = steerModeOn({ ...e, isComposing: e.nativeEvent.isComposing });
    if (mode === undefined) return;
    e.preventDefault();
    send(mode);
  };

  // One glass pill, as the chat's composer (chat/composer.module.css): your steers and a refusal on rows over the
  // words, Send beside them. How to stop its step lives in Send's tooltip, not in a line under the box.
  return (
    <div className={s.steer} data-steer-box>
      <div className={s.box}>
        <SteerReceipts workstreamId={workstreamId} taskId={taskId} steers={steers} />
        <div role="status" className={s.note}>
          {error !== undefined ? (
            <Text size="xs" tone="danger">
              {error}
            </Text>
          ) : null}
        </div>
        <textarea
          ref={input}
          className={s.input}
          aria-label="Steer this agent"
          placeholder="Steer this agent"
          rows={1}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        <span className={s.tools}>
          <Tooltip content={`Send at its next step · ${nowKeys()} stops its current step`}>
            <Button variant="primary" size="sm" iconOnly aria-label="Send the steer" disabled={text.trim() === "" || busy} onClick={() => send("queue")}>
              <ArrowUp />
            </Button>
          </Tooltip>
        </span>
      </div>
    </div>
  );
}
