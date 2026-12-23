// Where a built-in provider's row shows: in Providers' list, one line that opens its page once it is
// connected; on that page, whole; with no place (Get started, the setup guide), as it always was.
import { createContext, type ReactNode } from "react";

export type Place = { readonly kind: "list"; readonly ends: (room: string | undefined) => ReactNode; readonly open: () => void; /** The workspace has it connected, if not through your own account: its models are on its page. */ readonly models: boolean } | { readonly kind: "page" };
export const ProviderPlace = createContext<Place | undefined>(undefined);
