import { isTopic } from "./target.ts";

/** A core's `- [topic](topic.md)` line, which lists a topic and is no entry. */
export const isIndexLine = (line: string) => line.startsWith("- [") && line.trimEnd().endsWith(".md)");

function core(text: string, lead: boolean, heading: string) {
  const topics = new Set<string>();
  const entries = lead ? text : text.split("\n").filter((line) => {
    if (!isIndexLine(line)) return true;
    const topic = /\]\(([^)]+)\.md\)\s*$/.exec(line)?.[1];
    if (!topic || !isTopic(topic)) return true;
    topics.add(topic);
    return false;
  }).join("\n");
  return { section: entries.trim() ? `### ${heading}\n${entries.trimEnd()}` : "", topics };
}

/** The two hubs mask `human` at the position given by the length of `bot` after it. */
export function renderMemory(user: string, project: string, lead: boolean, canAskLead = true) {
  const person = core(user, lead, "How the human works (user.md)");
  const team = core(project, lead, "This bot (MEMORY.md)");
  const intro = "## Memory\n" + (lead
    ? "What you remembered in earlier sessions, with `remember`. Open a topic with `memory_read` when its work comes up: scope user for one listed under how the human works."
    : "What fleetd remembers about the human and this bot. Follow it.");
  const privateNames = [...person.topics].filter(name => !team.topics.has(name)).join(", ");
  const botNames = [...team.topics].join(", ");
  const hint = " — only your lead can open these topics with memory_read." + (canAskLead ? " Use ask_lead if you need one." : "");

  // Keep the personal names and their comma inside the mask. The bot's list still reads on its own.
  if (botNames) {
    const human = (person.section && person.section + "\n\n") + (privateNames && privateNames + ", ");
    const bot = botNames + hint + (team.section && "\n\n" + team.section);
    return { text: `${intro}\n\n${human}${bot}`, human, bot };
  }
  const human = (person.section && "\n\n" + person.section) + (privateNames && "\n\n" + privateNames + hint);
  const bot = team.section && "\n\n" + team.section;
  return { text: human || bot ? intro + human + bot : "", human, bot };
}
