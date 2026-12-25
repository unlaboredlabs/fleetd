// A live browser that has opened no page yet: Chrome starts on an empty white one and stays there until its agent goes
// somewhere, which can be minutes. The desktop, web and phone say so in its place.

/** What a live browser's frame shows words for instead of its picture: `url` is the empty page Chrome starts on. */
export const noPageYet = (url: string | undefined, own: boolean): string | undefined =>
  url !== "about:blank" ? undefined : own ? "No page is open yet." : "No page is open yet. It shows here once the agent opens one.";
