import { useState } from "react";
import type { AskBlock, ChatAskDismissInput, ChatReplyTo } from "../../../../shared/contracts";
import { useDataLayer } from "../../../src/data/react";
import { connectAsk } from "../../../../shared/contracts/connectAsk";
import { Arriving, Button, preloadable, Text, toast } from "../../../ui";
import { useBubbleActions } from "../actions";
import b from "./blocks.module.css";

const ConnectAction = preloadable(() => import("./ConnectAction").then((m) => m.ConnectAction));

export function DismissAsk({ input, disabled, onDismiss }: { input: ChatAskDismissInput; disabled?: boolean; onDismiss?: () => void }) {
  const { call } = useDataLayer();
  const [pending, setPending] = useState(false);
  return (
    <Button variant="quiet" disabled={disabled || pending} onClick={() => {
      setPending(true);
      void call("chat_ask_dismiss", input).then((out) => {
        setPending(false);
        if (out.ok) onDismiss?.();
        else toast({ title: "Couldn’t dismiss that question", description: out.error.message });
      });
    }}>Dismiss</Button>
  );
}

export function Ask({ ask, answer, replyTo }: { ask: AskBlock; answer: string | undefined; replyTo: ChatReplyTo | undefined }) {
  const chat = useBubbleActions();
  const actions = chat?.closed === true ? undefined : chat;
  const options = ask.options ?? ["Approve", "Deny"];
  const connect = connectAsk(ask);
  const dismiss = actions && replyTo ? <DismissAsk input={{ projectRef: actions.project, ...replyTo }} /> : null;
  return (
    <div className={b.card} data-block="ask">
      <Text size="md">{ask.question}</Text>
      {answer !== undefined ? (
        <Text size="xs" tone="quiet">{answer}</Text>
      ) : connect !== undefined ? (
        <Arriving fallback={<div className={b.actions}>{dismiss}</div>}>
          <ConnectAction ask={connect} disabled={!actions || !replyTo} className={b.actions}>{dismiss}</ConnectAction>
        </Arriving>
      ) : (
        <div className={b.actions}>
          {options.map((o, i) => (
            <Button key={o} wrap variant={ask.options === undefined ? (i === 0 ? "primary" : "secondary") : "secondary"} disabled={!actions || !replyTo} onClick={() => replyTo && actions?.send(o, replyTo)}>
              {o}
            </Button>
          ))}
          {dismiss}
        </div>
      )}
    </div>
  );
}
