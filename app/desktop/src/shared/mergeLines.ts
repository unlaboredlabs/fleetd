// Two people's changes to one text, kept both: what an editor makes of what you typed when the text was changed
// elsewhere since you opened it (a bot's memory, a bot's merge rules). Pure, and the phone app takes it too
// (app/mobile/src/desktop.ts).

/**
 * `mine`, typed over `from`, with what `theirs` changed in `from` since: a line of theirs that is new goes in after the
 * line it follows there, a line they took out goes unless you changed it. A line you both changed stays in both ways.
 */
export function mergeLines(from: string, mine: string, theirs: string): string {
  if (mine === from) return theirs;
  const was = new Set(from.split("\n"));
  const now = new Set(theirs.split("\n"));
  const out = mine.split("\n").filter((line) => blank(line) || !was.has(line) || now.has(line));
  let at = 0;
  for (const line of now) {
    if (blank(line)) continue;
    const here = out.indexOf(line);
    if (here >= 0) at = here + 1;
    else if (!was.has(line)) out.splice(at++, 0, line);
  }
  return out.join("\n");
}

const blank = (line: string): boolean => line.trim() === "";
