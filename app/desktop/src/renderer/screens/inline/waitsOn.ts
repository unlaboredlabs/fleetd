// Whom an open card waits on, where several people share a bot: they may each answer it, and see whose it is.
import { createContext } from "react";
import type { PersonRef } from "../../../shared/contracts";
import { useHubRole } from "../admin/role";

/** The person the card waits on, by name, when that isn't the one looking at it. */
export const WaitsOn = createContext<string | undefined>(undefined);

export const useOther = (whose: PersonRef | undefined): string | undefined => {
  const me = useHubRole().me?.personId;
  return me === undefined || whose === undefined || whose.personId === me ? undefined : whose.name;
};
