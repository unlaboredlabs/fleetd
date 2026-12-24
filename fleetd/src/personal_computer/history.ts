// Short local activity log (`<dataDir>/activity.jsonl`) kept on the person's own computer so the desktop app can show
// when a bot used this computer, which bot it was, what it ran, and how it ended. Pure Node APIs only.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PC_HISTORY_MAX, type PersonalComputerActivityEntry } from "../shared/personal_computer.ts";

export const activityFilePath = (dataDir: string): string => join(dataDir, "activity.jsonl");

/** Reads the local activity list from `<dataDir>/activity.jsonl`, newest last. */
export function readActivityHistory(dataDir: string): PersonalComputerActivityEntry[] {
  let raw: string;
  try {
    raw = readFileSync(activityFilePath(dataDir), "utf8");
  } catch {
    return [];
  }
  const entries: PersonalComputerActivityEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<PersonalComputerActivityEntry>;
      if (
        typeof parsed.id === "string" &&
        typeof parsed.at === "string" &&
        typeof parsed.botTitle === "string" &&
        typeof parsed.action === "string" &&
        typeof parsed.summary === "string" &&
        typeof parsed.status === "string"
      ) {
        entries.push(parsed as PersonalComputerActivityEntry);
      }
    } catch {
      // Ignore a torn/corrupt line without losing the rest of the list.
    }
  }
  return entries;
}

/** Appends one activity entry to `<dataDir>/activity.jsonl` and trims the file to at most `max` recent entries. */
export function appendActivityHistory(
  dataDir: string,
  entry: PersonalComputerActivityEntry,
  max = PC_HISTORY_MAX,
): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const existing = readActivityHistory(dataDir);
  const next = [...existing, entry].slice(-Math.max(1, max));
  const path = activityFilePath(dataDir);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = next.map((item) => JSON.stringify(item)).join("\n") + "\n";
  writeFileSync(tmp, body, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
