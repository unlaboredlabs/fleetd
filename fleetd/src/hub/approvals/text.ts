// Text helpers approvals shares with the rest of its area (approvals'
// `shown_argv`).
export { clipChars as clip } from "../../shared/text.ts";

const PLAIN_WORD = /^[\p{L}\p{M}\p{N}\p{Pc}./:=@%+-]+$/u;

/** argv as one readable line: JSON quoting only for words that need it. */
export const shownArgv = (argv: readonly string[]) => argv.map((w) => (PLAIN_WORD.test(w) ? w : JSON.stringify(w))).join(" ");
