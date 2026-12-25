// A field on a card in a thread (a secret's): the chat keeps it, and the card's answers under it, between its bar and
// the composer while the keyboard is up. Without it the keyboard and iOS each move the upside-down list for the field,
// and it ends off the screen.
import { createContext, useContext, useMemo, useRef, type ComponentRef, type RefObject } from "react";
import type { TextInput, View } from "react-native";

export interface TypedCard {
  readonly field: RefObject<ComponentRef<typeof TextInput> | null>;
  readonly card: RefObject<ComponentRef<typeof View> | null>;
}

/** The chat's: the card being typed in, or null once its field is left. */
export const Typing = createContext<(card: TypedCard | null) => void>(() => undefined);

/** One wait at a time: the next takes the place of the one before, so two never scroll over each other. */
export function oneWait() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => clearTimeout(timer);
  return {
    clear,
    after: (ms: number, run: () => void) => {
      clear();
      timer = setTimeout(run, ms);
    },
  };
}

export function useTypedCard() {
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const card = useRef<ComponentRef<typeof View>>(null);
  const tell = useContext(Typing);
  return useMemo(() => ({ card, input: { ref: field, onFocus: () => tell({ field, card }), onBlur: () => tell(null) } }), [tell]);
}
