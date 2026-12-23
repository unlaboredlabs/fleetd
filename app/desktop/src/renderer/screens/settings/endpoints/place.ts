// Where a built-in provider's row shows (prototype): in Providers' list, one line that opens its page once it is
// connected; on that page, whole; with no place (Get started, the setup guide), as it always was.
import { createContext, type ReactNode } from "react";

export type Place = { readonly kind: "list"; readonly ends: (room: string | undefined) => ReactNode; readonly open: () => void } | { readonly kind: "page" };
export const ProviderPlace = createContext<Place | undefined>(undefined);
