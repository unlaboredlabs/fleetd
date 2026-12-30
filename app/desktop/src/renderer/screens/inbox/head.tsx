// The chat's title while a question's own view is open: its job's name and the way back, in the bot's place.
import { ChevronLeft } from "lucide-react";
import type { Inbox } from "./inbox";
import type { InboxView } from "./on";

export const headOf = (inbox: Inbox, job: string | undefined): InboxView["head"] => ({
  ...(job === undefined ? {} : { title: job }),
  lead: <ChevronLeft size={16} data-inbox-back="" aria-hidden />,
  press: {
    onPress: () => inbox.close(),
    pressed: false,
    label: `${job ?? inbox.layer.store.getState().projects[inbox.key]?.title ?? "Question"}: back to the chat`,
    tip: job === undefined ? "Back to the chat" : `${job} — Back to the chat`,
    opens: "inbox",
    back: true,
  },
});
