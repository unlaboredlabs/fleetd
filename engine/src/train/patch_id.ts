import { createHash } from "node:crypto";

/** Unlike git's stable id, a review must distinguish changes in whitespace, location, and file
 * contents. Keep the 64-digit form distinct from the 40-digit ids cached by older releases. */
export const reviewPatchId = (diff: string): string | undefined =>
  diff.includes("diff --git ") ? createHash("sha256").update(diff).digest("hex") : undefined;
