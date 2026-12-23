// The bot's screens around its chat, as plain view data (the phone's screen cards, app/mobile/src/screen.ts, on the
// desktop and the web): what a screen's card says (whose screen, its state, why it asks, how long it ran) and which one
// button it has (Take over, Open, Watch, Replay, Ask again; the chat shows only one asking for you, screenRows.ts), and the pill
// over the composer: the live screens in its strip, those asking for you first.
// ScreenCard.tsx and ScreensPill.tsx draw them. Pure, so it is unit-tested.
import { safeName } from "../../../shared/files";
import { parseMs } from "../live/format";
import { ASKED_AGAIN, durationOf, ENDED_ASKING, fmtDuration, isLive, nowLine, type BrowserSession } from "../sessions/model";

/** A screen's kind in a word, for its card's title. */
export const KIND_WORD: Readonly<Record<NonNullable<BrowserSession["kind"]> | "browser", string>> = {
  browser: "browser",
  android: "Android emulator",
  ios: "iOS simulator",
  linux_desktop: "desktop",
  mac: "Mac screen",
};

export const isLeads = (x: Pick<BrowserSession, "agent">): boolean => x.agent.role === "lead" || x.agent.laneId.startsWith("lead:");

/**
 * A card's title: yours ("Your iOS simulator"), the lead's by the bot's name ("grokdemo’s browser"), an agent's its kind
 * first ("Browser · Checkout QA"), so a long title is what gets cut.
 */
export const titleOf = (x: Pick<BrowserSession, "openedBy" | "agent" | "kind">, bot: string): string => {
  const kind = KIND_WORD[x.kind ?? "browser"];
  if (x.openedBy !== undefined) return `Your ${kind}`;
  if (isLeads(x)) return `${bot}’s ${kind}`;
  return `${kind.charAt(0).toUpperCase()}${kind.slice(1)} · ${x.agent.title}`;
};

/**
 * What a card's one button does: watch it live, take it over while it asks, its replay once it ended, or ask its agent
 * again for one that ended before you took it over.
 */
export type CardAction = "watch" | "takeOver" | "replay" | "askAgain" | "none";

export interface CardView {
  /** "grokdemo’s browser"; asking, its state says it needs you. */
  readonly title: string;
  /** Its state in a word or two, coloured as `tone` says: "live", "needs you", "Ended · 2:00". */
  readonly state: string;
  readonly tone: "default" | "warning" | "quiet" | "danger";
  /** What it does now, why it asks, or (ended) what it was for. */
  readonly line: string;
  readonly asking: boolean;
  readonly live: boolean;
  readonly action: CardAction;
}

/** What a screen's card says, `now` for how long an ended one ran. */
export const cardView = (x: BrowserSession, bot: string, now: number): CardView => {
  const live = isLive(x);
  const asking = x.state === "asking";
  const title = titleOf(x, bot);
  if (asking) return { title, state: "needs you", tone: "warning", line: x.handoff?.reason ?? x.purpose, asking, live, action: "takeOver" };
  if (live) {
    const state = x.state === "yours" ? "you’re in control" : x.state === "handingBack" ? "handed back" : x.state === "starting" ? "starting" : "live";
    // A person's own screen says what it is for; an agent's what it does now (the steps' labeller, sessions/hub.ts).
    const line = x.openedBy !== undefined || x.state === "starting" ? x.purpose : x.state === "yours" ? "Hand it back when you’re done" : nowLine(x);
    return { title, state, tone: "default", line, asking, live, action: "watch" };
  }
  // It ended while it waited for you: no Take over for a screen that is gone, a way on instead.
  if (x.endedAsking !== undefined) {
    return x.endedAsking.askedAgain === undefined
      ? { title, state: "Ended", tone: "warning", line: ENDED_ASKING, asking, live, action: "askAgain" }
      : { title, state: "Ended", tone: "quiet", line: ASKED_AGAIN, asking, live, action: "none" };
  }
  const ran = fmtDuration(durationOf(x, now));
  switch (x.state) {
    case "saving":
      return { title, state: `Ended · ${ran}`, tone: "quiet", line: "Saving the recording", asking, live, action: "none" };
    case "lost":
      return { title, state: "Recording lost", tone: "danger", line: x.note ?? x.purpose, asking, live, action: "none" };
    case "expired":
      return { title, state: `Ended · ${ran}`, tone: "quiet", line: `${x.purpose} · its recording expired`, asking, live, action: "none" };
    default:
      return { title, state: `Ended · ${ran}`, tone: "quiet", line: x.purpose, asking, live, action: "replay" };
  }
};

/** The pill's strip: the bot's live screens, those asking for you first, then in the order they opened. */
export const liveScreens = (sessions: readonly BrowserSession[]): readonly BrowserSession[] =>
  sessions
    .filter(isLive)
    .toSorted((a, b) => Number(b.state === "asking") - Number(a.state === "asking") || (parseMs(a.startedAt) ?? 0) - (parseMs(b.startedAt) ?? 0));

/** How long a screen's machine keeps what its browser downloaded after it ends (node/browser/downloads.ts). */
export const DOWNLOADS_KEPT_MS = 24 * 60 * 60_000;

/**
 * An ended screen's downloads to offer: the ones the chat doesn't have yet (`inChat`, by name: the agent sent it, or a
 * person did), while its machine still keeps them. A file goes in the chat under the hub's safe form of its name, maybe
 * with an extension of its type after it ("report (1).pdf" is "report _1_.pdf"): a download is known by that.
 */
export const unsent = <D extends { readonly name: string }>(downloads: readonly D[], inChat: readonly string[], x: Pick<BrowserSession, "endedAt">, now: number): readonly D[] => {
  const ended = parseMs(x.endedAt);
  if (ended !== undefined && now - ended >= DOWNLOADS_KEPT_MS) return [];
  const there = new Set(inChat);
  const sent = (name: string) => {
    const kept = safeName(name);
    return there.has(name) || there.has(kept) || inChat.some((n) => n.startsWith(`${kept}.`));
  };
  return downloads.filter((d) => !sent(d.name));
};
