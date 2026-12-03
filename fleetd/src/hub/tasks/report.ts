// An agent's report as its page shows it: the blocks in it (a file it put in the chat with `chat_file`, an image, a
// table) checked as a lead message's are (chat/parts.ts), each file's name, type and size filled in from the project's
// own attachments and the file kept as the project's (intake/attachments.ts `show`), so its card still opens after the
// unused-upload cleanup. A block that fails a check, or names a file the project doesn't hold, shows as the fence it is.
import type { Database } from "bun:sqlite";
import type { ProjectRef, TaskResult } from "../../shared/contracts.ts";
import { parts } from "../chat/parts.ts";
import { show } from "../intake/attachments.ts";

/** `result` with the `parts` of its `tail`; none when no block in it shows. */
export function withParts(c: Database, r: ProjectRef, result: TaskResult): TaskResult {
  const { parts: _was, ...rest } = result;
  const shown = show(c, r, parts(result.tail));
  return shown?.some((p) => p.block !== undefined) ? { ...rest, parts: shown } : rest;
}
