// What a project's bot shows on the phone, by the desktop's rule (shared/bot.ts botStateOf): it needs you (its lead
// waits for your reply, or a secret or an approval is open for it), it stopped until a person acts on its model's account, its agents or lead work (the lead thinking or
// planning alone: thinking), it has a new reply for you (done: a list row's unread, or a turn that just ended), else
// idle; a cloud bot asleep with its computer, or waking while it starts. Pure, so it is unit-tested.
import { botStateOf, doingWords, stoppedOf, type BotState } from "./desktop";
import { needsMe } from "./lists";
import { type Key, type State } from "./store";
import { leadActivityOf } from "./turn";
import { botWake, wakeIn } from "./wake";

export const botOf = (s: Pick<State, "chatStates" | "requests" | "leadActivity" | "running"> & Partial<Pick<State, "me">>, key: Key, done = false): BotState => {
  const chat = s.chatStates[key];
  const stopped = stoppedOf(chat) !== undefined;
  const needs = !stopped && needsMe(s, key);
  const activity = leadActivityOf(s, key);
  const doing = chat?.leadWorking !== true ? undefined : activity === undefined ? "working" : doingWords(activity);
  // A cloud bot sleeps with its computer, and wakes while it starts (wake.ts).
  return botStateOf({ needs, blocked: stopped, running: s.running[key] ?? 0, doing, done, ...botWake(wakeIn(s, key)) });
};
