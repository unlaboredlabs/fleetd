// What an `ask` block's `connect` waits for, as a chat draws it: apart from connect.ts, whose sites and servers the
// chat's first load doesn't need. Pure.
import type { AskBlock } from "./contracts.ts";

export type Connect = NonNullable<AskBlock["connect"]>;

export const CONNECT_LABELS: Record<Connect, string> = { github: "GitHub", google: "Google", notion: "Notion", paper: "Paper", context: "Context.dev", treg: "treg" };

/** What a settled ask says in its button's place. */
export const connectedLine = (service: Connect): string => `${CONNECT_LABELS[service]} is connected`;

/** What an `ask` block waits for: a service, and for GitHub maybe one repository. */
export type ConnectAsk = Pick<AskBlock, "repo"> & { readonly connect: Connect };

export const connectAsk = (ask: AskBlock | undefined): ConnectAsk | undefined =>
  ask?.connect === undefined ? undefined : { connect: ask.connect, ...(ask.repo === undefined ? {} : { repo: ask.repo }) };
