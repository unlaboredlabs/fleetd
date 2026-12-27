import type { HubEvent, ProjectChatState } from "fleetd/contracts";
import { CHAT_OPEN_ITEMS_MAX } from "fleetd/hub/chat/rules";
import type { Caller } from "../area.ts";

/** Shared state keeps one extra card per otherwise missing recipient. Reserve the last
 * slot for the reader's oldest such card when the first page has none for them. */
export function cardsFor(caller: Caller, state: ProjectChatState): ProjectChatState {
  const items = state.openItems;
  if (!items || items.length <= CHAT_OPEN_ITEMS_MAX) return state;
  const openItems = items.slice(0, CHAT_OPEN_ITEMS_MAX);
  const me = caller.person?.personId;
  const first = items.findIndex((i) => i.for === undefined || i.for === me);
  if (me && first >= CHAT_OPEN_ITEMS_MAX) openItems[CHAT_OPEN_ITEMS_MAX - 1] = items[first]!;
  return { ...state, openItems };
}

export function waitingFor(caller: Caller, event: HubEvent): HubEvent {
  if (event.type !== "chat.waiting" || !event.data) return event;
  const data = cardsFor(caller, event.data as ProjectChatState);
  return data === event.data ? event : { ...event, data };
}
