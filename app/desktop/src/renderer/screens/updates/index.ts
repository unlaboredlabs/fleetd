// The app's own update and the hub machine's: the quiet indicator, self-contained for whatever names the hub: its state
// (useQuiet), its word, what its note's button does (useUpdateAct). What follows them in this window (UpdatesHost) and
// the main area's line for a restart that runs long (RestartLine) the shell loads as a chunk of their own.
export { useQuiet, useUpdateAct, useUpdateStatus } from "./hooks";
export type { Act } from "./model";
export type { Note, Quiet } from "./quiet";
