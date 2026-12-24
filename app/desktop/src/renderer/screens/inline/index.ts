// The inline chat items (A5). F3's chat list renders `<InlineChatItem item={message.item} />` for a message with one. A
// chunk of its own: few first chats draw one, so its code comes once the chat has shown, or with the first card in it.
import { preloadable, preloadWhenIdle } from "../../ui";

export const InlineChatItem = preloadable(() => import("./InlineChatItem").then((m) => m.InlineChatItem));
preloadWhenIdle(InlineChatItem);
