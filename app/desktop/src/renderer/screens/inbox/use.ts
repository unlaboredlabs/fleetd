import { useSyncExternalStore } from "react";
import type { ProjectRef } from "../../../shared/contracts";
import { useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { inboxOf, type Inbox, type Snapshot } from "./inbox";

/** This bot's inbox, on the hub around it. */
export const useInbox = (project: ProjectRef): Inbox => inboxOf(useDataLayer(), projectKey(project), project);

export const useSnapshot = (inbox: Inbox): Snapshot => useSyncExternalStore(inbox.watch, inbox.now);

/** One thing of it, read again as it changes: `read` answers the same object while it says the same. */
export const useOf = <T,>(inbox: Inbox, read: (inbox: Inbox) => T): T => useSyncExternalStore(inbox.watch, () => read(inbox));
