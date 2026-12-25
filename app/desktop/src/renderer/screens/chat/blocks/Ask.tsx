import { useState } from "react";
import type { AskBlock, ChatAskDismissInput, ChatReplyTo } from "../../../../shared/contracts";
import { useDataLayer } from "../../../src/data/react";
import { type Connect, CONNECTS } from "../../../../shared/contracts/connect";
import { ConnectionsSheet } from "../../connections/sheet";
import { connectService } from "../../connections/state";
import { Button, preloadOnReach, Text, toast } from "../../../ui";
import { useBubbleActions } from "../actions";
import b from "./blocks.module.css";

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

/** Opens Connections at `service`; the hub tells the bot once it is connected. */
export function ConnectButton({ service, disabled }: { service: Connect; disabled: boolean }) {
  return (
    <Button variant="primary" disabled={disabled} onClick={() => connectService(service)} {...preloadOnReach(ConnectionsSheet)}>
      Connect {CONNECTS[service].label}
    </Button>
  );
}

export function Ask({ ask, answer, replyTo }: { ask: AskBlock; answer: string | undefined; replyTo: ChatReplyTo | undefined }) {
  const chat = useBubbleActions();
  const actions = chat?.closed === true ? undefined : chat;
  const options = ask.options ?? ["Approve", "Deny"];
  return (
    <div className={b.card} data-block="ask">
      <Text size="md">{ask.question}</Text>
      {answer !== undefined ? (
        <Text size="xs" tone="quiet">{answer}</Text>
      ) : (
        <div className={b.actions}>
          {ask.connect !== undefined ? <ConnectButton service={ask.connect} disabled={!actions || !replyTo} /> : options.map((o, i) => (
            <Button key={o} wrap variant={ask.options === undefined ? (i === 0 ? "primary" : "secondary") : "secondary"} disabled={!actions || !replyTo} onClick={() => replyTo && actions?.send(o, replyTo)}>
              {o}
            </Button>
          ))}
          {actions && replyTo ? <DismissAsk input={{ projectRef: actions.project, ...replyTo }} /> : null}
        </div>
      )}
    </div>
  );
}
